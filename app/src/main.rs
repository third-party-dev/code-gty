//! gty: code-gty's terminal as a desktop app.
//!
//! The window shows the extension's own terminal page in the system web view
//! (WebKitGTK, WKWebView or WebView2), and the page runs the extension's own
//! session code (extension/native/). Shells live in the sidecar daemon, the
//! same one VS Code uses, which is this binary run as `gty --server`. So the
//! terminal behaves the same in both, and sessions are shared.
//!
//!   page (WebSocket) --> bridge --> daemon socket --> PTYs
//!   page (window.ipc) --> here: title, clipboard, links, notifications, close
//!
//! With `--browser`, `gty.viewer: "browser"`, or (Windows) no WebView2, the
//! page is shown in a web browser instead (gty_sidecar::native::browser).

// A GUI program on Windows: no console window when started from Explorer.
#![cfg_attr(windows, windows_subsystem = "windows")]

mod assets;
mod clipboard;
#[cfg(all(windows, target_env = "gnu"))]
mod webview2_loader;

use gty_sidecar::native::{boot, bridge, browser, client, ctl, sessions, settings, Viewer};
use serde::Deserialize;
use std::borrow::Cow;
use std::time::{Duration, Instant};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{UserAttentionType, WindowBuilder};
use wry::http::{header::CONTENT_TYPE, Request, Response, StatusCode};
use wry::WebViewBuilder;

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// From the page (native/ipc.ts).
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum FromPage {
    Title { title: String },
    Open { url: String },
    ClipboardWrite { text: String },
    ClipboardRead { id: u64 },
    /// A settings profile file (PLAN-osc1337-osc50-control §6.2).
    ReadText { id: u64, path: String },
    /// `gty … --persist` (§4.3): sets one key of settings.json; no `value` removes it.
    SettingsUpdate {
        id: u64,
        key: String,
        #[serde(default)]
        value: Option<serde_json::Value>,
    },
    /// A file a program offered (PLAN §5.5): saved to the Downloads folder under a name not yet there; `data` is base64.
    SaveFile { id: u64, name: String, data: String },
    /// A MAC made with the local secret (§9.1), checked here, where the secret is.
    VerifyLocalMac { id: u64, message: String, mac: String },
    Notify { title: String, body: String },
    /// The window asks for attention: `critical`, `informational`, or `none` to stop.
    Attention { kind: String },
    Log { level: String, message: String },
    Quit,
    /// Browser mode only (sessions to end when the page is gone).
    Session {},
}

enum UserEvent {
    Page(FromPage),
    /// The clipboard's text, for the page's ClipboardRead `id`.
    ClipboardText { id: u64, text: String },
    /// The reply to a page's ReadText `id`: `{ text }` or `{ error }`.
    Reply { id: u64, value: serde_json::Value },
    /// settings.json changed (§4.4): its contents now.
    Settings(serde_json::Value),
}

fn main() {
    // The launcher runs this from memory (/proc/self/fd/N), and the daemon
    // is started as /proc/self/exe, so the kernel would name the process
    // "3" or "exe" in ps and top.
    #[cfg(target_os = "linux")]
    // SAFETY: PR_SET_NAME reads a NUL-terminated string of up to 16 bytes.
    unsafe {
        libc::prctl(libc::PR_SET_NAME, c"gty".as_ptr());
    }
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        // The session daemon, and the sidecar's other modes.
        Some("--server") | Some("--selftest") => std::process::exit(gty_sidecar::run_cli(&args)),
        Some("--version") => {
            parent_console();
            println!("gty {VERSION} (sidecar {})", gty_sidecar::BUILD_ID);
            return;
        }
        Some("--list") | Some("ls") if args.len() == 1 => {
            parent_console();
            std::process::exit(sessions::list_command())
        }
        // `gty font|set|get|unset|profile|token`: changes the terminal this runs in
        // (PLAN-osc1337-osc50-control §8), through the console it was started from.
        Some(word) if ctl::is_word(word) => {
            parent_console();
            std::process::exit(ctl::main(&args))
        }
        _ => {}
    }
    let attach = match sessions::attach_arg(&mut args) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("gty: {e}");
            std::process::exit(1);
        }
    };
    if let Err(e) = assets::load() {
        eprintln!("gty: {e}");
        std::process::exit(1);
    }
    // The system web view, or a web browser (PLAN-browser-support.md).
    let settings = boot::read_settings(&boot::settings_file());
    let (viewer, browser_path) = match boot::viewer(&mut args, &settings) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("gty: {e}");
            std::process::exit(2);
        }
    };
    if let Some(other) = args.first() {
        eprintln!("usage: gty [--attach [SESSION]] [--browser[=PATH] | --webview] | gty --list | gty --version | gty font|set|get|unset|profile|token ...  (unknown argument {other:?})");
        std::process::exit(2);
    }
    let in_browser = match viewer {
        Viewer::Browser => true,
        Viewer::WebView => false,
        Viewer::Auto => !webview_available(),
    };
    if in_browser {
        std::process::exit(browser::run(VERSION, &assets::ASSETS, browser_path, attach));
    }
    if let Err(e) = run(attach) {
        eprintln!("gty: {e}");
        std::process::exit(1);
    }
}

