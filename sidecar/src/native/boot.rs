//! What the app and browser mode both need before the page runs: the files
//! the daemon and the shells read (unpacked next to the daemon's socket), the
//! daemon itself, the page's start-up data, the settings file, and the
//! choice of viewer. Also the desktop actions the page asks for (links,
//! notifications).

use super::client::{self, Daemon};
use serde_json::{json, Value};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// A file of the page: built into the binary, or (Linux) read from the
/// launcher at start (app/src/assets.rs).
pub struct Asset {
    pub bytes: &'static [u8],
    pub mime: &'static str,
}

/// Everything the binary embeds for the page and the shells.
pub struct Assets {
    /// A page file by its URL path ("/index.html", "/app.js", ...); the
    /// daemon's libghostty-vt is "/ghostty-vt.wasm".
    pub get: fn(&str) -> Option<Asset>,
    /// Shell-integration scripts: (path under shell-integration/, contents).
    pub shell_integration: &'static [(&'static str, &'static [u8])],
}

/// The daemon, running, and where the page's files were unpacked.
pub struct Prepared {
    pub daemon: Arc<Daemon>,
    /// gty-<version>-<build>/ next to the daemon's socket.
    pub unpacked: PathBuf,
    pub shell_integration: PathBuf,
}

/// Unpacks libghostty-vt (for the daemon) and the shell-integration scripts
/// (for the shells), private to this user, and starts the daemon so the page
/// does not wait for it.
pub fn prepare(version: &str, assets: &Assets) -> io::Result<Prepared> {
    let dir = client::default_dir();
    client::private_dir(&dir)?;
    // The local secret for signed saves (§9.1), if the daemon or VS Code has not made it yet.
    if let Err(e) = super::settings::ensure_key(&dir) {
        eprintln!("[gty] no local secret for gty --persist in {}: {e}", dir.display());
    }
    let unpacked = unpacked_dir(version);
    let vt = unpacked.join("ghostty-vt.wasm");
    let wasm = (assets.get)("/ghostty-vt.wasm").ok_or_else(|| io::Error::other("the page has no ghostty-vt.wasm"))?;
    client::write_once(&vt, wasm.bytes)?;
    let shell_integration = unpacked.join("shell-integration");
    for (name, data) in assets.shell_integration {
        client::write_once(&shell_integration.join(name), data)?;
    }
    let daemon = Arc::new(Daemon { dir, vt });
    drop(daemon.connect()?);
    Ok(Prepared { daemon, unpacked, shell_integration })
}

/// Where `prepare` unpacks: gty-<version>-<build>/ next to the daemon's socket.
pub fn unpacked_dir(version: &str) -> PathBuf {
    client::default_dir().join(format!("gty-{version}-{}", crate::BUILD_ID))
}

/// `$XDG_CONFIG_HOME/code-gty/settings.json` (or the platform's config dir):
/// VS Code's setting keys, e.g. {"terminal.integrated.fontSize": 15}.
pub fn settings_file() -> PathBuf {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")));
    base.unwrap_or_else(std::env::temp_dir).join("code-gty").join("settings.json")
}

pub fn read_settings(path: &Path) -> Value {
    match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(v @ Value::Object(_)) => v,
            Ok(_) | Err(_) => {
                eprintln!("[gty] {} is not a JSON object; using the defaults", path.display());
                json!({})
            }
        },
        Err(_) => json!({}),
    }
}

/// The most a settings profile file may hold (PLAN-osc1337-osc50-control §6.2).
pub const MAX_TEXT_FILE: u64 = 1024 * 1024;

