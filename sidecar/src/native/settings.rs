//! gty's settings file and the local secret (PLAN-osc1337-osc50-control §4.3,
//! §4.4, §9.1):
//!
//! - [`update`]: `gty … --persist` in the native app and browser mode sets or
//!   removes one key of `settings.json`, keeping the user's key order
//!   (serde_json's `preserve_order`), through a temporary file renamed over
//!   the original, so a reader never sees half a file.
//! - [`Watcher`]: the app and browser mode look at the file's modification
//!   time every second and send the page the new contents (std only).
//! - `ctl-v1.key`: 32 random bytes in the daemon's directory, which signs
//!   saves that come from this machine. Made by whichever of the daemon, the
//!   native app and the extension host starts first ([`ensure_key`]); read by
//!   the CLI ([`cli_key`]) and checked by the app ([`verify_local_mac`]).
//!
//! In every build of the crate (the daemon makes the key, the CLI reads it).

use hmac::{KeyInit, Mac};
use serde_json::{Map, Value};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::ctl::{base64_decode, base64_encode};

pub const KEY_FILE: &str = "ctl-v1.key";
pub const KEY_BYTES: usize = 32;
/// How often the app and browser mode look at settings.json (§4.4).
pub const POLL: Duration = Duration::from_secs(1);

type HmacSha256 = hmac::Hmac<sha2::Sha256>;

// ---- settings.json ---------------------------------------------------------------

/// Sets `key` to `value` in the settings file (`None` removes it), creating
/// the file and its directory if missing. A file that is not a JSON object
/// is left alone, and the error says why. Returns the settings as written.
pub fn update(path: &Path, key: &str, value: Option<Value>) -> Result<Value, String> {
    // A settings.json that is a link (dotfiles) stays one: the file it points to is replaced.
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let shown = path.display();
    let mut settings = match fs::read(&target) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(Value::Object(m)) => m,
            Ok(_) => return Err(format!("{shown} is not a JSON object, so it was not changed")),
            Err(e) => return Err(format!("{shown} is not valid JSON (line {}, column {}), so it was not changed", e.line(), e.column())),
        },
        Err(e) if e.kind() == io::ErrorKind::NotFound => Map::new(),
        Err(e) => return Err(format!("cannot read {shown}: {e}")),
    };
    match value {
        // In place when the key is there: its position is kept.
        Some(v) => {
            settings.insert(key.to_string(), v);
        }
        None => {
            settings.shift_remove(key);
        }
    }
    let settings = Value::Object(settings);
    let mut text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    text.push('\n');
    write_atomic(&target, text.as_bytes()).map_err(|e| format!("cannot write {shown}: {e}"))?;
    Ok(settings)
}

/// Writes `data` to a new file next to `path`, then renames it over `path`.
pub fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let dir = path.parent().filter(|d| !d.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::create_dir_all(dir)?;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "settings.json".into());
    let mut tag = [0u8; 6];
    let _ = getrandom::fill(&mut tag);
    let tmp = dir.join(format!(".{name}.{}.{}.tmp", std::process::id(), tag.iter().map(|b| format!("{b:02x}")).collect::<String>()));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // The same permissions as the file it replaces (settings files are often 0600).
        let mode = fs::metadata(path).map(|m| m.permissions().mode() & 0o7777).unwrap_or(0o644);
        opts.mode(mode);
    }
    let result = (|| {
        let mut f = opts.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// The page's reply for a `settingsUpdate`: `{ ok: true, settings }` or `{ error }`.
pub fn update_reply(path: &Path, key: &str, value: Option<Value>) -> Value {
    if key.is_empty() || key.len() > 200 {
        return serde_json::json!({ "error": "not a settings key" });
    }
    match update(path, key, value) {
        Ok(settings) => serde_json::json!({ "ok": true, "settings": settings }),
        Err(error) => serde_json::json!({ "error": error }),
    }
}

/// What identifies a version of the file: modification time, size and (Unix)
/// inode, which a rename changes even within one tick of the clock.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Stamp(Option<(SystemTime, u64, u64)>);

fn stamp(path: &Path) -> Stamp {
    Stamp(fs::metadata(path).ok().map(|m| {
        #[cfg(unix)]
        let ino = std::os::unix::fs::MetadataExt::ino(&m);
        #[cfg(not(unix))]
        let ino = 0;
        (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len(), ino)
    }))
}

/// Notices changes to the settings file by its modification time (§4.4).
pub struct Watcher {
    path: PathBuf,
    last: Stamp,
}

impl Watcher {
    /// Starts from the file as it is now: only later changes count.
    pub fn new(path: PathBuf) -> Watcher {
        let last = stamp(&path);
        Watcher { path, last }
    }

    /// The new settings if the file changed since the last call: its object,
    /// or `{}` when it is gone. A file that does not parse (being edited) is
    /// skipped until it does, so the terminal keeps what it had.
    pub fn changed(&mut self) -> Option<Value> {
        let now = stamp(&self.path);
        if now == self.last {
            return None;
        }
        if now.0.is_none() {
            self.last = now;
            return Some(Value::Object(Map::new()));
        }
        let parsed = fs::read(&self.path).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).filter(Value::is_object);
        if parsed.is_some() {
            self.last = now;
        }
        parsed
    }

    /// Calls `on_change` with the new settings whenever the file changes, every
    /// [`POLL`], on a thread of its own, until `on_change` returns false.
    pub fn spawn(mut self, mut on_change: impl FnMut(Value) -> bool + Send + 'static) -> io::Result<std::thread::JoinHandle<()>> {
        std::thread::Builder::new().name("settings-watch".into()).spawn(move || loop {
            std::thread::sleep(POLL);
            if let Some(v) = self.changed() {
                if !on_change(v) {
                    return;
                }
            }
        })
    }
}

// ---- the local secret (§9.1) --------------------------------------------------------

/// Makes `<dir>/ctl-v1.key` (32 random bytes, 0600, `O_EXCL`) unless it
/// exists; whoever makes it first wins and the others use theirs.
pub fn ensure_key(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let mut key = [0u8; KEY_BYTES];
    getrandom::fill(&mut key).map_err(|e| io::Error::other(e.to_string()))?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut f = match opts.open(dir.join(KEY_FILE)) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
        Err(e) => return Err(e),
    };
    f.write_all(&key)?;
    f.sync_all()
}

