//! The daemon's sessions from the command line, as tmux does it:
//!
//!   gty --list | gty ls        the sessions, in VS Code windows, gty windows or none
//!   gty --attach [SESSION]     open one in this window, taking it from wherever it is
//!
//! SESSION is an id from `--list`, or a unique part of a session's title. With
//! none, it is the newest session no window has.

use serde::Deserialize;
use std::io;
use std::time::{SystemTime, UNIX_EPOCH};

use super::client;

/// A session as the daemon lists it (Manage Sessions' SessionInfo).
#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct Session {
    pub id: u32,
    pub pid: Option<u32>,
    pub exited: bool,
    /// Some window has it.
    pub attached: bool,
    pub cols: u32,
    pub rows: u32,
    /// Unix time in milliseconds.
    pub created: u64,
    #[serde(default)]
    pub meta: Option<Meta>,
}

/// What the window that had the session last told the daemon about it.
#[derive(Deserialize, Debug, Clone, Default, PartialEq)]
pub struct Meta {
    pub title: Option<String>,
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub workspace: Option<String>,
}

impl Session {
    /// The name the user gave the tab, else its title.
    pub fn label(&self) -> &str {
        let m = self.meta.as_ref();
        m.and_then(|m| m.name.as_deref()).or_else(|| m.and_then(|m| m.title.as_deref())).unwrap_or("")
    }
    fn workspace(&self) -> &str {
        self.meta.as_ref().and_then(|m| m.workspace.as_deref()).unwrap_or("")
    }
    fn cwd(&self) -> &str {
        self.meta.as_ref().and_then(|m| m.cwd.as_deref()).unwrap_or("")
    }
    fn state(&self) -> &'static str {
        if self.exited {
            "exited"
        } else if self.attached {
            "attached"
        } else {
            "detached"
        }
    }
}

/// The running daemon's sessions, oldest first; `None` when no daemon is
/// running (this does not start one).
pub fn running() -> io::Result<Option<Vec<Session>>> {
    let Some(mut conn) = client::connect_running(&client::default_dir()) else {
        return Ok(None);
    };
    let listed = client::list(&mut conn);
    conn.shutdown();
    let mut sessions: Vec<Session> = serde_json::from_value(listed?).map_err(io::Error::other)?;
    sessions.sort_by_key(|s| s.created);
    Ok(Some(sessions))
}