/// A settings profile file for the page's `readText` (§6.2, §9): an absolute
/// path to a regular file of at most 1 MiB, as UTF-8 text. The error says why
/// not. Only the page gets the text, and it applies only the keys a tab may
/// change.
pub fn read_text(path: &str) -> Result<String, String> {
    use std::io::Read;
    let p = Path::new(path);
    // `Path::is_absolute` is per host OS: a Windows path is not one on Unix.
    if !p.is_absolute() {
        return Err("the path is not absolute".into());
    }
    let file_err = |e: io::Error| e.to_string();
    if !std::fs::metadata(p).map_err(file_err)?.is_file() {
        return Err("not a regular file".into());
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    // Never block on a FIFO swapped in after the check.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut opts, libc::O_NONBLOCK);
    let file = opts.open(p).map_err(file_err)?;
    let meta = file.metadata().map_err(file_err)?;
    if !meta.is_file() {
        return Err("not a regular file".into());
    }
    if meta.len() > MAX_TEXT_FILE {
        return Err("larger than 1 MiB".into());
    }
    // One byte more than the limit shows a file that grew meanwhile.
    let mut bytes = Vec::new();
    file.take(MAX_TEXT_FILE + 1).read_to_end(&mut bytes).map_err(file_err)?;
    if bytes.len() as u64 > MAX_TEXT_FILE {
        return Err("larger than 1 MiB".into());
    }
    String::from_utf8(bytes).map_err(|_| "not UTF-8 text".into())
}

/// The page's reply value for a `readText` request: `{ "text": … }` or `{ "error": … }`.
pub fn read_text_reply(path: &str) -> Value {
    match read_text(path) {
        Ok(text) => json!({ "text": text }),
        Err(error) => json!({ "error": error }),
    }
}

/// The most a saved download may be, decoded (the image path's cap, PLAN §5.5).
pub const MAX_DOWNLOAD: usize = 16 * 1024 * 1024;

/// The user's Downloads folder: `$XDG_DOWNLOAD_DIR` (or `~/Downloads`; the
/// page has no user-dirs.dirs parser), the home directory when there is no such folder.
pub fn downloads_dir() -> PathBuf {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from);
    let dir = std::env::var_os("XDG_DOWNLOAD_DIR").map(PathBuf::from).filter(|d| d.is_absolute()).or_else(|| home.as_ref().map(|h| h.join("Downloads")));
    match dir {
        Some(d) if d.is_dir() => d,
        Some(d) if d.parent().is_some_and(Path::is_dir) && std::fs::create_dir(&d).is_ok() => d,
        _ => home.unwrap_or_else(std::env::temp_dir),
    }
}

/// A file name that is safe to create: no directory part, no controls or
/// characters Windows refuses, no leading or trailing dots and spaces, at
/// most 128 characters (the page cleans it too; this is the program's own check).
pub fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c }).collect();
    let cleaned: String = cleaned.trim_matches(|c| c == '.' || c == ' ').chars().take(128).collect();
    let cleaned = cleaned.trim_end_matches(['.', ' ']).to_string();
    let stem = cleaned.split('.').next().unwrap_or("").to_ascii_lowercase();
    let reserved = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit());
    if cleaned.is_empty() {
        "download".into()
    } else if reserved {
        format!("_{cleaned}")
    } else {
        cleaned
    }
}

/// Saves `data` in `dir` as `name`, or `name (1)`, `name (2)`… when it is
/// already there (never overwrites: the file is created exclusively). Returns the path.
pub fn save_unique(dir: &Path, name: &str, data: &[u8]) -> Result<PathBuf, String> {
    use std::io::Write;
    let name = safe_file_name(name);
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name.as_str(), ""),
    };
    for n in 0..1000 {
        let candidate = if n == 0 { name.clone() } else { format!("{stem} ({n}){ext}") };
        let path = dir.join(&candidate);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                return match f.write_all(data).and_then(|()| f.flush()) {
                    Ok(()) => Ok(path),
                    Err(e) => {
                        let _ = std::fs::remove_file(&path);
                        Err(format!("cannot write {}: {e}", path.display()))
                    }
                };
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("cannot create {}: {e}", path.display())),
        }
    }
    Err("too many files with that name in the Downloads folder".into())
}

/// The page's reply value for a `saveFile` request: `{ "path": … }` or `{ "error": … }`.
pub fn save_file_reply(name: &str, base64: &str) -> Value {
    let data = super::ctl::base64_decode(base64);
    if data.len() > MAX_DOWNLOAD {
        return json!({ "error": "larger than 16 MB" });
    }
    match save_unique(&downloads_dir(), name, &data) {
        Ok(p) => json!({ "path": p.to_string_lossy() }),
        Err(error) => json!({ "error": error }),
    }
}

fn login_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".into())
    }
    #[cfg(unix)]
    {
        std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into())
    }
}

fn os_names() -> (&'static str, &'static str) {
    if cfg!(target_os = "macos") {
        ("mac", "darwin")
    } else if cfg!(windows) {
        ("windows", "win32")
    } else {
        ("linux", "linux")
    }
}

/// Which viewer shows the page: native/boot.ts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    WebView,
    Browser,
}

/// This machine's hostname (the page compares OSC 1337 `RemoteHost` with it).
fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: the buffer is 256 bytes and gethostname writes at most that many, ending in NUL when it fits.
        let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len() - 1) } == 0;
        if ok {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len() - 1);
            return String::from_utf8_lossy(&buf[..end]).into_owned();
        }
        String::new()
    }
    #[cfg(not(unix))]
    {
        std::env::var("COMPUTERNAME").unwrap_or_default()
    }
}