/// The secret in `dir`: a regular file of 32 bytes, owned by this process's
/// effective user (Unix), so `sudo` does not sign with someone else's.
pub fn read_key(dir: &Path) -> Option<[u8; KEY_BYTES]> {
    let path = dir.join(KEY_FILE);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() != KEY_BYTES as u64 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid cannot fail.
        if meta.uid() != unsafe { libc::geteuid() } {
            return None;
        }
    }
    fs::read(&path).ok()?.try_into().ok()
}

/// Where the CLI looks for the secret: `$XDG_RUNTIME_DIR/code-gty`, then
/// `/tmp/code-gty-<uid>` (a login over SSH may have no `XDG_RUNTIME_DIR`);
/// `%LOCALAPPDATA%\code-gty` on Windows. It never makes one.
pub fn cli_key_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(unix)]
    {
        if let Some(rt) = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()) {
            dirs.push(PathBuf::from(rt).join("code-gty"));
        }
        // SAFETY: getuid cannot fail.
        let uid = unsafe { libc::getuid() };
        dirs.push(std::env::temp_dir().join(format!("code-gty-{uid}")));
    }
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        dirs.push(base.join("code-gty"));
    }
    dirs
}

/// The first usable secret in `dirs`.
pub fn cli_key(dirs: &[PathBuf]) -> Option<[u8; KEY_BYTES]> {
    dirs.iter().find_map(|d| read_key(d))
}

/// HMAC-SHA256(key, message), as base64.
pub fn mac(key: &[u8], message: &str) -> String {
    let mut m = <HmacSha256 as KeyInit>::new_from_slice(key).expect("HMAC takes a key of any length");
    m.update(message.as_bytes());
    base64_encode(&m.finalize().into_bytes())
}

/// Whether `mac` is the canonical base64 of HMAC-SHA256(key, message),
/// compared in equal time.
pub fn mac_matches(key: &[u8], message: &str, mac: &str) -> bool {
    let given = base64_decode(mac);
    let mut m = <HmacSha256 as KeyInit>::new_from_slice(key).expect("HMAC takes a key of any length");
    m.update(message.as_bytes());
    // verify_slice compares in equal time; the base64 must also be the one spelling of those bytes.
    m.verify_slice(&given).is_ok() && base64_encode(&given) == mac
}

/// Checks a MAC made with the secret in `dir`: `None` when there is no secret.
pub fn verify_local_mac(dir: &Path, message: &str, mac: &str) -> Option<bool> {
    read_key(dir).map(|k| mac_matches(&k, message, mac))
}