/// Windows: a GUI program has no console of its own, so the commands that
/// only print (and `gty font` and the other control words, which talk to the
/// console) use the console gty was started from, if any.
fn parent_console() {
    #[cfg(windows)]
    {
        extern "system" {
            fn AttachConsole(process: u32) -> i32;
        }
        const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
        // SAFETY: a plain Win32 call; without a parent console it fails and output goes nowhere, as before.
        unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
    }
}

/// Whether the system web view can be used. Linux and macOS: always, as this
/// binary started (WebKitGTK is linked; WKWebView is part of macOS). Windows:
/// when the WebView2 runtime is installed; GTY_TEST_NO_WEBVIEW2 pretends it
/// is not (for testing the fallback on machines that have it).
fn webview_available() -> bool {
    #[cfg(windows)]
    {
        if std::env::var_os("GTY_TEST_NO_WEBVIEW2").is_some() {
            eprintln!("[gty] GTY_TEST_NO_WEBVIEW2: as if WebView2 were missing");
            return false;
        }
        #[cfg(target_env = "gnu")]
        webview2_loader::set_dir(boot::unpacked_dir(VERSION));
        #[cfg(target_env = "gnu")]
        if !webview2_loader::runtime_available() {
            eprintln!("gty: the WebView2 runtime is not installed; showing the terminal in a web browser instead.");
            eprintln!("gty: install WebView2 from https://developer.microsoft.com/microsoft-edge/webview2/ for gty's own window");
            return false;
        }
    }
    true
}