/// The page's start-up data (native/boot.ts): the bridge's address, and
/// what the session code needs to start a shell, or the session to claim
/// instead (`gty --attach`).
pub fn boot(ws: &str, version: &str, shell_integration: &Path, mode: Mode, attach: Option<u32>) -> Value {
    let settings_path = settings_file();
    let (os, node_platform) = os_names();
    let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default();
    let env: serde_json::Map<String, Value> = std::env::vars().map(|(k, v)| (k, v.into())).collect();
    json!({
        "ws": ws,
        "mode": match mode { Mode::WebView => "webview", Mode::Browser => "browser" },
        "version": version,
        "os": os,
        "nodePlatform": node_platform,
        "env": env,
        "home": home,
        "hostname": hostname(),
        "shell": login_shell(),
        "shellIntegrationDir": shell_integration,
        "settings": read_settings(&settings_path),
        "settingsFile": settings_path,
        "attach": attach,
    })
}

/// How the terminal is shown: `gty.viewer` (settings), GTY_VIEWER, or
/// --browser[=PATH] / --webview.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Viewer {
    /// The system web view, or a browser when it is missing (the default).
    Auto,
    WebView,
    Browser,
}

/// The viewer and the browser asked for, from the command line, the
/// environment and the settings, in that order. `args` are the program's
/// arguments; the viewer flags are taken out of them.
pub fn viewer(args: &mut Vec<String>, settings: &Value) -> Result<(Viewer, Option<String>), String> {
    let mut viewer = None;
    let mut browser = None;
    let mut rest = Vec::new();
    for a in args.drain(..) {
        if a == "--browser" {
            viewer = Some(Viewer::Browser);
        } else if let Some(p) = a.strip_prefix("--browser=") {
            viewer = Some(Viewer::Browser);
            browser = Some(p.to_string()).filter(|p| !p.is_empty());
        } else if a == "--webview" {
            viewer = Some(Viewer::WebView);
        } else {
            rest.push(a);
        }
    }
    *args = rest;
    let parse = |v: &str| match v {
        "auto" | "" => Ok(Viewer::Auto),
        "webview" => Ok(Viewer::WebView),
        "browser" => Ok(Viewer::Browser),
        other => Err(format!("unknown viewer {other:?} (auto, webview or browser)")),
    };
    let viewer = match viewer {
        Some(v) => v,
        None => match std::env::var("GTY_VIEWER") {
            Ok(v) => parse(&v)?,
            Err(_) => parse(settings.get("gty.viewer").and_then(Value::as_str).unwrap_or("auto"))?,
        },
    };
    let browser = browser
        .or_else(|| std::env::var("GTY_BROWSER").ok().filter(|b| !b.is_empty()))
        .or_else(|| settings.get("gty.browser").and_then(Value::as_str).map(str::to_string).filter(|b| !b.is_empty()));
    Ok((viewer, browser))
}

/// Web links only (the page checks too): anything else could open files or run handlers.
pub fn open_url(url: &str) {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) || url.chars().any(|c| c.is_control()) {
        return;
    }
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(url).spawn();
    #[cfg(windows)]
    let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(url).spawn();
    if let Err(e) = r {
        eprintln!("[gty] could not open {url}: {e}");
    }
}