/// `gty --list`: prints the sessions; the exit status is 1 when there are none.
pub fn list_command() -> i32 {
    match running() {
        Ok(Some(list)) if !list.is_empty() => {
            print!("{}", table(&list, now_ms()));
            0
        }
        Ok(_) => {
            eprintln!("gty: no sessions");
            1
        }
        Err(e) => {
            eprintln!("gty: cannot list the sessions: {e}");
            1
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// "5 min ago", as Manage Sessions says it.
fn age(now: u64, created: u64) -> String {
    let m = (now.saturating_sub(created) + 30_000) / 60_000;
    if m < 1 {
        "just now".into()
    } else if m < 60 {
        format!("{m} min ago")
    } else if (m + 30) / 60 < 48 {
        format!("{} h ago", (m + 30) / 60)
    } else {
        format!("{} days ago", (m + 720) / 1440)
    }
}

/// One line per session, in aligned columns under a header.
pub fn table(list: &[Session], now: u64) -> String {
    let header = ["ID", "STATE", "PID", "SIZE", "STARTED", "WORKSPACE", "TITLE", "CWD"].map(String::from);
    let rows: Vec<[String; 8]> = list
        .iter()
        .map(|s| {
            [
                s.id.to_string(),
                s.state().into(),
                s.pid.map_or("-".into(), |p| p.to_string()),
                format!("{}x{}", s.cols, s.rows),
                age(now, s.created),
                s.workspace().into(),
                s.label().into(),
                s.cwd().into(),
            ]
        })
        .collect();
    let mut width = [0usize; 8];
    for r in std::iter::once(&header).chain(&rows) {
        for (w, cell) in width.iter_mut().zip(r) {
            *w = (*w).max(cell.chars().count());
        }
    }
    let mut out = String::new();
    for r in std::iter::once(&header).chain(&rows) {
        let mut line = String::new();
        for (i, cell) in r.iter().enumerate() {
            if i > 0 {
                line.push_str("  ");
            }
            line.push_str(cell);
            line.push_str(&" ".repeat(width[i] - cell.chars().count()));
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out
}

/// Takes `--attach`, `--attach SESSION` or `--attach=SESSION` out of `args`:
/// `None` without it, `Some(None)` for the newest detached session.
pub fn take_attach(args: &mut Vec<String>) -> Option<Option<String>> {
    let mut found = None;
    let mut rest = Vec::with_capacity(args.len());
    let mut it = std::mem::take(args).into_iter().peekable();
    while let Some(a) = it.next() {
        if a == "--attach" {
            found = Some(it.next_if(|n| !n.starts_with('-')));
        } else if let Some(v) = a.strip_prefix("--attach=") {
            found = Some(Some(v.to_string()).filter(|v| !v.is_empty()));
        } else {
            rest.push(a);
        }
    }
    *args = rest;
    found
}

/// The session `--attach` means: by id, by a unique part of its title, or
/// (with none) the newest one no window has.
pub fn choose<'a>(spec: Option<&str>, list: &'a [Session]) -> Result<&'a Session, String> {
    let live = || list.iter().filter(|s| !s.exited);
    let Some(spec) = spec else {
        return live().filter(|s| !s.attached).max_by_key(|s| s.created).ok_or_else(|| {
            if live().next().is_some() {
                "every session is open in a window; give an id from `gty --list` to move one here".to_string()
            } else {
                "no sessions to attach".to_string()
            }
        });
    };
    if let Some(s) = spec.parse::<u32>().ok().and_then(|id| list.iter().find(|s| s.id == id)) {
        return if s.exited { Err(format!("session {} has exited", s.id)) } else { Ok(s) };
    }
    let needle = spec.to_lowercase();
    let matches: Vec<&Session> = live().filter(|s| s.label().to_lowercase().contains(&needle)).collect();
    match matches.as_slice() {
        [one] => Ok(one),
        [] => Err(format!("no session is {spec:?} (`gty --list` shows them)")),
        many => Err(format!(
            "{spec:?} could be any of sessions {}; give its id",
            many.iter().map(|s| s.id.to_string()).collect::<Vec<_>>().join(", ")
        )),
    }
}

/// Handles `--attach` in `args` (taking it out): the session id for the page
/// to claim, or `None` without the option.
pub fn attach_arg(args: &mut Vec<String>) -> Result<Option<u32>, String> {
    let Some(spec) = take_attach(args) else {
        return Ok(None);
    };
    let list = running().map_err(|e| format!("cannot list the sessions: {e}"))?.unwrap_or_default();
    let s = choose(spec.as_deref(), &list)?;
    if s.attached {
        eprintln!("gty: session {} ({}) moves here from the window that has it", s.id, s.label());
    }
    Ok(Some(s.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: u32, created: u64, attached: bool, exited: bool, title: &str) -> Session {
        Session {
            id,
            pid: (!exited).then_some(100 + id),
            exited,
            attached,
            cols: 80,
            rows: 24,
            created,
            meta: Some(Meta { title: Some(title.into()), cwd: Some("/home/u".into()), name: None, workspace: Some("ws".into()) }),
        }
    }

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn takes_attach_forms() {
        let mut a = args(&["--attach", "--browser"]);
        assert_eq!(take_attach(&mut a), Some(None));
        assert_eq!(a, args(&["--browser"]));
        let mut a = args(&["--webview", "--attach", "123"]);
        assert_eq!(take_attach(&mut a), Some(Some("123".into())));
        assert_eq!(a, args(&["--webview"]));
        let mut a = args(&["--attach=vim"]);
        assert_eq!(take_attach(&mut a), Some(Some("vim".into())));
        assert!(a.is_empty());
        let mut a = args(&["--browser"]);
        assert_eq!(take_attach(&mut a), None);
        assert_eq!(a, args(&["--browser"]));
    }

    #[test]
    fn chooses_newest_detached_by_default() {
        let list = [session(1, 10, false, false, "a"), session(2, 30, true, false, "b"), session(3, 20, false, false, "c"), session(4, 40, false, true, "d")];
        assert_eq!(choose(None, &list).unwrap().id, 3);
        let attached = [session(2, 30, true, false, "b")];
        assert!(choose(None, &attached).unwrap_err().contains("gty --list"));
        assert_eq!(choose(None, &[]).unwrap_err(), "no sessions to attach");
    }

    #[test]
    fn chooses_by_id_or_title() {
        let list = [session(11, 10, true, false, "vim notes.md"), session(22, 20, false, false, "bash"), session(33, 30, false, false, "bash"), session(44, 40, false, true, "top")];
        assert_eq!(choose(Some("11"), &list).unwrap().id, 11);
        assert_eq!(choose(Some("VIM"), &list).unwrap().id, 11);
        assert!(choose(Some("bash"), &list).unwrap_err().contains("22, 33"));
        assert!(choose(Some("44"), &list).unwrap_err().contains("exited"));
        assert!(choose(Some("top"), &list).is_err());
        assert!(choose(Some("emacs"), &list).is_err());
    }

    #[test]
    fn tabulates() {
        let now = 3 * 3_600_000;
        let list = [session(7, now - 90_000, false, false, "bash"), session(123456789, now - 2 * 3_600_000, true, false, "vim")];
        let t = table(&list, now);
        let lines: Vec<&str> = t.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].starts_with("ID         STATE     PID"));
        assert!(lines[1].starts_with("7          detached  107"));
        assert!(lines[1].contains("2 min ago"));
        assert!(lines[2].contains("attached") && lines[2].contains("2 h ago") && lines[2].ends_with("/home/u"));
    }

    #[test]
    fn parses_the_daemon_list() {
        let v = serde_json::json!([{ "id": 5, "pid": null, "exited": true, "attached": false, "mine": false, "cols": 100, "rows": 30, "created": 1, "meta": null }]);
        let s: Vec<Session> = serde_json::from_value(v).unwrap();
        assert_eq!(s[0].label(), "");
        assert_eq!(s[0].state(), "exited");
    }
}
