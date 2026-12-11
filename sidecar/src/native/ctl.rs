//! `gty font | set | get | unset | profile | token`: the command that changes
//! the settings of the terminal it runs in (PLAN-osc1337-osc50-control §8).
//!
//! It talks only through the terminal: it writes `OSC 1337 ; Gty.Ctl=<base64
//! JSON> ST` requests to the controlling terminal, then DA1 (`CSI c`), and
//! reads the replies in raw mode. gty answers every request before DA1's
//! answer; a terminal that answers DA1 with no `Gty.Ctl=` reply first is not
//! gty (exit 3). So it works wherever the shell is: over SSH, in `sudo`, in
//! containers, inside tmux (wrapped in tmux's passthrough).
//!
//! The app, browser mode and `gty-sidecar ctl` all run [`main`]. Compiled in
//! every build of the crate (not only the `native` feature), because the
//! VS Code extension's sidecar carries it too (its `gty` shim).
//!
//! Saving (`--persist`, §9.1): the CLI first asks the tab for a one-time
//! challenge, then signs the request together with it, with the local secret
//! (`ctl-v1.key`, when this is the terminal's machine and user) or else with
//! the session's token (`$GTY_CTL_TOKEN` or `--token`). Neither key is ever
//! written to the terminal. Without either, the request goes unsigned: the
//! terminal applies the change to the tab only and says so (exit 1).

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::settings;

/// The words `gty` dispatches here (top level for now; provisional, §8.1).
pub const WORDS: [&str; 6] = ["font", "set", "get", "unset", "profile", "token"];

pub const EXIT_OK: i32 = 0;
/// Refused or failed: the message comes from the terminal's reply.
pub const EXIT_FAILED: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
/// Not in a gty terminal (or no terminal at all).
pub const EXIT_NOT_GTY: i32 = 3;
/// Ctrl+C while waiting (as a shell reports SIGINT).
pub const EXIT_INTERRUPTED: i32 = 130;

/// How long to wait for the replies: ops that may wait for something (a file,
/// a save) get the longer time (§7).
const WAIT_SHORT: Duration = Duration::from_secs(2);
const WAIT_LONG: Duration = Duration::from_secs(10);
/// Once every reply is in, how long DA1's answer may still take (it follows at
/// once in gty; this only bounds a terminal that drops it).
const DA1_GRACE: Duration = Duration::from_millis(500);
/// Profile files are read up to this size, as the terminal reads them (§6.2).
const MAX_PROFILE_FILE: u64 = 1024 * 1024;
/// The terminal holds an unterminated OSC 1337 command up to 1 MiB
/// (engine/iterm.ts `MAX_ITERM_COMMAND`); stay under it.
const MAX_REQUEST: usize = 1_000_000;
/// Input kept while looking for the replies; more than this is not ours.
const MAX_PENDING: usize = 4 * 1024 * 1024;

pub fn is_word(word: &str) -> bool {
    WORDS.contains(&word)
}