/// The app's window; `attach`: the session to open instead of a new shell.
fn run(attach: Option<u32>) -> Result<(), Box<dyn std::error::Error>> {
    // The daemon gets libghostty-vt and the shells their integration
    // scripts, unpacked next to its socket (private to this user).
    let prepared = boot::prepare(VERSION, &assets::ASSETS)?;
    #[cfg(all(windows, target_env = "gnu"))]
    webview2_loader::set_dir(prepared.unpacked.clone());
    let bridge = bridge::start(prepared.daemon.clone())?;
    // Changes from now on reach the page (the boot data below has the file as it is now).
    let watcher = settings::Watcher::new(boot::settings_file());
    let boot_data = boot::boot(&bridge.url, VERSION, &prepared.shell_integration, boot::Mode::WebView, attach);
    // JSON is valid JavaScript, so this cannot inject anything.
    let init = format!("window.__GTY_BOOT__ = {boot_data};");

    // GLib names the program (and WebKit its cache, ~/.cache/<name>) after
    // argv[0], which the launcher's cached copy has as "gty-<build hash>".
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        extern "C" {
            fn g_set_prgname(name: *const std::ffi::c_char);
        }
        // SAFETY: GLib copies the string; called before GTK starts.
        unsafe { g_set_prgname(c"gty".as_ptr()) };
    }
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy: EventLoopProxy<UserEvent> = event_loop.create_proxy();
    let clipboard_proxy = proxy.clone();
    let settings_proxy = proxy.clone();
    watcher.spawn(move |v| settings_proxy.send_event(UserEvent::Settings(v)).is_ok())?;
    let window = WindowBuilder::new()
        .with_title("Ghostty")
        .with_inner_size(tao::dpi::LogicalSize::new(960.0, 600.0))
        .build(&event_loop)?;

    let builder = WebViewBuilder::new()
        .with_custom_protocol("gty".into(), |_id, req: Request<Vec<u8>>| {
            match assets::get(req.uri().path()) {
                Some(a) => Response::builder().header(CONTENT_TYPE, a.mime).body(Cow::Borrowed(a.bytes)),
                None => Response::builder().status(StatusCode::NOT_FOUND).body(Cow::Borrowed(&b""[..])),
            }
            .expect("response")
        })
        .with_initialization_script(init)
        .with_ipc_handler(move |req: Request<String>| match serde_json::from_str::<FromPage>(req.body()) {
            Ok(m) => {
                let _ = proxy.send_event(UserEvent::Page(m));
            }
            Err(e) => eprintln!("[gty] bad message from the page: {e}"),
        })
        .with_devtools(std::env::var_os("GTY_DEVTOOLS").is_some())
        .with_url("gty://localhost/index.html");

    #[cfg(any(target_os = "windows", target_os = "macos"))]
    let webview = builder.build(&window)?;
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let webview = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().ok_or("no GTK container")?)?
    };

    let mut clipboard = clipboard::Clipboard::new();
    let mut close_asked: Option<Instant> = None;
    let send = move |webview: &wry::WebView, event: serde_json::Value| {
        let _ = webview.evaluate_script(&format!("window.__gtyEvent && window.__gtyEvent({event})"));
    };

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                // The page closes its session first (and may ask to confirm,
                // as VS Code does). Asking twice quickly closes regardless, in
                // case the page cannot answer.
                if close_asked.is_some_and(|t| t.elapsed() < Duration::from_secs(2)) {
                    *control_flow = ControlFlow::Exit;
                    return;
                }
                close_asked = Some(Instant::now());
                send(&webview, serde_json::json!({ "type": "close" }));
            }
            Event::UserEvent(UserEvent::Page(m)) => match m {
                FromPage::Title { title } => window.set_title(&title),
                FromPage::Open { url } => boot::open_url(&url),
                FromPage::ClipboardWrite { text } => clipboard.set_text(&text),
                FromPage::ClipboardRead { id } => {
                    let proxy = clipboard_proxy.clone();
                    clipboard.read_text(move |text| {
                        let _ = proxy.send_event(UserEvent::ClipboardText { id, text });
                    });
                }
                FromPage::ReadText { id, path } => {
                    // Off the event loop: the file may be on a slow mount.
                    let proxy = clipboard_proxy.clone();
                    std::thread::spawn(move || {
                        let _ = proxy.send_event(UserEvent::Reply { id, value: boot::read_text_reply(&path) });
                    });
                }
                FromPage::SettingsUpdate { id, key, value } => {
                    let proxy = clipboard_proxy.clone();
                    std::thread::spawn(move || {
                        let _ = proxy.send_event(UserEvent::Reply { id, value: settings::update_reply(&boot::settings_file(), &key, value) });
                    });
                }
                FromPage::SaveFile { id, name, data } => {
                    // Off the event loop: up to 16 MB to decode and write.
                    let proxy = clipboard_proxy.clone();
                    std::thread::spawn(move || {
                        let _ = proxy.send_event(UserEvent::Reply { id, value: boot::save_file_reply(&name, &data) });
                    });
                }
                FromPage::VerifyLocalMac { id, message, mac } => {
                    let value = settings::verify_reply(&client::default_dir(), &message, &mac);
                    send(&webview, serde_json::json!({ "type": "reply", "id": id, "value": value }));
                }
                FromPage::Notify { title, body } => boot::notify(&title, &body),
                FromPage::Attention { kind } => match kind.as_str() {
                    "critical" => window.request_user_attention(Some(UserAttentionType::Critical)),
                    "informational" => window.request_user_attention(Some(UserAttentionType::Informational)),
                    "none" => window.request_user_attention(None),
                    _ => {}
                },
                FromPage::Log { level, message } => eprintln!("[gty {level}] {message}"),
                FromPage::Quit => *control_flow = ControlFlow::Exit,
                FromPage::Session {} => {}
            },
            Event::UserEvent(UserEvent::ClipboardText { id, text }) => {
                send(&webview, serde_json::json!({ "type": "reply", "id": id, "value": text }));
            }
            Event::UserEvent(UserEvent::Reply { id, value }) => {
                send(&webview, serde_json::json!({ "type": "reply", "id": id, "value": value }));
            }
            Event::UserEvent(UserEvent::Settings(settings)) => {
                send(&webview, serde_json::json!({ "type": "settings", "settings": settings }));
            }
            _ => {}
        }
    });
}