/// A desktop notification, where there is a notifier (best effort).
pub fn notify(title: &str, body: &str) {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("notify-send").args(["--app-name=Ghostty", "--", title, body]).spawn();
    }
    // The text goes in as arguments, never into the script, so it cannot run anything.
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("osascript")
            .args(["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)"])
            .args(["-e", "end run", "--", title, body])
            .spawn();
    }
    #[cfg(windows)]
    {
        let _ = (title, body);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn viewer_flags_win_and_are_removed() {
        let settings = json!({ "gty.viewer": "webview", "gty.browser": "/usr/bin/firefox" });
        let mut a = args(&["--browser=/opt/chromium", "x"]);
        // GTY_VIEWER / GTY_BROWSER are not set in the test environment.
        let (v, b) = viewer(&mut a, &settings).unwrap();
        assert_eq!(v, Viewer::Browser);
        assert_eq!(b.as_deref(), Some("/opt/chromium"));
        assert_eq!(a, args(&["x"]));

        let mut a = args(&["--webview"]);
        assert_eq!(viewer(&mut a, &settings).unwrap(), (Viewer::WebView, Some("/usr/bin/firefox".into())));
    }

    #[test]
    fn viewer_settings_and_default() {
        assert_eq!(viewer(&mut vec![], &json!({})).unwrap(), (Viewer::Auto, None));
        assert_eq!(viewer(&mut vec![], &json!({ "gty.viewer": "browser" })).unwrap().0, Viewer::Browser);
        assert!(viewer(&mut vec![], &json!({ "gty.viewer": "tv" })).is_err());
    }

    #[test]
    fn file_names_are_made_safe() {
        assert_eq!(safe_file_name("report.pdf"), "report.pdf");
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_file_name("C:\\Users\\x\\a.txt"), "a.txt");
        assert_eq!(safe_file_name("a:b*c?.txt"), "a_b_c_.txt");
        assert_eq!(safe_file_name(".bashrc"), "bashrc");
        assert_eq!(safe_file_name("x\u{7}y\n.txt"), "x_y_.txt");
        assert_eq!(safe_file_name(""), "download");
        assert_eq!(safe_file_name(".."), "download");
        assert_eq!(safe_file_name("nul.txt"), "_nul.txt");
        assert_eq!(safe_file_name("COM1"), "_COM1");
        assert_eq!(safe_file_name(&"a".repeat(300)).len(), 128);
    }

    #[test]
    fn downloads_get_a_unique_name_and_never_overwrite() {
        let dir = std::env::temp_dir().join(format!("gty-dl-{}-{}", std::process::id(), line!()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = save_unique(&dir, "a.txt", b"one").unwrap();
        let b = save_unique(&dir, "a.txt", b"two").unwrap();
        let c = save_unique(&dir, "a.txt", b"three").unwrap();
        let d = save_unique(&dir, "noext", b"x").unwrap();
        let e = save_unique(&dir, "noext", b"y").unwrap();
        assert_eq!(a.file_name().unwrap(), "a.txt");
        assert_eq!(b.file_name().unwrap(), "a (1).txt");
        assert_eq!(c.file_name().unwrap(), "a (2).txt");
        assert_eq!(d.file_name().unwrap(), "noext");
        assert_eq!(e.file_name().unwrap(), "noext (1)");
        assert_eq!(std::fs::read(&a).unwrap(), b"one");
        assert_eq!(std::fs::read(&b).unwrap(), b"two");
        // A path in the name stays inside the folder.
        let f = save_unique(&dir, "../escape.txt", b"z").unwrap();
        assert_eq!(f.parent().unwrap(), dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hostname_is_one_clean_line() {
        let h = hostname();
        assert!(!h.contains('\0') && !h.contains('\n'));
        // On unix the kernel always has a name; the page compares RemoteHost with it.
        #[cfg(unix)]
        assert!(!h.is_empty());
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gty-readtext-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    #[test]
    fn read_text_reads_a_regular_file() {
        let f = temp("ok.json");
        std::fs::write(&f, "// c\n{\"a\": 1,}\n").unwrap();
        assert_eq!(read_text(f.to_str().unwrap()).unwrap(), "// c\n{\"a\": 1,}\n");
        assert_eq!(read_text_reply(f.to_str().unwrap())["text"], "// c\n{\"a\": 1,}\n");
    }

    #[test]
    fn read_text_caps_the_size_at_1_mib() {
        let f = temp("big.json");
        std::fs::write(&f, vec![b' '; MAX_TEXT_FILE as usize]).unwrap();
        assert_eq!(read_text(f.to_str().unwrap()).unwrap().len() as u64, MAX_TEXT_FILE);
        std::fs::write(&f, vec![b' '; MAX_TEXT_FILE as usize + 1]).unwrap();
        assert_eq!(read_text(f.to_str().unwrap()).unwrap_err(), "larger than 1 MiB");
        assert!(read_text_reply(f.to_str().unwrap())["error"].is_string());
    }

    #[test]
    fn read_text_refuses_what_is_not_a_file_or_not_absolute() {
        assert_eq!(read_text("work.json").unwrap_err(), "the path is not absolute");
        assert_eq!(read_text("~/work.json").unwrap_err(), "the path is not absolute");
        assert_eq!(read_text("./work.json").unwrap_err(), "the path is not absolute");
        let dir = temp("dir");
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(read_text(dir.to_str().unwrap()).unwrap_err(), "not a regular file");
        assert!(read_text(temp("missing.json").to_str().unwrap()).is_err());
        let bad = temp("bad.json");
        std::fs::write(&bad, [0xff, 0xfe]).unwrap();
        assert_eq!(read_text(bad.to_str().unwrap()).unwrap_err(), "not UTF-8 text");
    }
}
