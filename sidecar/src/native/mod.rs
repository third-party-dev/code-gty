//! The native app's side of the sidecar crate (the `native` feature): what
//! the desktop app (app/) and its browser mode (app/browser/, and the app
//! itself on Windows and macOS) share. Not built into the VSIX sidecar,
//! except `ctl`, the `gty` control command, which every build has (VS Code's
//! terminals run it as `gty-sidecar ctl`).
//!
//! - ctl: `gty font|set|get|unset|profile|token` (every build)
//! - settings: writing settings.json, watching it, and the local secret for
//!   signed saves (every build: the daemon makes the secret, the CLI reads it)
//! - client: finding, starting and connecting to the session daemon
//! - bridge: the page's WebSocket to the daemon
//! - boot: unpacking, the page's start-up data, settings, the viewer choice,
//!   links and notifications
//! - browser, http, launch: browser mode (PLAN-browser-support.md)
//! - page: the page's files as the Linux launcher carries them (app/pack.sh)
//! - sessions: `gty --list` and `gty --attach`

#[cfg(feature = "native")]
pub mod boot;
#[cfg(feature = "native")]
pub mod bridge;
#[cfg(feature = "native")]
pub mod browser;
#[cfg(feature = "native")]
pub mod client;
pub mod ctl;
#[cfg(feature = "native")]
mod http;
#[cfg(feature = "native")]
pub mod launch;
#[cfg(feature = "native")]
pub mod page;
#[cfg(feature = "native")]
pub mod sessions;
pub mod settings;

#[cfg(feature = "native")]
pub use boot::{Asset, Assets, Viewer};