const USAGE: &str = "\
usage: gty font                              this tab's font and size
       gty font FAMILY [--size N]            this tab only
       gty font --size N | --bigger [N] | --smaller [N] | --reset
       gty set KEY VALUE                     KEY: a short name or a full key; VALUE: JSON, else a string
       gty get [KEY] [--json]
       gty unset KEY | --all
       gty profile                           the active settings profile, and the names defined
       gty profile NAME | FILE[#POINTER] | --name NAME | --clear
       ... any change with --persist[=user|workspace] [--token TOKEN] to save it to settings
       gty token                             this terminal's GTY_CTL_TOKEN, for saving from another machine
These command names are provisional and may change.";

// ---- arguments ------------------------------------------------------------------

/// `--persist`, with an optional scope.
#[derive(Debug, Clone, PartialEq)]
pub enum Persist {
    /// The scope the value comes from now (the terminal decides).
    Auto,
    User,
    Workspace,
}

impl Persist {
    fn json(&self) -> Value {
        match self {
            Persist::Auto => Value::Bool(true),
            Persist::User => json!("user"),
            Persist::Workspace => json!("workspace"),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum FontChange {
    /// Read the tab's font and size.
    Show,
    Set { family: Option<String>, size: Option<f64> },
    Step(i64),
    /// Remove the tab's font and size overrides.
    Reset,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ProfileArg {
    /// Read: the active spec and the names defined.
    Show,
    /// Back to settings (`--clear`).
    Clear,
    /// A name in `codeGty.settingsProfiles` (`--name` forces this reading).
    Name(String),
    /// A JSON(C) file, with an optional JSON Pointer into it (`FILE#/pointer`).
    File { path: String, pointer: Option<String> },
}

#[derive(Debug, Clone, PartialEq)]
pub enum Op {
    Font(FontChange),
    Set { key: String, value: Value },
    Get { key: Option<String> },
    Unset { key: Option<String>, all: bool },
    Profile(ProfileArg),
    /// Print `$GTY_CTL_TOKEN` (nothing is sent to the terminal).
    Token,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Command {
    pub op: Op,
    pub persist: Option<Persist>,
    pub json: bool,
    /// `--token`: sign the save with this token (instead of the local secret or `$GTY_CTL_TOKEN`).
    pub token: Option<String>,
}

/// What `parse` gives besides a command.
#[derive(Debug, PartialEq)]
pub enum ParseError {
    /// `--help`: print the usage, exit 0.
    Help,
    /// A usage error (exit 2), with what was wrong.
    Usage(String),
}

fn usage<T>(msg: impl Into<String>) -> Result<T, ParseError> {
    Err(ParseError::Usage(msg.into()))
}

/// An argument that is an option: `-x`/`--xyz`, but not a negative number
/// (`gty set letterSpacing -1`) or a lone `-`.
fn is_option(a: &str) -> bool {
    a.starts_with('-') && a.len() > 1 && !a[1..].starts_with(|c: char| c.is_ascii_digit() || c == '.')
}

/// Parses the words after `gty` (the first is one of [`WORDS`]).
pub fn parse(args: &[String]) -> Result<Command, ParseError> {
    let Some(word) = args.first() else { return usage("no command") };
    let mut positional: Vec<String> = Vec::new();
    let mut persist = None;
    let mut json = false;
    // Options, by command.
    let mut size: Option<f64> = None;
    let mut step: Option<i64> = None;
    let mut reset = false;
    let mut all = false;
    let mut clear = false;
    let mut name: Option<String> = None;
    let mut token: Option<String> = None;

    let mut i = 1;
    let mut only_positional = false;
    while i < args.len() {
        let a = args[i].as_str();
        i += 1;
        if only_positional || !is_option(a) {
            positional.push(a.to_string());
            continue;
        }
        let (flag, inline) = match a.split_once('=') {
            Some((f, v)) => (f, Some(v)),
            None => (a, None),
        };
        // The value of an option that takes one: `--size=N` or `--size N`.
        let mut value = |what: &str| -> Result<String, ParseError> {
            if let Some(v) = inline {
                return Ok(v.to_string());
            }
            match args.get(i) {
                Some(v) => {
                    i += 1;
                    Ok(v.clone())
                }
                None => usage(format!("{flag} needs {what}")),
            }
        };
        match (word.as_str(), flag) {
            (_, "--") if inline.is_none() => only_positional = true,
            (_, "-h" | "--help") => return Err(ParseError::Help),
            (_, "--json") if inline.is_none() => json = true,
            (_, "--persist") => {
                persist = Some(match inline {
                    None => Persist::Auto,
                    Some("user") => Persist::User,
                    Some("workspace") => Persist::Workspace,
                    Some(other) => return usage(format!("--persist={other}: the scope is user or workspace")),
                })
            }
            ("font", "--size") => {
                let v = value("a size")?;
                match v.parse::<f64>() {
                    Ok(n) if n.is_finite() && n > 0.0 => size = Some(n),
                    _ => return usage(format!("--size {v}: not a size")),
                }
            }
            ("font", "--bigger" | "--smaller") => {
                if step.is_some() {
                    return usage("one of --bigger and --smaller");
                }
                // An optional count: the next argument if it is a whole number.
                let n = match inline {
                    Some(v) => Some(v.to_string()),
                    None => match args.get(i) {
                        Some(v) if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) => {
                            i += 1;
                            Some(v.clone())
                        }
                        _ => None,
                    },
                };
                let n = match n {
                    None => 1,
                    Some(v) => match v.parse::<i64>() {
                        Ok(n) if (1..=66).contains(&n) => n,
                        _ => return usage(format!("{flag} {v}: a whole number from 1 to 66")),
                    },
                };
                step = Some(if flag == "--bigger" { n } else { -n });
            }
            ("font", "--reset") if inline.is_none() => reset = true,
            ("unset", "--all") if inline.is_none() => all = true,
            ("profile", "--clear") if inline.is_none() => clear = true,
            ("profile", "--name") => name = Some(value("a name")?),
            (w, "--token") if w != "token" => token = Some(value("a token")?),
            _ => return usage(format!("unknown option {a} for gty {word}")),
        }
    }

    let op = match word.as_str() {
        "font" => {
            let family = match positional.len() {
                0 => None,
                1 => Some(positional.remove(0)),
                _ => return usage("gty font takes one FAMILY (quote a name with spaces)"),
            };
            if family.as_deref() == Some("") {
                return usage("the font family is empty");
            }
            let exclusive = [family.is_some() || size.is_some(), step.is_some(), reset];
            if exclusive.iter().filter(|x| **x).count() > 1 {
                return usage("gty font takes FAMILY and --size, or --bigger, --smaller or --reset alone");
            }
            if reset {
                Op::Font(FontChange::Reset)
            } else if let Some(n) = step {
                Op::Font(FontChange::Step(n))
            } else if family.is_some() || size.is_some() {
                Op::Font(FontChange::Set { family: family.map(|f| css_family(&f)), size })
            } else {
                Op::Font(FontChange::Show)
            }
        }
        "set" => {
            if positional.len() != 2 {
                return usage("gty set takes KEY and VALUE");
            }
            let raw = positional.pop().unwrap_or_default();
            let key = positional.pop().unwrap_or_default();
            if key.is_empty() {
                return usage("the key is empty");
            }
            Op::Set { key, value: parse_value(&raw) }
        }
        "get" => {
            if positional.len() > 1 {
                return usage("gty get takes at most one KEY");
            }
            Op::Get { key: positional.pop() }
        }
        "unset" => match (positional.len(), all) {
            (0, true) => Op::Unset { key: None, all: true },
            (1, false) if !positional[0].is_empty() => Op::Unset { key: positional.pop(), all: false },
            (0, false) => return usage("gty unset takes KEY or --all"),
            _ => return usage("gty unset takes KEY or --all, not both"),
        },
        "profile" => {
            if [clear, name.is_some(), !positional.is_empty()].iter().filter(|x| **x).count() > 1 || positional.len() > 1 {
                return usage("gty profile takes one NAME or FILE, --name NAME, or --clear");
            }
            if let Some(n) = name {
                if n.is_empty() {
                    return usage("the name is empty");
                }
                Op::Profile(ProfileArg::Name(n))
            } else if clear {
                Op::Profile(ProfileArg::Clear)
            } else if let Some(arg) = positional.pop() {
                if arg.is_empty() {
                    return usage("the profile is empty (gty profile --clear goes back to settings)");
                }
                Op::Profile(profile_arg(&arg, |p| Path::new(p).is_file()))
            } else {
                Op::Profile(ProfileArg::Show)
            }
        }
        "token" => {
            if !positional.is_empty() {
                return usage("gty token takes no arguments");
            }
            Op::Token
        }
        other => return usage(format!("unknown command {other:?}")),
    };

    if persist.is_some() {
        let reads = matches!(op, Op::Get { .. } | Op::Font(FontChange::Show) | Op::Profile(ProfileArg::Show) | Op::Token);
        if reads {
            return usage(format!("gty {word} only reads: there is nothing to --persist"));
        }
    }
    if token.is_some() && persist.is_none() {
        return usage("--token signs a save: use it with --persist");
    }
    if token.as_deref() == Some("") {
        return usage("the token is empty");
    }
    Ok(Command { op, persist, json, token })
}

/// `VALUE` of `gty set`: JSON if it parses, else the text itself.
pub fn parse_value(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()))
}

/// CSS generic families: left unquoted.
const GENERIC_FAMILIES: [&str; 10] =
    ["monospace", "ui-monospace", "serif", "sans-serif", "system-ui", "cursive", "fantasy", "emoji", "math", "fangsong"];

/// `gty font X`: a bare family is quoted and followed by `monospace`, so a
/// missing font still gives a fixed-width one. A CSS list (with a comma or
/// quotes) or a generic family is used as it is (§8.1).
pub fn css_family(family: &str) -> String {
    let f = family.trim();
    if f.contains(',') || f.starts_with('\'') || f.starts_with('"') || GENERIC_FAMILIES.contains(&f) {
        return f.to_string();
    }
    format!("'{}', monospace", f.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// `gty profile ARG`: a file (it exists, or has a path separator), with a
/// pointer after the last `#` that is followed by `/`; else a name.
pub fn profile_arg(arg: &str, is_file: impl Fn(&str) -> bool) -> ProfileArg {
    let looks_like_path = |p: &str| is_file(p) || p.contains('/') || (cfg!(windows) && p.contains('\\'));
    if let Some(at) = arg.rfind("#/") {
        let (path, pointer) = (&arg[..at], &arg[at + 1..]);
        if !path.is_empty() && looks_like_path(path) {
            return ProfileArg::File { path: path.to_string(), pointer: Some(pointer.to_string()) };
        }
    }
    if looks_like_path(arg) {
        return ProfileArg::File { path: arg.to_string(), pointer: None };
    }
    ProfileArg::Name(arg.to_string())
}

/// A spec prefix (`^[A-Z][A-Z0-9_]*:`, §6.2): a name that looks like one is
/// sent as `NAME:<name>`.
fn has_spec_prefix(s: &str) -> bool {
    let Some(colon) = s.find(':') else { return false };
    let p = &s.as_bytes()[..colon];
    !p.is_empty() && p[0].is_ascii_uppercase() && p.iter().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
}

pub fn name_spec(name: &str) -> String {
    if has_spec_prefix(name) {
        format!("NAME:{name}")
    } else {
        name.to_string()
    }
}

// ---- requests -------------------------------------------------------------------

/// Where the command runs: what it needs from the environment.
#[derive(Debug, Clone, Default)]
pub struct Env {
    /// `$TMUX` is set: wrap everything in tmux's passthrough.
    pub tmux: bool,
    /// `$STY` is set (GNU screen), and not tmux.
    pub screen: bool,
    /// `$SSH_CONNECTION` is set.
    pub ssh: bool,
    /// The shell looks like a gty one (`CODE_GTY` or `TERM_PROGRAM=code-gty`).
    pub gty_shell: bool,
    /// For relative profile paths.
    pub cwd: PathBuf,
    /// `$GTY_CTL_TOKEN`: this session's token, if the shell has it.
    pub token: Option<String>,
    /// Where to look for the local secret (`ctl-v1.key`).
    pub key_dirs: Vec<PathBuf>,
}

impl Env {
    pub fn from_process() -> Env {
        let set = |k: &str| std::env::var_os(k).is_some_and(|v| !v.is_empty());
        let tmux = set("TMUX");
        Env {
            tmux,
            screen: !tmux && set("STY"),
            ssh: set("SSH_CONNECTION"),
            gty_shell: set("CODE_GTY") || std::env::var("TERM_PROGRAM").is_ok_and(|v| v == "code-gty"),
            cwd: std::env::current_dir().unwrap_or_default(),
            token: std::env::var("GTY_CTL_TOKEN").ok().filter(|t| !t.is_empty()),
            key_dirs: settings::cli_key_dirs(),
        }
    }
}

/// A failure before anything is sent (exit 1), e.g. an unreadable file.
#[derive(Debug, PartialEq)]
pub struct Failure(pub String);

/// The ops' JSON (without `v` and `id`), in the order they are sent, and
/// notes for stderr.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub requests: Vec<Map<String, Value>>,
    pub notes: Vec<String>,
}

fn op(name: &str) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("op".into(), json!(name));
    m
}

/// Turns a command into the requests to send (reading a profile file here,
/// where the shell runs: D8).
pub fn plan(cmd: &Command, env: &Env) -> Result<Plan, Failure> {
    let mut notes = Vec::new();
    let mut requests = Vec::new();
    match &cmd.op {
        Op::Font(change) => match change {
            FontChange::Show => requests.push(op("font")),
            FontChange::Set { family, size } => {
                let mut m = op("font");
                if let Some(f) = family {
                    m.insert("family".into(), json!(f));
                }
                if let Some(s) = size {
                    m.insert("size".into(), number(*s));
                }
                requests.push(m);
            }
            FontChange::Step(n) => {
                let mut m = op("font");
                m.insert("step".into(), json!(n));
                requests.push(m);
            }
            FontChange::Reset => {
                for key in ["font", "size"] {
                    let mut m = op("unset");
                    m.insert("key".into(), json!(key));
                    requests.push(m);
                }
            }
        },
        Op::Set { key, value } => {
            let mut m = op("set");
            m.insert("key".into(), json!(key));
            m.insert("value".into(), value.clone());
            requests.push(m);
        }
        Op::Get { key } => {
            let mut m = op("get");
            if let Some(k) = key {
                m.insert("key".into(), json!(k));
            }
            requests.push(m);
        }
        Op::Unset { key, all } => {
            let mut m = op("unset");
            if *all {
                m.insert("all".into(), json!(true));
            } else if let Some(k) = key {
                m.insert("key".into(), json!(k));
            }
            requests.push(m);
        }
        Op::Token => {}
        Op::Profile(arg) => {
            let mut m = op("profile");
            let spec = match arg {
                ProfileArg::Show => None,
                ProfileArg::Clear => Some(String::new()),
                ProfileArg::Name(n) => Some(name_spec(n)),
                ProfileArg::File { path, pointer } => {
                    let abs = absolute(&env.cwd, path);
                    if cmd.persist.is_some() {
                        // Saved as a path, so later edits to the file apply; the
                        // terminal reads it on its own machine (§6.3, D8).
                        if !abs.is_file() {
                            return Err(Failure(format!("cannot read {}: no such file", abs.display())));
                        }
                        if env.ssh {
                            notes.push(format!("the terminal reads {} on its own machine, which may not be this one (SSH)", abs.display()));
                        }
                        Some(path_spec(&abs, pointer.as_deref()))
                    } else {
                        let profile = read_profile(&abs, pointer.as_deref())?;
                        Some(format!("SETTINGS_INLINE:{}", base64_encode(profile.as_bytes())))
                    }
                }
            };
            if let Some(s) = spec {
                m.insert("spec".into(), json!(s));
            }
            requests.push(m);
        }
    }
    if let Some(p) = &cmd.persist {
        for r in requests.iter_mut() {
            r.insert("persist".into(), p.json());
        }
    }
    Ok(Plan { requests, notes })
}

/// A size as JSON: whole numbers as integers.
fn number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn absolute(cwd: &Path, path: &str) -> PathBuf {
    let p = Path::new(path);
    let joined = if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) };
    std::path::absolute(&joined).unwrap_or(joined)
}

/// `SETTINGS_PATH:<path>` or `SETTINGS_PTR:<path>:<pointer>` (a `:` in the
/// pointer written `%3A`, §6.2).
pub fn path_spec(path: &Path, pointer: Option<&str>) -> String {
    let p = path.to_string_lossy();
    match pointer {
        Some(ptr) => format!("SETTINGS_PTR:{p}:{}", ptr.replace(':', "%3A")),
        None => format!("SETTINGS_PATH:{p}"),
    }
}

/// Reads a profile file (JSONC), picks the object at `pointer`, and returns
/// it as compact JSON.
pub fn read_profile(path: &Path, pointer: Option<&str>) -> Result<String, Failure> {
    let shown = path.display();
    let meta = std::fs::metadata(path).map_err(|e| Failure(format!("cannot read {shown}: {e}")))?;
    if !meta.is_file() {
        return Err(Failure(format!("cannot read {shown}: not a file")));
    }
    if meta.len() > MAX_PROFILE_FILE {
        return Err(Failure(format!("{shown} is larger than 1 MiB")));
    }
    let bytes = std::fs::read(path).map_err(|e| Failure(format!("cannot read {shown}: {e}")))?;
    let text = String::from_utf8(bytes).map_err(|_| Failure(format!("{shown} is not UTF-8 text")))?;
    let doc: Value = serde_json::from_str(&strip_jsonc(&text)).map_err(|e| Failure(format!("{shown} is not JSON: line {}, column {}", e.line(), e.column())))?;
    let picked = match pointer {
        None => &doc,
        Some(ptr) => doc.pointer(ptr).ok_or_else(|| Failure(format!("{shown} has nothing at {ptr}")))?,
    };
    if !picked.is_object() {
        return Err(Failure(match pointer {
            None => format!("{shown} is not a JSON object"),
            Some(ptr) => format!("{ptr} in {shown} is not a JSON object"),
        }));
    }
    Ok(picked.to_string())
}

/// JSONC to JSON: comments become spaces and trailing commas go, outside
/// strings. A leading byte-order mark is dropped.
pub fn strip_jsonc(text: &str) -> String {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let b = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    let mut in_string = false;
    while i < b.len() {
        let c = b[i];
        if in_string {
            out.push(c);
            if c == b'\\' && i + 1 < b.len() {
                out.push(b[i + 1]);
                i += 2;
                continue;
            }
            if c == b'"' {
                in_string = false;
            }
            i += 1;
        } else if c == b'"' {
            in_string = true;
            out.push(c);
            i += 1;
        } else if c == b'/' && b.get(i + 1) == Some(&b'/') {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            i += 2;
            while i < b.len() && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                i += 1;
            }
            i += 2;
            out.push(b' ');
        } else {
            out.push(c);
            i += 1;
        }
    }
    // Trailing commas: a comma outside a string whose next non-space byte closes.
    let mut result: Vec<u8> = Vec::with_capacity(out.len());
    let mut in_string = false;
    let mut i = 0;
    while i < out.len() {
        let c = out[i];
        if in_string {
            result.push(c);
            if c == b'\\' && i + 1 < out.len() {
                result.push(out[i + 1]);
                i += 2;
                continue;
            }
            if c == b'"' {
                in_string = false;
            }
        } else if c == b'"' {
            in_string = true;
            result.push(c);
        } else if c == b',' {
            let next = out[i + 1..].iter().find(|b| !b.is_ascii_whitespace());
            if !matches!(next, Some(b'}') | Some(b']')) {
                result.push(c);
            }
        } else {
            result.push(c);
        }
        i += 1;
    }
    // Only ASCII bytes were removed, so this is still UTF-8.
    String::from_utf8(result).unwrap_or_default()
}