/// The page's reply for a `verifyLocalMac`: `{ ok }`, or `{ error }` with no secret.
pub fn verify_reply(dir: &Path, message: &str, mac: &str) -> Value {
    match verify_local_mac(dir, message, mac) {
        Some(ok) => serde_json::json!({ "ok": ok }),
        None => serde_json::json!({ "error": "no local secret" }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("gty-settings-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn update_keeps_the_order_of_keys() {
        let dir = temp("order");
        let f = dir.join("settings.json");
        fs::write(&f, "{\n  \"z.last\": 1,\n  \"codeGty.fontSize\": 13,\n  \"a.first\": {\"y\": 1, \"b\": 2}\n}\n").unwrap();
        update(&f, "codeGty.fontSize", Some(json!(15))).unwrap();
        update(&f, "codeGty.fontFamily", Some(json!("'X', monospace"))).unwrap();
        let text = fs::read_to_string(&f).unwrap();
        let keys: Vec<&str> = ["z.last", "codeGty.fontSize", "a.first", "\"y\"", "\"b\"", "codeGty.fontFamily"].to_vec();
        let at: Vec<usize> = keys.iter().map(|k| text.find(k).unwrap_or_else(|| panic!("{k} in {text}"))).collect();
        assert!(at.windows(2).all(|w| w[0] < w[1]), "order changed: {text}");
        assert!(text.contains("\"codeGty.fontSize\": 15"));
        // Removing a key keeps the others where they were.
        update(&f, "codeGty.fontSize", None).unwrap();
        let v: Value = serde_json::from_str(&fs::read_to_string(&f).unwrap()).unwrap();
        let order: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(order, ["z.last", "a.first", "codeGty.fontFamily"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_refuses_what_is_not_an_object_and_leaves_it() {
        let dir = temp("refuse");
        let f = dir.join("settings.json");
        for bad in ["[1, 2]", "\"text\"", "{ \"a\": 1, // a comment\n }", "{ nope"] {
            fs::write(&f, bad).unwrap();
            let err = update(&f, "codeGty.fontSize", Some(json!(14))).unwrap_err();
            assert!(err.contains("not changed"), "{err}");
            assert_eq!(fs::read_to_string(&f).unwrap(), bad);
            assert!(update_reply(&f, "codeGty.fontSize", None)["error"].is_string());
        }
        // No temporary files are left behind.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_creates_the_file_and_its_directory() {
        let dir = temp("create");
        let f = dir.join("deeper").join("code-gty").join("settings.json");
        let r = update_reply(&f, "codeGty.fontSize", Some(json!(16)));
        assert_eq!(r, json!({ "ok": true, "settings": { "codeGty.fontSize": 16 } }));
        assert_eq!(serde_json::from_str::<Value>(&fs::read_to_string(&f).unwrap()).unwrap(), json!({ "codeGty.fontSize": 16 }));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_is_atomic_and_keeps_the_mode_and_links() {
        let dir = temp("atomic");
        let f = dir.join("settings.json");
        fs::write(&f, "{\"a\": 1}").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            fs::set_permissions(&f, fs::Permissions::from_mode(0o600)).unwrap();
            let before = fs::metadata(&f).unwrap().ino();
            update(&f, "b", Some(json!(2))).unwrap();
            let after = fs::metadata(&f).unwrap();
            // A new file renamed over the old one, never the old one rewritten in place.
            assert_ne!(after.ino(), before);
            assert_eq!(after.permissions().mode() & 0o777, 0o600);
            // A link stays a link; its target gets the change.
            let real = dir.join("real.json");
            fs::write(&real, "{}").unwrap();
            let link = dir.join("link.json");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            update(&link, "c", Some(json!(3))).unwrap();
            assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
            assert_eq!(serde_json::from_str::<Value>(&fs::read_to_string(&real).unwrap()).unwrap(), json!({ "c": 3 }));
        }
        // Readers racing the writer only ever see a whole file.
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reader = {
            let (f, stop) = (f.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut reads = 0;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    if let Ok(b) = fs::read(&f) {
                        assert!(serde_json::from_slice::<Value>(&b).is_ok(), "torn read: {:?}", String::from_utf8_lossy(&b));
                        reads += 1;
                    }
                }
                reads
            })
        };
        for i in 0..200 {
            update(&f, "n", Some(json!("x".repeat(i * 37)))).unwrap();
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(reader.join().unwrap() > 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn watcher_sees_changes_by_modification_time() {
        let dir = temp("watch");
        let f = dir.join("settings.json");
        let mut w = Watcher::new(f.clone());
        assert_eq!(w.changed(), None);
        update(&f, "codeGty.fontSize", Some(json!(12))).unwrap();
        assert_eq!(w.changed(), Some(json!({ "codeGty.fontSize": 12 })));
        assert_eq!(w.changed(), None);
        // A hand edit that does not parse yet is skipped; the fixed one is sent.
        fs::write(&f, "{ \"codeGty.fontSize\": ").unwrap();
        assert_eq!(w.changed(), None);
        fs::write(&f, "{ \"codeGty.fontSize\": 20 }").unwrap();
        assert_eq!(w.changed(), Some(json!({ "codeGty.fontSize": 20 })));
        fs::remove_file(&f).unwrap();
        assert_eq!(w.changed(), Some(json!({})));
        assert_eq!(w.changed(), None);
        // The thread form.
        let (tx, rx) = std::sync::mpsc::channel();
        Watcher::new(f.clone()).spawn(move |v| tx.send(v).is_ok()).unwrap();
        update(&f, "x", Some(json!(1))).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), json!({ "x": 1 }));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_key_is_made_once_private_and_exclusive() {
        let dir = temp("key").join("code-gty");
        ensure_key(&dir).unwrap();
        let first = read_key(&dir).unwrap();
        // A second start keeps the first one's key (O_EXCL), as another program would.
        ensure_key(&dir).unwrap();
        assert_eq!(read_key(&dir).unwrap(), first);
        assert_eq!(fs::read(dir.join(KEY_FILE)).unwrap().len(), KEY_BYTES);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(dir.join(KEY_FILE)).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
            // O_EXCL: opening it for creation again fails.
            let again = fs::OpenOptions::new().write(true).create_new(true).open(dir.join(KEY_FILE));
            assert_eq!(again.unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        }
        // Only a 32-byte regular file counts.
        let other = temp("key-bad");
        fs::write(other.join(KEY_FILE), b"short").unwrap();
        assert_eq!(read_key(&other), None);
        #[cfg(unix)]
        {
            let link = temp("key-link");
            std::os::unix::fs::symlink(dir.join(KEY_FILE), link.join(KEY_FILE)).unwrap();
            assert_eq!(read_key(&link), None);
        }
        assert_eq!(cli_key(&[other.clone(), dir.clone()]), Some(first));
        assert_eq!(cli_key(std::slice::from_ref(&other)), None);
        let _ = fs::remove_dir_all(dir.parent().unwrap());
        let _ = fs::remove_dir_all(&other);
    }

    /// The owner check: a key that belongs to another user is not used. Runs
    /// only as root (chown needs it); otherwise it checks the uid comparison
    /// against this process's own files.
    #[cfg(unix)]
    #[test]
    fn a_key_owned_by_someone_else_is_not_used() {
        use std::os::unix::fs::MetadataExt;
        let dir = temp("key-owner");
        ensure_key(&dir).unwrap();
        // SAFETY: geteuid cannot fail.
        let me = unsafe { libc::geteuid() };
        assert_eq!(fs::metadata(dir.join(KEY_FILE)).unwrap().uid(), me);
        assert!(read_key(&dir).is_some());
        if me == 0 {
            let path = std::ffi::CString::new(dir.join(KEY_FILE).to_string_lossy().into_owned()).unwrap();
            // SAFETY: a valid path; chown to an ordinary uid.
            assert_eq!(unsafe { libc::chown(path.as_ptr(), 4242, 4242) }, 0);
            assert_eq!(read_key(&dir), None);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn macs_match_in_one_spelling_only() {
        let dir = temp("mac");
        ensure_key(&dir).unwrap();
        let key = read_key(&dir).unwrap();
        let m = mac(&key, "gty-ctl-v1\nlocal\nc\n{}");
        assert_eq!(verify_local_mac(&dir, "gty-ctl-v1\nlocal\nc\n{}", &m), Some(true));
        assert_eq!(verify_local_mac(&dir, "gty-ctl-v1\nlocal\nc\n{ }", &m), Some(false));
        assert_eq!(verify_local_mac(&dir, "gty-ctl-v1\nlocal\nc\n{}", &m.replace('=', "")), Some(false));
        assert_eq!(verify_reply(&dir, "x", &m), json!({ "ok": false }));
        assert_eq!(verify_reply(&temp("mac-none"), "x", &m), json!({ "error": "no local secret" }));
        // RFC 4231 test case 2.
        assert_eq!(
            base64_decode(&mac(b"Jefe", "what do ya want for nothing?")),
            [
                0x5b, 0xdc, 0xc1, 0x46, 0xbf, 0x60, 0x75, 0x4e, 0x6a, 0x04, 0x24, 0x26, 0x08, 0x95, 0x75, 0xc7, 0x5a, 0x00, 0x3f, 0x08, 0x9d, 0x27, 0x39, 0x83, 0x9d,
                0xec, 0x58, 0xb9, 0x64, 0xec, 0x38, 0x43
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