// ---- the wire ------------------------------------------------------------------

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for k in 0..4 {
            if k <= chunk.len() {
                out.push(B64[((n >> (18 - 6 * k)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Standard or URL-safe base64; stops at `=`, skips other bytes (as the
/// terminal's decoder does).
pub fn base64_decode(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// A random request id.
pub fn new_id() -> String {
    let mut b = [0u8; 8];
    if getrandom::fill(&mut b).is_err() {
        // Ids only pair replies with requests; the time is unique enough.
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
        b = (t as u64 ^ u64::from(std::process::id())).to_le_bytes();
    }
    format!("gty-{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

/// The full request: `{"v":1,"id":…,…}`.
pub fn request_json(id: &str, fields: &Map<String, Value>) -> String {
    let mut m = fields.clone();
    m.insert("v".into(), json!(1));
    m.insert("id".into(), json!(id));
    Value::Object(m).to_string()
}

/// `OSC 1337 ; Gty.Ctl=<base64> ST`.
pub fn encode_request(json: &str) -> Vec<u8> {
    format!("\x1b]1337;Gty.Ctl={}\x1b\\", base64_encode(json.as_bytes())).into_bytes()
}

pub const DA1: &[u8] = b"\x1b[c";

/// tmux's passthrough: `DCS tmux; <bytes, ESC doubled> ST` (needs
/// `set -g allow-passthrough on`).
pub fn tmux_wrap(bytes: &[u8]) -> Vec<u8> {
    let mut out = b"\x1bPtmux;".to_vec();
    for &b in bytes {
        if b == 0x1b {
            out.push(0x1b);
        }
        out.push(b);
    }
    out.extend_from_slice(b"\x1b\\");
    out
}

/// What is written to the terminal: each request, then DA1; all wrapped for tmux.
pub fn outgoing(requests: &[String], tmux: bool) -> Vec<u8> {
    let mut out = Vec::new();
    for r in requests {
        let seq = encode_request(r);
        out.extend(if tmux { tmux_wrap(&seq) } else { seq });
    }
    out.extend(if tmux { tmux_wrap(DA1) } else { DA1.to_vec() });
    out
}

/// What the terminal sent back, as it is recognised.
#[derive(Debug, PartialEq)]
pub enum Event {
    /// A `Gty.Ctl=` reply that is a JSON object.
    Reply(Value),
    /// DA1's answer (`CSI ? … c`).
    Da1,
    /// Ctrl+C typed while waiting (raw mode turns it into a byte).
    Interrupt,
}

/// Finds replies in the terminal's input, across reads.
#[derive(Default)]
pub struct Scanner {
    buf: Vec<u8>,
}

impl Scanner {
    pub fn push(&mut self, data: &[u8]) -> Vec<Event> {
        self.buf.extend_from_slice(data);
        let mut events = Vec::new();
        let mut i = 0;
        let b = &self.buf;
        let keep_from = loop {
            let Some(off) = b[i..].iter().position(|&c| c == 0x1b || c == 0x03) else { break b.len() };
            let at = i + off;
            if b[at] == 0x03 {
                events.push(Event::Interrupt);
                i = at + 1;
                continue;
            }
            let Some(&kind) = b.get(at + 1) else { break at };
            match kind {
                b']' | b'P' => {
                    // OSC (ends with BEL or ST) or DCS (ends with ST).
                    let body = at + 2;
                    let mut end = None;
                    let mut j = body;
                    while j < b.len() {
                        if kind == b']' && b[j] == 0x07 {
                            end = Some((j, j + 1));
                            break;
                        }
                        if b[j] == 0x1b {
                            if j + 1 >= b.len() {
                                break;
                            }
                            if b[j + 1] == b'\\' {
                                end = Some((j, j + 2));
                            } else {
                                // A new sequence: this one was cut short.
                                end = Some((j, j));
                            }
                            break;
                        }
                        j += 1;
                    }
                    let Some((stop, next)) = end else { break at };
                    if kind == b']' {
                        if let Some(v) = b[body..stop].strip_prefix(b"1337;Gty.Ctl=") {
                            let json = base64_decode(&String::from_utf8_lossy(v));
                            if let Ok(value @ Value::Object(_)) = serde_json::from_slice::<Value>(&json) {
                                events.push(Event::Reply(value));
                            }
                        }
                    }
                    i = next;
                }
                b'[' => {
                    // CSI: parameters 0x30–0x3F, intermediates 0x20–0x2F, a final byte.
                    let mut j = at + 2;
                    while j < b.len() && (0x20..=0x3f).contains(&b[j]) {
                        j += 1;
                    }
                    if j >= b.len() {
                        break at;
                    }
                    if (0x40..=0x7e).contains(&b[j]) && b[j] == b'c' && b.get(at + 2) == Some(&b'?') {
                        events.push(Event::Da1);
                    }
                    i = if (0x40..=0x7e).contains(&b[j]) { j + 1 } else { j };
                }
                0x1b => i = at + 1,
                _ => i = at + 2,
            }
        };
        self.buf.drain(..keep_from.min(self.buf.len()));
        if self.buf.len() > MAX_PENDING {
            self.buf.clear();
        }
        events
    }
}

// ---- signing (§9.1) ----------------------------------------------------------------

/// Names the channel and its version in every MAC (sign.ts `MAC_DOMAIN`).
pub const MAC_DOMAIN: &str = "gty-ctl-v1";

/// What signs a save.
#[derive(Clone, PartialEq)]
pub enum Signer {
    /// The local secret, read from `ctl-v1.key`.
    Local([u8; settings::KEY_BYTES]),
    /// The session's token (`$GTY_CTL_TOKEN` or `--token`).
    Token(String),
}

impl std::fmt::Debug for Signer {
    // Never the key itself, even in a test failure.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Signer::Local(_) => "Signer::Local(..)",
            Signer::Token(_) => "Signer::Token(..)",
        })
    }
}

impl Signer {
    pub fn kind(&self) -> &'static str {
        match self {
            Signer::Local(_) => "local",
            Signer::Token(_) => "token",
        }
    }
    fn key(&self) -> &[u8] {
        match self {
            Signer::Local(k) => k,
            Signer::Token(t) => t.as_bytes(),
        }
    }
}

/// Who signs, in the order to try (§8.2): `--token` alone if given; else the
/// local secret if it can be read, then `$GTY_CTL_TOKEN` (for a machine that
/// has a secret of its own but is not the terminal's).
pub fn signers(cmd: &Command, env: &Env) -> Vec<Signer> {
    if let Some(t) = &cmd.token {
        return vec![Signer::Token(t.clone())];
    }
    let mut list = Vec::new();
    if let Some(k) = settings::cli_key(&env.key_dirs) {
        list.push(Signer::Local(k));
    }
    if let Some(t) = &env.token {
        list.push(Signer::Token(t.clone()));
    }
    list
}

/// ECMAScript's Number-to-String for a finite number (what the terminal's
/// canonical JSON writes): `1.2`, `100`, `1e+21`, `1e-7`.
pub fn js_number(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    if x < 0.0 {
        return format!("-{}", js_number(-x));
    }
    // The shortest digits that give `x` back, and the exponent.
    let e = format!("{x:e}");
    let (mantissa, exp) = e.split_once('e').unwrap_or((&e, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let (k, n) = (digits.len() as i32, exp + 1);
    if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(-n as usize))
    } else {
        let sign = if n > 0 { '+' } else { '-' };
        let (first, rest) = digits.split_at(1);
        if rest.is_empty() {
            format!("{first}e{sign}{}", (n - 1).abs())
        } else {
            format!("{first}.{rest}e{sign}{}", (n - 1).abs())
        }
    }
}

fn js_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

fn canonical_into(v: &Value, out: &mut String) {
    match v {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&js_number(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => js_string(s, out),
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical_into(x, out);
            }
            out.push(']');
        }
        Value::Object(m) => {
            // By code point, which is UTF-8 byte order, which is how `String` sorts.
            let mut keys: Vec<&String> = m.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                js_string(k, out);
                out.push(':');
                canonical_into(&m[k], out);
            }
            out.push('}');
        }
    }
}

/// Canonical JSON, the same bytes as the terminal's (sign.ts `canonicalJson`):
/// keys sorted by code point, no whitespace, strings as JavaScript's
/// `JSON.stringify` writes them, numbers as JavaScript writes them.
pub fn canonical_json(v: &Value) -> String {
    let mut out = String::new();
    canonical_into(v, &mut out);
    out
}

/// What a proof's MAC covers: `"gty-ctl-v1\n" + kind + "\n" + challenge + "\n"` and
/// the request's canonical JSON without `proof`.
pub fn mac_message(kind: &str, challenge: &str, request: &Map<String, Value>) -> String {
    let mut rest = request.clone();
    rest.shift_remove("proof");
    format!("{MAC_DOMAIN}\n{kind}\n{challenge}\n{}", canonical_json(&Value::Object(rest)))
}

/// The full request (with `v` and `id`), signed over `challenge`.
pub fn signed_request(id: &str, fields: &Map<String, Value>, challenge: &str, signer: &Signer) -> String {
    let mut m = fields.clone();
    m.insert("v".into(), json!(1));
    m.insert("id".into(), json!(id));
    let mac = settings::mac(signer.key(), &mac_message(signer.kind(), challenge, &m));
    m.insert("proof".into(), json!({ "kind": signer.kind(), "challenge": challenge, "mac": mac }));
    Value::Object(m).to_string()
}

/// Whether a reply refused a local signature in a way the token may not be:
/// the terminal's machine is not this one, or has no secret.
fn local_refused(replies: &[Value]) -> bool {
    replies.iter().any(|r| {
        r.get("error").and_then(Value::as_str) == Some("notTrusted") && matches!(r.get("reason").and_then(Value::as_str), Some("wrongMac" | "noLocalSecret"))
    })
}

// ---- the terminal ---------------------------------------------------------------

/// The controlling terminal, in raw mode until dropped.
pub trait Tty {
    fn write_all(&mut self, data: &[u8]) -> io::Result<()>;
    /// Waits up to `timeout` for input; `Ok(0)` when none came.
    fn read_timeout(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize>;
}

/// Why no answer could be used.
#[derive(Debug, PartialEq)]
pub enum Stop {
    /// DA1 came back first: another terminal.
    NotGty,
    /// Nothing came back at all, DA1 included.
    NoAnswer,
    /// Some requests were answered, then DA1, but not all.
    Partial,
    Interrupted,
    Io(String),
}

/// Sends the requests and DA1, and reads until DA1's answer. Returns the
/// replies in the order of `ids`.
pub fn exchange(tty: &mut dyn Tty, ids: &[String], payload: &[u8], wait: Duration) -> Result<Vec<Value>, Stop> {
    tty.write_all(payload).map_err(|e| Stop::Io(e.to_string()))?;
    let mut scanner = Scanner::default();
    let mut replies: HashMap<String, Value> = HashMap::new();
    let mut deadline = Instant::now() + wait;
    let mut buf = [0u8; 8192];
    let mut saw_da1 = false;
    loop {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        let n = tty.read_timeout(&mut buf, deadline - now).map_err(|e| Stop::Io(e.to_string()))?;
        if n == 0 {
            continue;
        }
        let mut da1 = false;
        for ev in scanner.push(&buf[..n]) {
            match ev {
                Event::Interrupt => return Err(Stop::Interrupted),
                Event::Da1 => da1 = true,
                Event::Reply(v) => {
                    // Only ours: a late reply to an earlier run is not.
                    if let Some(id) = v.get("id").and_then(Value::as_str) {
                        if ids.iter().any(|x| x == id) {
                            replies.insert(id.to_string(), v);
                        }
                    }
                }
            }
        }
        if da1 {
            saw_da1 = true;
            break;
        }
        if replies.len() == ids.len() {
            // Everything is in; DA1's answer follows (read it, so it does not
            // reach the shell), but not waiting long for it.
            deadline = deadline.min(Instant::now() + DA1_GRACE);
        }
    }
    if replies.len() == ids.len() {
        return Ok(ids.iter().map(|id| replies.remove(id).unwrap_or(Value::Null)).collect());
    }
    if replies.is_empty() {
        // DA1 answered (another terminal), or nothing did.
        return Err(if saw_da1 { Stop::NotGty } else { Stop::NoAnswer });
    }
    Err(Stop::Partial)
}

// ---- output ----------------------------------------------------------------------

/// A value for people: text as it is, the rest as JSON.
fn show(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// The reply without its envelope, for `--json`.
fn reply_body(v: &Value) -> Value {
    let mut v = v.clone();
    if let Value::Object(m) = &mut v {
        m.shift_remove("v");
        m.shift_remove("id");
    }
    v
}

/// What a save's reply says beyond "ok", for stderr: where it went, and
/// what the user may not expect (§4.3, D9).
fn save_notes(r: &Value) -> Vec<String> {
    let Some(keys) = r.get("saved").and_then(Value::as_array) else { return Vec::new() };
    let keys: Vec<&str> = keys.iter().filter_map(Value::as_str).collect();
    let scope = r.get("scope").and_then(Value::as_str).unwrap_or("");
    let mut notes = vec![format!("saved {} ({})", keys.join(", "), if scope == "file" { "settings file".to_string() } else { format!("{scope} settings") })];
    let vscode_keys: Vec<&str> = keys.iter().copied().filter(|k| k.starts_with("terminal.integrated.")).collect();
    if !vscode_keys.is_empty() && scope != "file" {
        notes.push(format!("{} has no codeGty twin, so VS Code's own terminal changes too", vscode_keys.join(", ")));
    }
    if r.get("shadowedBy").and_then(Value::as_str) == Some("profile") {
        notes.push("this tab's settings profile sets it too, so this tab keeps the profile's value (gty profile --clear to follow the setting)".into());
    }
    notes
}

/// Prints what the replies say; returns the exit code.
pub fn report(cmd: &Command, replies: &[Value], out: &mut dyn Write, err: &mut dyn Write) -> i32 {
    let mut code = EXIT_OK;
    for r in replies {
        if r.get("ok") != Some(&Value::Bool(true)) {
            let message = r.get("message").and_then(Value::as_str).unwrap_or("the terminal refused the request");
            let error = r.get("error").and_then(Value::as_str).unwrap_or("error");
            let _ = writeln!(err, "gty: {message} ({error})");
            code = EXIT_FAILED;
        } else if !cmd.json {
            for n in save_notes(r) {
                let _ = writeln!(err, "gty: {n}");
            }
        }
    }
    if cmd.json {
        for r in replies {
            let _ = writeln!(out, "{}", reply_body(r));
        }
        return code;
    }
    if code != EXIT_OK {
        return code;
    }
    let Some(last) = replies.last() else { return code };
    match &cmd.op {
        Op::Get { key: Some(_) } => {
            let _ = writeln!(out, "{}", show(last.get("value").unwrap_or(&Value::Null)));
        }
        Op::Get { key: None } => {
            if let Some(values) = last.get("values").and_then(Value::as_array) {
                let width = values.iter().filter_map(|v| v.get("short").and_then(Value::as_str)).map(str::len).max().unwrap_or(0);
                for v in values {
                    let short = v.get("short").and_then(Value::as_str).unwrap_or("?");
                    let layer = v.get("layer").and_then(Value::as_str).unwrap_or("");
                    let _ = writeln!(out, "{short:width$}  {}  ({layer})", show(v.get("value").unwrap_or(&Value::Null)));
                }
            }
        }
        Op::Font(FontChange::Show) => {
            let field = |k: &str| show(last.get(k).unwrap_or(&Value::Null));
            let _ = writeln!(out, "font  {}  ({})", field("family"), field("familyLayer"));
            let _ = writeln!(out, "size  {}  ({})", field("size"), field("sizeLayer"));
        }
        Op::Profile(ProfileArg::Show) => {
            let spec = last.get("spec").and_then(Value::as_str).unwrap_or("");
            let _ = writeln!(out, "active: {}", if spec.is_empty() { "none (settings)" } else { spec });
            let names: Vec<String> = last.get("names").and_then(Value::as_array).map(|a| a.iter().map(show).collect()).unwrap_or_default();
            let _ = writeln!(out, "defined: {}", if names.is_empty() { "none".to_string() } else { names.join(", ") });
        }
        Op::Profile(_) => {
            let ignored: Vec<String> = last.get("ignored").and_then(Value::as_array).map(|a| a.iter().map(show).collect()).unwrap_or_default();
            if !ignored.is_empty() {
                let more = last.get("ignoredMore").and_then(Value::as_u64).map(|n| format!(" and {n} more")).unwrap_or_default();
                let _ = writeln!(err, "gty: not applied (a tab cannot change these): {}{more}", ignored.join(", "));
            }
        }
        _ => {}
    }
    code
}

// ---- running ---------------------------------------------------------------------

/// `gty <word> …` with the process's terminal and environment. `args` starts
/// with the word. Returns the exit code.
pub fn main(args: &[String]) -> i32 {
    let env = Env::from_process();
    let stdout = io::stdout();
    let stderr = io::stderr();
    run(args, &env, &mut || sys::open_controlling(), &mut stdout.lock(), &mut stderr.lock())
}

/// [`main`] with its inputs given: `open` opens the terminal in raw mode.
pub fn run(args: &[String], env: &Env, open: &mut dyn FnMut() -> io::Result<Box<dyn Tty>>, out: &mut dyn Write, err: &mut dyn Write) -> i32 {
    if args.first().is_none_or(|w| !is_word(w)) {
        if matches!(args.first().map(String::as_str), Some("-h" | "--help")) {
            let _ = writeln!(out, "{USAGE}");
            return EXIT_OK;
        }
        let _ = writeln!(
            err,
            "gty: the gty app is not installed here; this gty is the terminal control command: gty font, set, get, unset or profile (gty --help)"
        );
        return EXIT_USAGE;
    }
    let cmd = match parse(args) {
        Ok(c) => c,
        Err(ParseError::Help) => {
            let _ = writeln!(out, "{USAGE}");
            return EXIT_OK;
        }
        Err(ParseError::Usage(m)) => {
            let _ = writeln!(err, "gty: {m}\n{USAGE}");
            return EXIT_USAGE;
        }
    };
    if cmd.op == Op::Token {
        // From this shell's environment: the terminal never sends it (§9.1).
        return match &env.token {
            Some(t) => {
                let _ = writeln!(out, "{t}");
                EXIT_OK
            }
            None => {
                let _ = writeln!(err, "gty: no GTY_CTL_TOKEN in this shell's environment (gty's terminals set it)");
                EXIT_FAILED
            }
        };
    }
    if env.screen {
        let _ = writeln!(err, "gty: GNU screen is not supported (it does not pass gty's requests to the terminal); run gty outside screen, or use tmux");
        return EXIT_NOT_GTY;
    }
    let plan = match plan(&cmd, env) {
        Ok(p) => p,
        Err(Failure(m)) => {
            let _ = writeln!(err, "gty: {m}");
            return EXIT_FAILED;
        }
    };
    for n in &plan.notes {
        let _ = writeln!(err, "gty: note: {n}");
    }
    let ids: Vec<String> = plan.requests.iter().map(|_| new_id()).collect();
    let jsons: Vec<String> = ids.iter().zip(&plan.requests).map(|(id, r)| request_json(id, r)).collect();
    // A signature adds about 200 bytes.
    if jsons.iter().any(|j| base64_encode(j.as_bytes()).len() + 400 > MAX_REQUEST) {
        let _ = writeln!(err, "gty: the request is too large to send through the terminal (over 1 MB)");
        return EXIT_FAILED;
    }
    let waits = cmd.persist.is_some() || matches!(cmd.op, Op::Profile(ref p) if *p != ProfileArg::Show);
    let wait = if waits { WAIT_LONG } else { WAIT_SHORT };
    let signers = if cmd.persist.is_some() { signers(&cmd, env) } else { Vec::new() };

    let mut tty = match open() {
        Ok(t) => t,
        Err(e) => {
            let _ = writeln!(err, "gty: no terminal to talk to ({e}); gty changes the terminal it runs in, through /dev/tty");
            return EXIT_NOT_GTY;
        }
    };
    let result = if signers.is_empty() {
        exchange(tty.as_mut(), &ids, &outgoing(&jsons, env.tmux), wait)
    } else {
        signed_exchange(tty.as_mut(), &plan.requests, &signers, env.tmux, wait)
    };
    // Out of raw mode before printing.
    drop(tty);
    match result {
        Ok(replies) => report(&cmd, &replies, out, err),
        Err(stop) => {
            let tmux = if env.tmux { " Inside tmux, gty needs `set -g allow-passthrough on`." } else { "" };
            let (code, message) = match stop {
                Stop::NotGty => (EXIT_NOT_GTY, format!("not a code-gty terminal (it answered without gty's reply).{tmux}")),
                Stop::NoAnswer if env.gty_shell => (EXIT_NOT_GTY, format!("no answer from the terminal: no window shows this terminal (a detached session), or it is not code-gty.{tmux}")),
                Stop::NoAnswer => (EXIT_NOT_GTY, format!("no answer from the terminal: not a code-gty terminal.{tmux}")),
                Stop::Partial => (EXIT_FAILED, "the terminal did not answer every request".to_string()),
                Stop::Interrupted => (EXIT_INTERRUPTED, "interrupted".to_string()),
                Stop::Io(e) => (EXIT_NOT_GTY, format!("cannot talk to the terminal: {e}")),
            };
            let _ = writeln!(err, "gty: {message}");
            code
        }
    }
}

/// A save, signed (§9.1): one challenge per request first (they are
/// answered like any request, before DA1), then the requests with their
/// proofs. A local signature the terminal cannot check (another machine's
/// secret, or none there) is tried again with the token, if there is one.
/// A challenge refused (saving is off in that terminal) sends the requests
/// unsigned, so the terminal's own refusal is what the user sees.
pub fn signed_exchange(tty: &mut dyn Tty, requests: &[Map<String, Value>], signers: &[Signer], tmux: bool, wait: Duration) -> Result<Vec<Value>, Stop> {
    let mut last = Err(Stop::NoAnswer);
    for (i, signer) in signers.iter().enumerate() {
        let challenge_ids: Vec<String> = requests.iter().map(|_| new_id()).collect();
        let asks: Vec<String> = challenge_ids.iter().map(|id| request_json(id, &op("challenge"))).collect();
        let answers = exchange(tty, &challenge_ids, &outgoing(&asks, tmux), WAIT_SHORT)?;
        let challenges: Option<Vec<String>> = answers.iter().map(|a| a.get("challenge").and_then(Value::as_str).filter(|_| a.get("ok") == Some(&Value::Bool(true))).map(str::to_string)).collect();
        let ids: Vec<String> = requests.iter().map(|_| new_id()).collect();
        let jsons: Vec<String> = match &challenges {
            Some(cs) => ids.iter().zip(requests).zip(cs).map(|((id, r), c)| signed_request(id, r, c, signer)).collect(),
            None => ids.iter().zip(requests).map(|(id, r)| request_json(id, r)).collect(),
        };
        last = exchange(tty, &ids, &outgoing(&jsons, tmux), wait);
        let retry = challenges.is_some() && matches!(signer, Signer::Local(_)) && i + 1 < signers.len() && last.as_ref().is_ok_and(|r| local_refused(r));
        if !retry {
            break;
        }
    }
    last
}

#[cfg(unix)]
pub mod sys {
    //! The controlling terminal on Unix: `/dev/tty`, termios raw mode, and the
    //! saved mode restored on every exit (drop, Ctrl+C, signals).

    use super::Tty;
    use std::fs::{File, OpenOptions};
    use std::io::{self, Read, Write};
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::Path;
    use std::sync::OnceLock;
    use std::time::Duration;

    pub struct UnixTty {
        file: File,
        saved: libc::termios,
    }

    /// What the signal handler restores.
    static SAVED: OnceLock<(i32, libc::termios)> = OnceLock::new();

    extern "C" fn on_signal(sig: libc::c_int) {
        if let Some((fd, t)) = SAVED.get() {
            // SAFETY: tcsetattr and _exit are async-signal-safe.
            unsafe {
                libc::tcsetattr(*fd, libc::TCSANOW, t);
                libc::_exit(128 + sig);
            }
        }
        // SAFETY: as above.
        unsafe { libc::_exit(128 + sig) }
    }

    /// Opens a terminal device and puts it in raw mode (no echo, no line
    /// editing, no signals from keys: Ctrl+C arrives as a byte).
    pub fn open_raw(path: &Path) -> io::Result<UnixTty> {
        let file = OpenOptions::new().read(true).write(true).custom_flags(libc::O_NOCTTY | libc::O_CLOEXEC).open(path)?;
        let fd = file.as_raw_fd();
        // SAFETY: termios is plain data; tcgetattr fills it.
        let mut saved: libc::termios = unsafe { std::mem::zeroed() };
        // SAFETY: fd is open for the lifetime of `file`.
        if unsafe { libc::tcgetattr(fd, &mut saved) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let mut raw = saved;
        raw.c_lflag &= !(libc::ICANON | libc::ECHO | libc::ECHONL | libc::ISIG | libc::IEXTEN);
        raw.c_iflag &= !(libc::IXON | libc::ICRNL | libc::INLCR | libc::IGNCR | libc::ISTRIP);
        raw.c_cc[libc::VMIN] = 1;
        raw.c_cc[libc::VTIME] = 0;
        // SAFETY: as above.
        if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &raw) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(UnixTty { file, saved })
    }

    /// The process's controlling terminal, with the signal handlers that put
    /// it back if the process is killed while waiting.
    pub fn open_controlling() -> io::Result<Box<dyn Tty>> {
        let tty = open_raw(Path::new("/dev/tty"))?;
        let _ = SAVED.set((tty.file.as_raw_fd(), tty.saved));
        for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP, libc::SIGQUIT] {
            // SAFETY: installs a handler that only calls async-signal-safe functions.
            unsafe {
                let mut sa: libc::sigaction = std::mem::zeroed();
                sa.sa_sigaction = on_signal as *const () as libc::sighandler_t;
                libc::sigemptyset(&mut sa.sa_mask);
                libc::sigaction(sig, &sa, std::ptr::null_mut());
            }
        }
        Ok(Box::new(tty))
    }

    impl Tty for UnixTty {
        fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
            self.file.write_all(data)?;
            self.file.flush()
        }

        fn read_timeout(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
            let mut pfd = libc::pollfd { fd: self.file.as_raw_fd(), events: libc::POLLIN, revents: 0 };
            let ms = timeout.as_millis().clamp(1, i32::MAX as u128) as i32;
            // SAFETY: one valid pollfd.
            let n = unsafe { libc::poll(&mut pfd, 1, ms) };
            if n < 0 {
                let e = io::Error::last_os_error();
                return if e.kind() == io::ErrorKind::Interrupted { Ok(0) } else { Err(e) };
            }
            if n == 0 {
                return Ok(0);
            }
            match self.file.read(buf) {
                Ok(0) => Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the terminal closed")),
                Ok(n) => Ok(n),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => Ok(0),
                Err(e) => Err(e),
            }
        }
    }

    impl Drop for UnixTty {
        fn drop(&mut self) {
            // SAFETY: the fd is still open (the file drops after this).
            unsafe { libc::tcsetattr(self.file.as_raw_fd(), libc::TCSANOW, &self.saved) };
        }
    }
}

#[cfg(windows)]
pub mod sys {
    //! The console on Windows: `CONIN$`/`CONOUT$` (the app attaches to its
    //! parent's console first), with virtual-terminal input and output, and
    //! line input, echo and Ctrl+C processing off until dropped.

    use super::Tty;
    use std::ffi::c_void;
    use std::fs::{File, OpenOptions};
    use std::io::{self, Read, Write};
    use std::os::windows::io::AsRawHandle;
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
    use std::time::Duration;

    extern "system" {
        fn GetConsoleMode(handle: *mut c_void, mode: *mut u32) -> i32;
        fn SetConsoleMode(handle: *mut c_void, mode: u32) -> i32;
    }
    const ENABLE_PROCESSED_INPUT: u32 = 0x1;
    const ENABLE_LINE_INPUT: u32 = 0x2;
    const ENABLE_ECHO_INPUT: u32 = 0x4;
    const ENABLE_VIRTUAL_TERMINAL_INPUT: u32 = 0x200;
    const ENABLE_PROCESSED_OUTPUT: u32 = 0x1;
    const ENABLE_VIRTUAL_TERMINAL_PROCESSING: u32 = 0x4;

    pub struct ConsoleTty {
        input: File,
        output: File,
        saved_in: u32,
        saved_out: u32,
        rx: Receiver<io::Result<Vec<u8>>>,
    }

    fn mode(f: &File) -> io::Result<u32> {
        let mut m = 0u32;
        // SAFETY: a console handle owned by `f`.
        if unsafe { GetConsoleMode(f.as_raw_handle(), &mut m) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(m)
    }

    fn set_mode(f: &File, m: u32) -> io::Result<()> {
        // SAFETY: as above.
        if unsafe { SetConsoleMode(f.as_raw_handle(), m) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn open_controlling() -> io::Result<Box<dyn Tty>> {
        let input = OpenOptions::new().read(true).write(true).open("CONIN$")?;
        let output = OpenOptions::new().read(true).write(true).open("CONOUT$")?;
        let saved_in = mode(&input)?;
        let saved_out = mode(&output)?;
        set_mode(&input, (saved_in & !(ENABLE_PROCESSED_INPUT | ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT)) | ENABLE_VIRTUAL_TERMINAL_INPUT)?;
        if let Err(e) = set_mode(&output, saved_out | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING) {
            let _ = set_mode(&input, saved_in);
            return Err(e);
        }
        // Console reads cannot time out: a thread reads, and the caller waits on it.
        let (tx, rx) = mpsc::channel();
        let mut reader = input.try_clone()?;
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                let r = reader.read(&mut buf).map(|n| buf[..n].to_vec());
                let stop = r.is_err();
                if tx.send(r).is_err() || stop {
                    break;
                }
            }
        });
        Ok(Box::new(ConsoleTty { input, output, saved_in, saved_out, rx }))
    }

    impl Tty for ConsoleTty {
        fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
            self.output.write_all(data)?;
            self.output.flush()
        }

        fn read_timeout(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
            match self.rx.recv_timeout(timeout) {
                Ok(Ok(data)) => {
                    let n = data.len().min(buf.len());
                    buf[..n].copy_from_slice(&data[..n]);
                    Ok(n)
                }
                Ok(Err(e)) => Err(e),
                Err(RecvTimeoutError::Timeout) => Ok(0),
                Err(RecvTimeoutError::Disconnected) => Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the console closed")),
            }
        }
    }

    impl Drop for ConsoleTty {
        fn drop(&mut self) {
            let _ = set_mode(&self.input, self.saved_in);
            let _ = set_mode(&self.output, self.saved_out);
        }
    }
}

#[cfg(not(any(unix, windows)))]
pub mod sys {
    use super::Tty;
    use std::io;

    pub fn open_controlling() -> io::Result<Box<dyn Tty>> {
        Err(io::Error::new(io::ErrorKind::Unsupported, "no terminal support on this system"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    fn cmd(a: &[&str]) -> Command {
        parse(&args(a)).unwrap_or_else(|e| panic!("{a:?}: {e:?}"))
    }

    fn usage_error(a: &[&str]) {
        match parse(&args(a)) {
            Err(ParseError::Usage(_)) => {}
            other => panic!("{a:?} should be a usage error, got {other:?}"),
        }
    }

    fn plain(op: Op) -> Command {
        Command { op, persist: None, json: false, token: None }
    }

    #[test]
    fn parses_every_font_form() {
        assert_eq!(cmd(&["font"]), plain(Op::Font(FontChange::Show)));
        assert_eq!(
            cmd(&["font", "JetBrains Mono"]),
            plain(Op::Font(FontChange::Set { family: Some("'JetBrains Mono', monospace".into()), size: None }))
        );
        assert_eq!(
            cmd(&["font", "Fira Code", "--size", "14"]),
            plain(Op::Font(FontChange::Set { family: Some("'Fira Code', monospace".into()), size: Some(14.0) }))
        );
        assert_eq!(cmd(&["font", "--size=13.5"]), plain(Op::Font(FontChange::Set { family: None, size: Some(13.5) })));
        assert_eq!(cmd(&["font", "--bigger"]), plain(Op::Font(FontChange::Step(1))));
        assert_eq!(cmd(&["font", "--bigger", "3"]), plain(Op::Font(FontChange::Step(3))));
        assert_eq!(cmd(&["font", "--smaller"]), plain(Op::Font(FontChange::Step(-1))));
        assert_eq!(cmd(&["font", "--smaller=2"]), plain(Op::Font(FontChange::Step(-2))));
        assert_eq!(cmd(&["font", "--reset"]), plain(Op::Font(FontChange::Reset)));
        // A CSS list and a generic family go as they are.
        assert_eq!(
            cmd(&["font", "'A B', monospace"]),
            plain(Op::Font(FontChange::Set { family: Some("'A B', monospace".into()), size: None }))
        );
        assert_eq!(cmd(&["font", "monospace"]), plain(Op::Font(FontChange::Set { family: Some("monospace".into()), size: None })));
        assert_eq!(css_family("It's"), "'It\\'s', monospace");
    }

    #[test]
    fn parses_set_get_unset() {
        assert_eq!(cmd(&["set", "size", "18"]), plain(Op::Set { key: "size".into(), value: json!(18) }));
        assert_eq!(cmd(&["set", "cursorBlinking", "true"]), plain(Op::Set { key: "cursorBlinking".into(), value: json!(true) }));
        assert_eq!(cmd(&["set", "cursorStyle", "block"]), plain(Op::Set { key: "cursorStyle".into(), value: json!("block") }));
        assert_eq!(cmd(&["set", "letterSpacing", "-1"]), plain(Op::Set { key: "letterSpacing".into(), value: json!(-1) }));
        assert_eq!(
            cmd(&["set", "colors", r##"{"background":"#000000"}"##]),
            plain(Op::Set { key: "colors".into(), value: json!({"background": "#000000"}) })
        );
        assert_eq!(
            cmd(&["set", "font", "'JetBrainsMono Nerd Font Mono', monospace"]),
            plain(Op::Set { key: "font".into(), value: json!("'JetBrainsMono Nerd Font Mono', monospace") })
        );
        assert_eq!(cmd(&["get"]), plain(Op::Get { key: None }));
        assert_eq!(cmd(&["get", "size"]), plain(Op::Get { key: Some("size".into()) }));
        assert_eq!(cmd(&["get", "--json"]), Command { op: Op::Get { key: None }, persist: None, json: true, token: None });
        assert_eq!(cmd(&["get", "size", "--json"]), Command { op: Op::Get { key: Some("size".into()) }, persist: None, json: true, token: None });
        assert_eq!(cmd(&["unset", "size"]), plain(Op::Unset { key: Some("size".into()), all: false }));
        assert_eq!(cmd(&["unset", "--all"]), plain(Op::Unset { key: None, all: true }));
        // `--` ends the options.
        assert_eq!(cmd(&["set", "--", "font", "--x"]), plain(Op::Set { key: "font".into(), value: json!("--x") }));
    }

    #[test]
    fn parses_profile_forms() {
        assert_eq!(cmd(&["profile"]), plain(Op::Profile(ProfileArg::Show)));
        assert_eq!(cmd(&["profile", "Presenter"]), plain(Op::Profile(ProfileArg::Name("Presenter".into()))));
        assert_eq!(cmd(&["profile", "--clear"]), plain(Op::Profile(ProfileArg::Clear)));
        assert_eq!(cmd(&["profile", "--name", "./x"]), plain(Op::Profile(ProfileArg::Name("./x".into()))));
        assert_eq!(cmd(&["profile", "./work.json"]), plain(Op::Profile(ProfileArg::File { path: "./work.json".into(), pointer: None })));
        assert_eq!(
            cmd(&["profile", "/t/team.json#/gty/presenter"]),
            plain(Op::Profile(ProfileArg::File { path: "/t/team.json".into(), pointer: Some("/gty/presenter".into()) }))
        );
        // A file in the current directory, told apart by existing.
        let exists = |p: &str| p == "work.json";
        assert_eq!(profile_arg("work.json", exists), ProfileArg::File { path: "work.json".into(), pointer: None });
        assert_eq!(profile_arg("work.json#/a~1b", exists), ProfileArg::File { path: "work.json".into(), pointer: Some("/a~1b".into()) });
        assert_eq!(profile_arg("Light", exists), ProfileArg::Name("Light".into()));
        // A `/` makes it a path (§8.1); `--name` is the way to say otherwise.
        assert_eq!(profile_arg("Odd#/name", exists), ProfileArg::File { path: "Odd#/name".into(), pointer: None });
        // The pointer splits at the last `#/`.
        assert_eq!(profile_arg("/a#/b.json#/c", |_| false), ProfileArg::File { path: "/a#/b.json".into(), pointer: Some("/c".into()) });
        // Names that look like a spec prefix are escaped.
        assert_eq!(name_spec("Presenter"), "Presenter");
        assert_eq!(name_spec("WORK:late"), "NAME:WORK:late");
        assert_eq!(name_spec("Work:late"), "Work:late");
    }

    #[test]
    fn parses_persist() {
        let p = |a: &[&str]| cmd(a).persist;
        assert_eq!(p(&["font", "X", "--persist"]), Some(Persist::Auto));
        assert_eq!(p(&["set", "size", "14", "--persist=user"]), Some(Persist::User));
        assert_eq!(p(&["unset", "size", "--persist=workspace"]), Some(Persist::Workspace));
        assert_eq!(p(&["profile", "Light", "--persist"]), Some(Persist::Auto));
        assert_eq!(p(&["font", "--reset", "--persist"]), Some(Persist::Auto));
        assert_eq!(p(&["profile", "--clear", "--persist"]), Some(Persist::Auto));
    }

    #[test]
    fn usage_errors() {
        for a in [
            &["nope"][..],
            &["font", "A", "B"],
            &["font", ""],
            &["font", "--size"],
            &["font", "--size", "big"],
            &["font", "--size", "0"],
            &["font", "--bigger", "--smaller"],
            &["font", "--bigger=0"],
            &["font", "--bigger=67"],
            &["font", "X", "--reset"],
            &["font", "--size", "12", "--bigger"],
            &["font", "--all"],
            &["set"],
            &["set", "size"],
            &["set", "size", "1", "2"],
            &["set", "", "1"],
            &["get", "a", "b"],
            &["get", "--persist"],
            &["font", "--persist"],
            &["profile", "--persist"],
            &["unset"],
            &["unset", "size", "--all"],
            &["unset", "--all=yes"],
            &["profile", "a", "b"],
            &["profile", "a", "--clear"],
            &["profile", "--name"],
            &["profile", "--name", ""],
            &["profile", ""],
            &["set", "size", "1", "--persist=global"],
            &["get", "--bogus"],
        ] {
            usage_error(a);
        }
        assert_eq!(parse(&args(&["get", "--help"])), Err(ParseError::Help));
    }

    #[test]
    fn exits_2_on_usage_errors_and_for_other_words() {
        let mut never = || -> io::Result<Box<dyn Tty>> { panic!("no terminal for a usage error") };
        let (mut out, mut err) = (Vec::new(), Vec::new());
        assert_eq!(run(&args(&["font", "--size"]), &Env::default(), &mut never, &mut out, &mut err), EXIT_USAGE);
        assert!(String::from_utf8_lossy(&err).contains("usage: gty font"));
        let mut err = Vec::new();
        assert_eq!(run(&args(&["--attach"]), &Env::default(), &mut never, &mut out, &mut err), EXIT_USAGE);
        assert!(String::from_utf8_lossy(&err).contains("the gty app is not installed"));
        assert_eq!(run(&[], &Env::default(), &mut never, &mut out, &mut Vec::new()), EXIT_USAGE);
        let mut out = Vec::new();
        assert_eq!(run(&args(&["--help"]), &Env::default(), &mut never, &mut out, &mut Vec::new()), EXIT_OK);
        assert!(String::from_utf8_lossy(&out).contains("gty profile"));
        // GNU screen: refused before anything is sent.
        let screen = Env { screen: true, ..Env::default() };
        assert_eq!(run(&args(&["get"]), &screen, &mut never, &mut Vec::new(), &mut Vec::new()), EXIT_NOT_GTY);
        // No terminal.
        let mut none = || -> io::Result<Box<dyn Tty>> { Err(io::Error::new(io::ErrorKind::NotFound, "no tty")) };
        let mut err = Vec::new();
        assert_eq!(run(&args(&["get"]), &Env::default(), &mut none, &mut Vec::new(), &mut err), EXIT_NOT_GTY);
        assert!(String::from_utf8_lossy(&err).contains("no terminal"));
    }

    fn requests(a: &[&str]) -> Vec<Value> {
        plan(&cmd(a), &Env::default()).unwrap().requests.into_iter().map(Value::Object).collect()
    }

    #[test]
    fn builds_the_requests() {
        assert_eq!(requests(&["font"]), [json!({"op": "font"})]);
        assert_eq!(requests(&["font", "X", "--size", "14"]), [json!({"op": "font", "family": "'X', monospace", "size": 14})]);
        assert_eq!(requests(&["font", "--size", "13.5"]), [json!({"op": "font", "size": 13.5})]);
        assert_eq!(requests(&["font", "--smaller", "2"]), [json!({"op": "font", "step": -2})]);
        assert_eq!(requests(&["font", "--reset"]), [json!({"op": "unset", "key": "font"}), json!({"op": "unset", "key": "size"})]);
        assert_eq!(requests(&["set", "size", "18", "--persist"]), [json!({"op": "set", "key": "size", "value": 18, "persist": true})]);
        assert_eq!(requests(&["get"]), [json!({"op": "get"})]);
        assert_eq!(requests(&["unset", "--all", "--persist=user"]), [json!({"op": "unset", "all": true, "persist": "user"})]);
        assert_eq!(requests(&["profile"]), [json!({"op": "profile"})]);
        assert_eq!(requests(&["profile", "--clear"]), [json!({"op": "profile", "spec": ""})]);
        assert_eq!(requests(&["profile", "FOO:bar"]), [json!({"op": "profile", "spec": "NAME:FOO:bar"})]);
        let full: Value = serde_json::from_str(&request_json("abc", &plan(&cmd(&["get", "size"]), &Env::default()).unwrap().requests[0])).unwrap();
        assert_eq!(full, json!({"v": 1, "id": "abc", "op": "get", "key": "size"}));
        assert!(new_id().starts_with("gty-") && new_id() != new_id());
    }

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("gty-ctl-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn profile_files_are_read_here_and_sent_inline() {
        let dir = temp_dir("profile");
        std::fs::write(
            dir.join("team.json"),
            "\u{feff}// team\n{ \"gty\": { /* the talk */ \"presenter\": { \"codeGty.fontSize\": 22, \"x\": \"a // b, }\", }, },\n \"a:b\": {\"k\": 1} }",
        )
        .unwrap();
        let env = Env { cwd: dir.clone(), ..Env::default() };
        let spec = |a: &[&str]| -> Result<String, Failure> {
            let p = plan(&cmd(a), &env)?;
            Ok(p.requests[0]["spec"].as_str().unwrap().to_string())
        };
        let inline = spec(&["profile", "./team.json#/gty/presenter"]).unwrap();
        let json = base64_decode(inline.strip_prefix("SETTINGS_INLINE:").unwrap());
        assert_eq!(serde_json::from_slice::<Value>(&json).unwrap(), json!({"codeGty.fontSize": 22, "x": "a // b, }"}));
        // With --persist, the absolute path (and pointer, `:` as %3A) is sent instead.
        let abs = dir.join("team.json");
        assert_eq!(spec(&["profile", "./team.json", "--persist"]).unwrap(), format!("SETTINGS_PATH:{}", abs.display()));
        assert_eq!(spec(&["profile", "./team.json#/a:b", "--persist"]).unwrap(), format!("SETTINGS_PTR:{}:/a%3Ab", abs.display()));
        let ssh = Env { ssh: true, ..env.clone() };
        assert_eq!(plan(&cmd(&["profile", "./team.json", "--persist"]), &ssh).unwrap().notes.len(), 1);
        // Failures before anything is sent.
        assert!(spec(&["profile", "./missing.json"]).unwrap_err().0.contains("cannot read"));
        assert!(spec(&["profile", "./missing.json", "--persist"]).is_err());
        assert!(spec(&["profile", "./team.json#/nope"]).unwrap_err().0.contains("nothing at /nope"));
        assert!(spec(&["profile", "./team.json#/gty/presenter/codeGty.fontSize"]).unwrap_err().0.contains("not a JSON object"));
        std::fs::write(dir.join("bad.json"), "{ nope").unwrap();
        assert!(spec(&["profile", "./bad.json"]).unwrap_err().0.contains("not JSON"));
        std::fs::write(dir.join("big.json"), vec![b' '; 1024 * 1024 + 1]).unwrap();
        assert!(spec(&["profile", "./big.json"]).unwrap_err().0.contains("larger than 1 MiB"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn jsonc_and_base64() {
        assert_eq!(strip_jsonc("[1, 2, /* c */ ]"), "[1, 2   ]");
        let v: Value = serde_json::from_str(&strip_jsonc("{\"a\": [1,2,], // x\n \"b\": \"//\\\"/*\",}")).unwrap();
        assert_eq!(v, json!({"a": [1, 2], "b": "//\"/*"}));
        for s in ["", "f", "fo", "foo", "foob", "fooba", "foobar", "é✓"] {
            assert_eq!(base64_decode(&base64_encode(s.as_bytes())), s.as_bytes());
        }
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_decode("Zm8"), b"fo");
        assert_eq!(base64_decode("_-8="), base64_decode("/+8="));
    }

    #[test]
    fn wraps_for_tmux_byte_for_byte() {
        let req = r#"{"id":"x","op":"get","v":1}"#;
        let seq = encode_request(req);
        assert_eq!(seq, format!("\x1b]1337;Gty.Ctl={}\x1b\\", base64_encode(req.as_bytes())).into_bytes());
        assert_eq!(tmux_wrap(DA1), b"\x1bPtmux;\x1b\x1b[c\x1b\\");
        let b64 = base64_encode(req.as_bytes());
        let expected = format!("\x1bPtmux;\x1b\x1b]1337;Gty.Ctl={b64}\x1b\x1b\\\x1b\\\x1bPtmux;\x1b\x1b[c\x1b\\");
        assert_eq!(outgoing(&[req.to_string()], true), expected.into_bytes());
        assert_eq!(outgoing(&[req.to_string()], false), [seq, DA1.to_vec()].concat());
    }

    fn reply(json: &str, bel: bool) -> Vec<u8> {
        format!("\x1b]1337;Gty.Ctl={}{}", base64_encode(json.as_bytes()), if bel { "\x07" } else { "\x1b\\" }).into_bytes()
    }

    #[test]
    fn scans_replies_across_reads() {
        let mut all = b"typed\x1b\x1b[?1;2R".to_vec();
        all.extend(reply(r#"{"v":1,"id":"a","ok":true}"#, false));
        all.extend(b"\x1b]11;rgb:0/0/0\x07");
        all.extend(reply(r#"{"v":1,"id":"b","ok":false,"error":"badValue","message":"m"}"#, true));
        all.extend(reply("not json", true));
        all.extend(b"\x1b[?62;4;22;52c");
        // Byte by byte gives the same events as all at once.
        let mut one = Scanner::default();
        let whole = one.push(&all);
        let mut s = Scanner::default();
        let split: Vec<Event> = all.iter().flat_map(|b| s.push(&[*b])).collect();
        assert_eq!(whole, split);
        assert_eq!(
            whole,
            [
                Event::Reply(json!({"v": 1, "id": "a", "ok": true})),
                Event::Reply(json!({"v": 1, "id": "b", "ok": false, "error": "badValue", "message": "m"})),
                Event::Da1,
            ]
        );
        // Ctrl+C typed while waiting.
        assert_eq!(Scanner::default().push(b"\x03"), [Event::Interrupt]);
        // Another terminal's DA1 only; CSI that is not DA1 is skipped.
        assert_eq!(Scanner::default().push(b"\x1b[0n\x1b[?1;2c"), [Event::Da1]);
        assert_eq!(Scanner::default().push(b"\x1b[>1;10;0c"), []);
    }

    /// A fake terminal for `exchange`: replies with what `answer` gives for
    /// the bytes written.
    struct Fake {
        input: Vec<u8>,
        written: Vec<u8>,
        answer: fn(&[u8]) -> Vec<u8>,
    }

    impl Tty for Fake {
        fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
            self.written.extend_from_slice(data);
            self.input.extend((self.answer)(data));
            Ok(())
        }
        fn read_timeout(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
            if self.input.is_empty() {
                std::thread::sleep(timeout.min(Duration::from_millis(5)));
                return Ok(0);
            }
            let n = self.input.len().min(buf.len()).min(7);
            buf[..n].copy_from_slice(&self.input[..n]);
            self.input.drain(..n);
            Ok(n)
        }
    }

    #[test]
    fn exchange_outcomes() {
        let ids = vec!["a".to_string()];
        let mut gty = Fake { input: vec![], written: vec![], answer: |_| [reply(r#"{"v":1,"id":"old","ok":true}"#, false), reply(r#"{"v":1,"id":"a","ok":true}"#, false), b"\x1b[?62c".to_vec()].concat() };
        assert_eq!(exchange(&mut gty, &ids, b"req", WAIT_SHORT), Ok(vec![json!({"v": 1, "id": "a", "ok": true})]));
        assert_eq!(gty.written, b"req");
        let mut other = Fake { input: vec![], written: vec![], answer: |_| b"\x1b[?1;2c".to_vec() };
        assert_eq!(exchange(&mut other, &ids, b"req", WAIT_SHORT), Err(Stop::NotGty));
        let mut silent = Fake { input: vec![], written: vec![], answer: |_| vec![] };
        assert_eq!(exchange(&mut silent, &ids, b"req", Duration::from_millis(50)), Err(Stop::NoAnswer));
        let mut ctrl_c = Fake { input: vec![], written: vec![], answer: |_| b"\x03".to_vec() };
        assert_eq!(exchange(&mut ctrl_c, &ids, b"req", WAIT_SHORT), Err(Stop::Interrupted));
        // Every reply in but no DA1: done after a short grace, not the whole wait.
        let mut no_da1 = Fake { input: vec![], written: vec![], answer: |_| reply(r#"{"v":1,"id":"a","ok":true}"#, true) };
        let t = Instant::now();
        assert!(exchange(&mut no_da1, &ids, b"req", WAIT_LONG).is_ok());
        assert!(t.elapsed() < Duration::from_secs(2));
        let two = vec!["a".to_string(), "b".to_string()];
        let mut partial = Fake { input: vec![], written: vec![], answer: |_| [reply(r#"{"v":1,"id":"a","ok":true}"#, true), b"\x1b[?62c".to_vec()].concat() };
        assert_eq!(exchange(&mut partial, &two, b"req", WAIT_SHORT), Err(Stop::Partial));
    }

    fn report_of(a: &[&str], replies: &[Value]) -> (i32, String, String) {
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let code = report(&cmd(a), replies, &mut out, &mut err);
        (code, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
    }

    #[test]
    fn reports_replies() {
        let r = report_of(&["get", "size"], &[json!({"v":1,"id":"a","ok":true,"key":"codeGty.fontSize","short":"size","value":13,"layer":"settings"})]);
        assert_eq!(r, (0, "13\n".into(), "".into()));
        let r = report_of(&["get", "size", "--json"], &[json!({"v":1,"id":"a","ok":true,"value":13})]);
        assert_eq!(r, (0, "{\"ok\":true,\"value\":13}\n".into(), "".into()));
        let r = report_of(&["get"], &[json!({"v":1,"id":"a","ok":true,"values":[{"short":"font","value":"'X', monospace","layer":"override"},{"short":"size","value":13,"layer":"default"}]})]);
        assert_eq!(r.1, "font  'X', monospace  (override)\nsize  13  (default)\n");
        let r = report_of(&["font"], &[json!({"v":1,"id":"a","ok":true,"family":"X","size":13,"familyLayer":"settings","sizeLayer":"override"})]);
        assert_eq!(r.1, "font  X  (settings)\nsize  13  (override)\n");
        let r = report_of(&["profile"], &[json!({"v":1,"id":"a","ok":true,"spec":"","names":["Light","Presenter"]})]);
        assert_eq!(r.1, "active: none (settings)\ndefined: Light, Presenter\n");
        let r = report_of(&["profile", "Light"], &[json!({"v":1,"id":"a","ok":true,"spec":"Light","ignored":["codeGty.env"]})]);
        assert_eq!((r.0, r.1.as_str()), (0, ""));
        assert!(r.2.contains("codeGty.env"));
        // Changes are quiet; a refusal exits 1 with the terminal's message.
        assert_eq!(report_of(&["font", "X"], &[json!({"v":1,"id":"a","ok":true,"family":"X"})]), (0, "".into(), "".into()));
        let refused = json!({"v":1,"id":"a","ok":false,"error":"notTrusted","message":"applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN","reason":"notSigned","applied":"tab"});
        let r = report_of(&["font", "X", "--persist"], &[refused]);
        assert_eq!(r.0, EXIT_FAILED);
        assert_eq!(r.2, "gty: applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN (notTrusted)\n");
        let r = report_of(&["font", "--reset"], &[json!({"v":1,"id":"a","ok":true}), json!({"v":1,"id":"b","ok":false,"error":"denied","message":"off"})]);
        assert_eq!(r.0, EXIT_FAILED);
    }

    #[test]
    fn reports_saves() {
        let saved = json!({"v":1,"id":"a","ok":true,"key":"codeGty.fontFamily","short":"font","value":"X","layer":"settings","saved":["codeGty.fontFamily"],"scope":"user"});
        assert_eq!(report_of(&["font", "X", "--persist"], &[saved]), (0, "".into(), "gty: saved codeGty.fontFamily (user settings)\n".into()));
        // D9: a key with no codeGty twin changes VS Code's own terminal too; not so in the app's own file.
        let vs = json!({"v":1,"id":"a","ok":true,"saved":["terminal.integrated.lineHeight"],"scope":"workspace","shadowedBy":"profile"});
        let (code, _, err) = report_of(&["set", "lineHeight", "1.3", "--persist"], &[vs]);
        assert_eq!(code, 0);
        assert!(err.contains("saved terminal.integrated.lineHeight (workspace settings)"), "{err}");
        assert!(err.contains("VS Code's own terminal changes too"), "{err}");
        assert!(err.contains("settings profile sets it too"), "{err}");
        let app = json!({"v":1,"id":"a","ok":true,"saved":["terminal.integrated.lineHeight"],"scope":"file"});
        let (_, _, err) = report_of(&["set", "lineHeight", "1.3", "--persist"], &[app]);
        assert_eq!(err, "gty: saved terminal.integrated.lineHeight (settings file)\n");
        // --json prints the reply, and nothing else.
        let (_, out, err) = report_of(&["set", "size", "14", "--persist", "--json"], &[json!({"v":1,"id":"a","ok":true,"saved":["codeGty.fontSize"],"scope":"user"})]);
        assert_eq!((out.as_str(), err.as_str()), ("{\"ok\":true,\"saved\":[\"codeGty.fontSize\"],\"scope\":\"user\"}\n", ""));
    }

    #[test]
    fn parses_token_options() {
        let c = cmd(&["font", "X", "--persist", "--token", "abc"]);
        assert_eq!((c.persist, c.token.as_deref()), (Some(Persist::Auto), Some("abc")));
        assert_eq!(cmd(&["set", "size", "14", "--token=t", "--persist=user"]).token.as_deref(), Some("t"));
        assert_eq!(cmd(&["token"]).op, Op::Token);
        for a in [&["font", "X", "--token", "t"][..], &["font", "X", "--persist", "--token"], &["font", "X", "--persist", "--token="], &["token", "x"], &["token", "--persist"], &["token", "--token", "t"]] {
            usage_error(a);
        }
    }

    #[test]
    fn gty_token_prints_the_environment_and_sends_nothing() {
        let mut never = || -> io::Result<Box<dyn Tty>> { panic!("gty token never talks to the terminal") };
        let env = Env { token: Some("0123456789abcdef0123456789abcdef".into()), ..Env::default() };
        let (mut out, mut err) = (Vec::new(), Vec::new());
        assert_eq!(run(&args(&["token"]), &env, &mut never, &mut out, &mut err), EXIT_OK);
        assert_eq!(String::from_utf8_lossy(&out), "0123456789abcdef0123456789abcdef\n");
        let (mut out, mut err) = (Vec::new(), Vec::new());
        assert_eq!(run(&args(&["token"]), &Env::default(), &mut never, &mut out, &mut err), EXIT_FAILED);
        assert!(String::from_utf8_lossy(&err).contains("no GTY_CTL_TOKEN"));
    }

    /// The same bytes as extension/test/unit/sign.test.ts expects for the same requests.
    #[test]
    fn canonical_json_matches_the_terminal() {
        let cases = [
            (
                r#"{"v":1,"id":"gty-0011223344556677","op":"set","key":"lineHeight","value":1.2,"persist":true}"#,
                r#"{"id":"gty-0011223344556677","key":"lineHeight","op":"set","persist":true,"v":1,"value":1.2}"#.to_string(),
            ),
            (
                r#"{"z":[3,1e21,1e-7,0.1,-0,100000000000000000000,5e-324,1.5,100,0.000001,1e-6,123e-20,-2.5e-8],"a":{"\u00e9":"\u0001\n\"\\/\u2713 \u2028\u007f","b":null,"B":false,"\ud83d\ude00":true,"\uff5a":1,"":[]}}"#,
                "{\"a\":{\"\":[],\"B\":false,\"b\":null,\"é\":\"\\u0001\\n\\\"\\\\/✓ \u{2028}\u{7f}\",\"ｚ\":1,\"😀\":true},\"z\":[3,1e+21,1e-7,0.1,0,100000000000000000000,5e-324,1.5,100,0.000001,0.000001,1.23e-18,-2.5e-8]}".to_string(),
            ),
            (
                r#"{"v":1,"id":"x","op":"font","family":"'JetBrainsMono Nerd Font Mono', monospace","size":14,"persist":"user","proof":{"kind":"local","challenge":"c","mac":"m"}}"#,
                r#"{"family":"'JetBrainsMono Nerd Font Mono', monospace","id":"x","op":"font","persist":"user","proof":{"challenge":"c","kind":"local","mac":"m"},"size":14,"v":1}"#.to_string(),
            ),
        ];
        for (input, want) in &cases {
            let v: Value = serde_json::from_str(input).unwrap();
            assert_eq!(&canonical_json(&v), want, "{input}");
        }
        // The message a proof signs leaves the proof out; the MAC is the one Node computes for the same bytes.
        let Value::Object(req) = serde_json::from_str::<Value>(cases[2].0).unwrap() else { unreachable!() };
        let msg = mac_message("token", "AAECAwQFBgcICQoLDA0ODw==", &req);
        assert_eq!(
            msg,
            "gty-ctl-v1\ntoken\nAAECAwQFBgcICQoLDA0ODw==\n{\"family\":\"'JetBrainsMono Nerd Font Mono', monospace\",\"id\":\"x\",\"op\":\"font\",\"persist\":\"user\",\"size\":14,\"v\":1}"
        );
        assert_eq!(settings::mac(b"00112233445566778899aabbccddeeff", &msg), "3HTZLbCmqwWL5PceDXEbaFWOfHn67j/5T6xx/AtT8Do=");
    }

    #[test]
    fn numbers_are_written_as_javascript_writes_them() {
        for (x, s) in [
            (0.0, "0"),
            (-0.0, "0"),
            (1.0, "1"),
            (-7.0, "-7"),
            (1.2, "1.2"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (123456789.125, "123456789.125"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (1.5e-7, "1.5e-7"),
            (f64::MAX, "1.7976931348623157e+308"),
            (f64::MIN_POSITIVE, "2.2250738585072014e-308"),
            (5e-324, "5e-324"),
            (9007199254740993.0, "9007199254740992"),
        ] {
            assert_eq!(js_number(x), s, "{x:e}");
        }
        // Integers too large for a double are written as JavaScript reads them.
        assert_eq!(canonical_json(&serde_json::from_str::<Value>("[9007199254740993, 18446744073709551615, -9223372036854775808]").unwrap()), "[9007199254740992,18446744073709552000,-9223372036854776000]");
    }

    #[test]
    fn signs_requests_over_a_challenge() {
        let mut fields = Map::new();
        fields.insert("op".into(), json!("set"));
        fields.insert("key".into(), json!("size"));
        fields.insert("value".into(), json!(14));
        fields.insert("persist".into(), json!(true));
        let token = Signer::Token("00112233445566778899aabbccddeeff".into());
        let sent: Value = serde_json::from_str(&signed_request("gty-1", &fields, "CH==", &token)).unwrap();
        assert_eq!(sent["proof"]["kind"], "token");
        assert_eq!(sent["proof"]["challenge"], "CH==");
        let Value::Object(m) = &sent else { unreachable!() };
        let msg = mac_message("token", "CH==", m);
        assert!(msg.ends_with(r#"{"id":"gty-1","key":"size","op":"set","persist":true,"v":1,"value":14}"#), "{msg}");
        assert!(settings::mac_matches(b"00112233445566778899aabbccddeeff", &msg, sent["proof"]["mac"].as_str().unwrap()));
        // Neither key is in what is sent.
        let text = sent.to_string();
        assert!(!text.contains("00112233445566778899aabbccddeeff"));
        let local = Signer::Local([7u8; settings::KEY_BYTES]);
        let sent = signed_request("gty-2", &fields, "CH==", &local);
        assert!(!sent.contains(&base64_encode(&[7u8; settings::KEY_BYTES])));
        assert_eq!(format!("{local:?} {token:?}"), "Signer::Local(..) Signer::Token(..)");
    }

    #[test]
    fn who_signs() {
        let dir = temp_dir("signers");
        settings::ensure_key(&dir).unwrap();
        let key = settings::read_key(&dir).unwrap();
        let env = Env { key_dirs: vec![dir.clone()], token: Some("tok".into()), ..Env::default() };
        let c = cmd(&["font", "X", "--persist"]);
        assert_eq!(signers(&c, &env), [Signer::Local(key), Signer::Token("tok".into())]);
        // --token alone, whatever else there is.
        assert_eq!(signers(&cmd(&["font", "X", "--persist", "--token", "given"]), &env), [Signer::Token("given".into())]);
        assert_eq!(signers(&c, &Env { key_dirs: vec![], ..env.clone() }), [Signer::Token("tok".into())]);
        assert_eq!(signers(&c, &Env { token: None, ..env.clone() }), [Signer::Local(key)]);
        assert_eq!(signers(&c, &Env::default()), []);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The CLI on a real pseudo-terminal: the test is the terminal, on the
    /// master side; the CLI opens the slave as if it were /dev/tty.
    #[cfg(unix)]
    mod pty {
        use super::*;
        use std::fs::File;
        use std::io::Read;
        use std::os::fd::{FromRawFd, OwnedFd};

        fn openpty() -> (File, PathBuf, OwnedFd) {
            let (mut master, mut slave) = (0, 0);
            // SAFETY: openpty writes two fds; the name and modes are optional.
            let rc = unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) };
            assert_eq!(rc, 0, "openpty: {}", io::Error::last_os_error());
            // SAFETY: both fds were just opened and are owned here.
            let (master, slave) = unsafe { (File::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
            let path = std::fs::read_link(format!("/proc/self/fd/{}", std::os::fd::AsRawFd::as_raw_fd(&slave)))
                .or_else(|_| {
                    // Not Linux: ttyname.
                    // SAFETY: ttyname returns a static string or null.
                    let p = unsafe { libc::ttyname(std::os::fd::AsRawFd::as_raw_fd(&slave)) };
                    if p.is_null() {
                        return Err(io::Error::last_os_error());
                    }
                    // SAFETY: a NUL-terminated string from ttyname.
                    Ok(PathBuf::from(unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().into_owned()))
                })
                .unwrap();
            (master, path, slave)
        }

        fn lflag(fd: &OwnedFd) -> libc::tcflag_t {
            // SAFETY: plain data, filled by tcgetattr.
            let mut t: libc::termios = unsafe { std::mem::zeroed() };
            // SAFETY: an open terminal fd.
            assert_eq!(unsafe { libc::tcgetattr(std::os::fd::AsRawFd::as_raw_fd(fd), &mut t) }, 0);
            t.c_lflag
        }

        /// Runs `gty <args>` against a fake terminal on the master side, which
        /// answers with `answer(request JSON)` per `Gty.Ctl=` request (if it
        /// answers those at all) and always answers DA1.
        fn run_against(a: &[&str], gty: Option<fn(&Value) -> Value>) -> (i32, String, String, Vec<Value>) {
            run_against_env(a, Env::default(), gty)
        }

        fn run_against_env(a: &[&str], env: Env, gty: Option<fn(&Value) -> Value>) -> (i32, String, String, Vec<Value>) {
            let (mut master, path, slave) = openpty();
            let before = lflag(&slave);
            let argv = args(a);
            let cli = std::thread::spawn(move || {
                let (mut out, mut err) = (Vec::new(), Vec::new());
                let mut open = || -> io::Result<Box<dyn Tty>> { Ok(Box::new(sys::open_raw(&path)?)) };
                let code = run(&argv, &env, &mut open, &mut out, &mut err);
                (code, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
            });
            // The terminal: read what the CLI writes, answer in order.
            let mut seen = Vec::new();
            let mut requests = Vec::new();
            let mut buf = [0u8; 4096];
            let deadline = Instant::now() + Duration::from_secs(10);
            'outer: while Instant::now() < deadline {
                let n = master.read(&mut buf).unwrap();
                seen.extend_from_slice(&buf[..n]);
                loop {
                    let Some(esc) = seen.iter().position(|&b| b == 0x1b) else { seen.clear(); break };
                    seen.drain(..esc);
                    if seen.starts_with(DA1) {
                        // gty's own answer.
                        master.write_all(b"\x1b[?62;4;22;52c").unwrap();
                        break 'outer;
                    }
                    let Some(end) = seen.windows(2).position(|w| w == b"\x1b\\") else { break };
                    if end == 0 {
                        seen.drain(..2);
                        continue;
                    }
                    let seq: Vec<u8> = seen.drain(..end + 2).collect();
                    if let Some(b64) = seq.strip_prefix(b"\x1b]1337;Gty.Ctl=") {
                        let req: Value = serde_json::from_slice(&base64_decode(&String::from_utf8_lossy(&b64[..b64.len() - 2]))).unwrap();
                        if let Some(answer) = gty {
                            let mut r = answer(&req);
                            r["v"] = json!(1);
                            r["id"] = req["id"].clone();
                            master.write_all(&reply(&r.to_string(), false)).unwrap();
                        }
                        requests.push(req);
                    }
                }
            }
            let (code, out, err) = cli.join().unwrap();
            // Raw mode is undone.
            assert_eq!(lflag(&slave), before);
            (code, out, err, requests)
        }

        #[test]
        fn answered_by_gty() {
            let (code, out, err, reqs) = run_against(&["get", "size"], Some(|_| json!({"ok": true, "key": "codeGty.fontSize", "short": "size", "value": 15, "layer": "override"})));
            assert_eq!((code, out.as_str(), err.as_str()), (0, "15\n", ""));
            assert_eq!(reqs.len(), 1);
            assert_eq!((&reqs[0]["v"], &reqs[0]["op"], &reqs[0]["key"]), (&json!(1), &json!("get"), &json!("size")));

            let (code, out, _, reqs) = run_against(&["font", "Fira Code"], Some(|_| json!({"ok": true, "family": "'Fira Code', monospace", "size": 13})));
            assert_eq!((code, out.as_str()), (0, ""));
            assert_eq!(reqs[0]["family"], json!("'Fira Code', monospace"));

            let (code, _, err, reqs) = run_against(&["font", "--reset"], Some(|r| if r["key"] == "size" { json!({"ok": false, "error": "denied", "message": "off"}) } else { json!({"ok": true}) }));
            assert_eq!(code, EXIT_FAILED);
            assert_eq!(reqs.len(), 2);
            assert!(err.contains("gty: off (denied)"));

            // --persist is sent as asked; the terminal's notTrusted is reported (exit 1).
            let (code, _, err, reqs) = run_against(
                &["set", "size", "14", "--persist"],
                Some(|_| json!({"ok": false, "error": "notTrusted", "message": "applied to this tab; not saved: saving is not implemented", "applied": "tab"})),
            );
            assert_eq!(code, EXIT_FAILED);
            assert_eq!(reqs[0]["persist"], json!(true));
            assert!(err.contains("applied to this tab; not saved"));
        }

        /// Like run_against_env, for a terminal with state (challenges): it
        /// answers every DA1 and keeps going until the CLI is done.
        fn run_stateful(a: &[&str], env: Env, mut gty: impl FnMut(&Value) -> Value) -> (i32, String, String, Vec<Value>, Vec<u8>) {
            let (mut master, path, slave) = openpty();
            let argv = args(a);
            let cli = std::thread::spawn(move || {
                let (mut out, mut err) = (Vec::new(), Vec::new());
                let mut open = || -> io::Result<Box<dyn Tty>> { Ok(Box::new(sys::open_raw(&path)?)) };
                let code = run(&argv, &env, &mut open, &mut out, &mut err);
                (code, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
            });
            let (mut seen, mut all, mut requests) = (Vec::new(), Vec::new(), Vec::new());
            let mut buf = [0u8; 4096];
            let deadline = Instant::now() + Duration::from_secs(20);
            while !cli.is_finished() && Instant::now() < deadline {
                let mut fds = libc::pollfd { fd: std::os::fd::AsRawFd::as_raw_fd(&master), events: libc::POLLIN, revents: 0 };
                // SAFETY: one pollfd, valid for the call.
                if unsafe { libc::poll(&mut fds, 1, 50) } <= 0 {
                    continue;
                }
                let n = master.read(&mut buf).unwrap();
                seen.extend_from_slice(&buf[..n]);
                all.extend_from_slice(&buf[..n]);
                loop {
                    let Some(esc) = seen.iter().position(|&b| b == 0x1b) else { seen.clear(); break };
                    seen.drain(..esc);
                    if seen.starts_with(DA1) {
                        seen.drain(..DA1.len());
                        master.write_all(b"\x1b[?62;4;22;52c").unwrap();
                        continue;
                    }
                    let Some(end) = seen.windows(2).position(|w| w == b"\x1b\\") else { break };
                    if end == 0 {
                        seen.drain(..2);
                        continue;
                    }
                    let seq: Vec<u8> = seen.drain(..end + 2).collect();
                    if let Some(b64) = seq.strip_prefix(b"\x1b]1337;Gty.Ctl=") {
                        let req: Value = serde_json::from_slice(&base64_decode(&String::from_utf8_lossy(&b64[..b64.len() - 2]))).unwrap();
                        let mut r = gty(&req);
                        r["v"] = json!(1);
                        r["id"] = req["id"].clone();
                        master.write_all(&reply(&r.to_string(), false)).unwrap();
                        requests.push(req);
                    }
                }
            }
            drop(slave);
            let (code, out, err) = cli.join().unwrap();
            (code, out, err, requests, all)
        }

        /// A terminal that checks proofs the way §9.1 says: a fresh challenge
        /// per `challenge`, used once; a MAC over the request without its proof.
        struct Checker {
            local: Option<[u8; settings::KEY_BYTES]>,
            token: Option<String>,
            issued: Vec<String>,
            n: u8,
        }

        impl Checker {
            fn answer(&mut self, r: &Value) -> Value {
                if r["op"] == "challenge" {
                    self.n += 1;
                    let c = base64_encode(&[self.n; 16]);
                    self.issued.push(c.clone());
                    return json!({"ok": true, "challenge": c, "ttlMs": 10000});
                }
                let Some(proof) = r.get("proof") else {
                    return json!({"ok": false, "error": "notTrusted", "message": "applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN", "reason": "notSigned", "applied": "tab"});
                };
                let c = proof["challenge"].as_str().unwrap().to_string();
                let Some(i) = self.issued.iter().position(|x| *x == c) else {
                    return json!({"ok": false, "error": "notTrusted", "message": "unknown", "reason": "unknownChallenge", "applied": "tab"});
                };
                self.issued.remove(i);
                let kind = proof["kind"].as_str().unwrap();
                let key: Option<Vec<u8>> = match kind {
                    "local" => self.local.map(|k| k.to_vec()),
                    _ => self.token.as_ref().map(|t| t.as_bytes().to_vec()),
                };
                let Some(key) = key else {
                    let reason = if kind == "local" { "noLocalSecret" } else { "noToken" };
                    return json!({"ok": false, "error": "notTrusted", "message": reason, "reason": reason, "applied": "tab"});
                };
                let Value::Object(m) = r else { unreachable!() };
                if !settings::mac_matches(&key, &mac_message(kind, &c, m), proof["mac"].as_str().unwrap()) {
                    return json!({"ok": false, "error": "notTrusted", "message": "applied to this tab; not saved: the signature does not match", "reason": "wrongMac", "applied": "tab"});
                }
                json!({"ok": true, "saved": ["codeGty.fontSize"], "scope": "user"})
            }
        }

        #[test]
        fn signed_saves() {
            let dir = temp_dir("pty-signed");
            settings::ensure_key(&dir).unwrap();
            let key = settings::read_key(&dir).unwrap();
            let token = "00112233445566778899aabbccddeeff".to_string();
            let both = Env { key_dirs: vec![dir.clone()], token: Some(token.clone()), ..Env::default() };

            // Signed with the local secret: one challenge, then the signed request.
            let mut t = Checker { local: Some(key), token: Some(token.clone()), issued: vec![], n: 0 };
            let (code, _, err, reqs, raw) = run_stateful(&["set", "size", "14", "--persist"], both.clone(), |r| t.answer(r));
            assert_eq!((code, err.as_str()), (0, "gty: saved codeGty.fontSize (user settings)\n"));
            assert_eq!(reqs.len(), 2);
            assert_eq!((&reqs[0]["op"], &reqs[1]["proof"]["kind"]), (&json!("challenge"), &json!("local")));
            // Neither key goes to the terminal.
            assert!(!raw.windows(token.len()).any(|w| w == token.as_bytes()));
            assert!(!String::from_utf8_lossy(&raw).contains(&base64_encode(&key)));
            assert!(!raw.windows(key.len()).any(|w| w == key));

            // The host has another secret (another machine): the local MAC is refused, the token is tried next.
            let mut t = Checker { local: Some([9; settings::KEY_BYTES]), token: Some(token.clone()), issued: vec![], n: 0 };
            let (code, _, err, reqs, _) = run_stateful(&["set", "size", "14", "--persist"], both.clone(), |r| t.answer(r));
            assert_eq!(code, 0, "{err}");
            let kinds: Vec<&Value> = reqs.iter().map(|r| if r["op"] == "challenge" { &r["op"] } else { &r["proof"]["kind"] }).collect();
            assert_eq!(kinds, [&json!("challenge"), &json!("local"), &json!("challenge"), &json!("token")]);

            // No secret here and a wrong --token: refused, and reported as the terminal says.
            let mut t = Checker { local: None, token: Some(token.clone()), issued: vec![], n: 0 };
            let (code, _, err, _, _) = run_stateful(&["set", "size", "14", "--persist", "--token", "ffffffffffffffffffffffffffffffff"], both.clone(), |r| t.answer(r));
            assert_eq!(code, EXIT_FAILED);
            assert_eq!(err, "gty: applied to this tab; not saved: the signature does not match (notTrusted)\n");

            // --token alone: no local proof at all, even with the secret readable.
            let mut t = Checker { local: Some(key), token: Some(token.clone()), issued: vec![], n: 0 };
            let tok = token.clone();
            let (code, _, _, reqs, _) = run_stateful(&["set", "size", "14", "--persist", "--token", &tok], both.clone(), |r| t.answer(r));
            assert_eq!(code, 0);
            assert_eq!(reqs[1]["proof"]["kind"], "token");

            // Nothing to sign with: sent unsigned, no challenge asked; §8.2's text.
            let mut t = Checker { local: Some(key), token: None, issued: vec![], n: 0 };
            let (code, _, err, reqs, _) = run_stateful(&["set", "size", "14", "--persist"], Env::default(), |r| t.answer(r));
            assert_eq!(code, EXIT_FAILED);
            assert_eq!(reqs.len(), 1);
            assert!(reqs[0].get("proof").is_none());
            assert_eq!(err, "gty: applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN (notTrusted)\n");

            // A terminal that gives no challenge (programSettings "tab"): the request goes unsigned, and its answer is reported.
            let (code, _, err, reqs, _) = run_stateful(&["set", "size", "14", "--persist"], both.clone(), |r| {
                json!({"ok": false, "error": "denied", "message": if r["op"] == "challenge" { "no challenge" } else { "applied to this tab; not saved: tab only" }, "applied": "tab"})
            });
            assert_eq!(code, EXIT_FAILED);
            assert_eq!(reqs.len(), 2);
            assert!(reqs[1].get("proof").is_none());
            assert!(err.contains("tab only (denied)"), "{err}");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn another_terminal_answers_only_da1() {
            let (code, out, err, reqs) = run_against(&["get"], None);
            assert_eq!((code, out.as_str()), (EXIT_NOT_GTY, ""));
            assert!(err.contains("not a code-gty terminal"), "{err}");
            assert_eq!(reqs.len(), 1);
        }
    }
}
