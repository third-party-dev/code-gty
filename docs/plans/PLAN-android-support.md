# code-gty on Android: Plan

Nov 27, 2026. Status: **proposed, nothing built**. The decisions in §6 are proposals waiting for a yes or no; §7 is the order of work once they are taken.

"Android support" can mean three different things, and this plan treats them as three phases:

- **A. The VS Code extension in code-server on Android** (code-server running in Termux, opened in the phone's browser). This needs a sidecar that runs on Android, and the extension choosing it.
- **B. `gty` on Android, in browser mode**, run from a Termux shell, with the terminal shown in the phone's browser. This reuses browser mode ([PLAN-browser-support.md](PLAN-browser-support.md)) almost as it is.
- **C. A standalone `gty` Android app (APK)** with its own window (Android's WebView), with no need for Termux. This is a new host, comparable in size to the macOS app. The plan sketches it, but proposes leaving it for later (D5).

All three need the same page change: **touch and soft-keyboard input** (§3.5). That change also helps code-server on tablets and phones in general.

## 1. Why

Termux gives Android a full Linux userland (bash, zsh, git, Python, compilers), and code-server runs in it; people use both on phones, tablets and Chromebooks with Android apps. Today code-gty does not work there: the VSIX has no sidecar Android can run (as far as anyone has checked), the extension would not choose one, and the page cannot be used without a hardware keyboard and mouse.

**Goals**

- Phase A: install code-gty in code-server running in Termux (aarch64 and x86_64), and use it as on Linux: shells, persistent sessions, shell integration, images, links.
- Phase B: `gty` started in Termux opens the terminal in the default Android browser, with the same page, settings and daemon, so sessions are shared with code-server running as the same Termux user.
- In both: the terminal can be used with only a touch screen and a soft keyboard (extra-keys row, touch scrolling, selection), and works as before with a hardware keyboard.
- No change in behaviour on any existing platform. The touch support is used only where the device has a coarse pointer, or when the setting turns it on.

**Non-goals**

- Phase C in this round (D5): no APK, no Play Store listing.
- Android below 7.0 (API 24, Termux's own minimum) and 32-bit ARM (armv7) Android in the first round (D3).
- Running without Termux (or a similar userland) in phases A and B: they rely on its shells, its `$PREFIX` and its `TMPDIR`.
- Replacing Termux's own terminal. code-gty in Termux is for people who want Ghostty's emulation, code-server integration or shared sessions.
- Root-only features.

## 2. Facts this plan rests on

Facts marked **(to confirm)** are believed true but not checked; step 1 of §7 (the spike) checks each one before anything else is built.

1. **Android is Linux, but not GNU/Linux.** The kernel ABI is Linux's, so a static Linux binary can run, but the C library is bionic, there is no `/bin/sh` (the system shell is `/system/bin/sh`; Termux's is `$PREFIX/bin/sh`, with `$PREFIX` = `/data/data/com.termux/files/usr`), no `/tmp`, no `/etc/passwd` and no `/etc/resolv.conf`. Termux sets `TMPDIR`, `HOME`, `PREFIX` and `SHELL` (to confirm `SHELL`).
2. **The sidecar assumes those paths in a few places.** `sidecar/src/lib.rs` (`--selftest`) and `sidecar/src/native/boot.rs` fall back to `/bin/sh`; `extension/src/profiles.ts` falls back to `/bin/sh` when `SHELL` and the login shell are missing; `sidecar/src/native/client.rs` and `extension/src/daemon.ts` use `XDG_RUNTIME_DIR`, then the temp dir (Rust's `temp_dir()` reads `TMPDIR`, then `/tmp`; Node's `os.tmpdir()` the same).
3. **Rust's Android targets are not `target_os = "linux"`.** `aarch64-linux-android` and `x86_64-linux-android` have `target_os = "android"`. The sidecar has `cfg(target_os = "linux")` in `procinfo.rs` (foreground process name from `/proc/<pid>/comm`), `native/client.rs`, and `app/browser/src/main.rs`; built for Android those would silently take the "other Unix" path. Each needs `any(target_os = "linux", target_os = "android")`.
4. **Termux's Node.js reports `process.platform === "android"`.** The extension already maps any non-Windows, non-macOS platform to `linux` for keys and profiles (`terminalConfig.ts`, `profiles.ts`), so most of the extension works as is. `sidecarBinary.ts` looks for `bin/gty-sidecar` and does not look at the platform, so it would run whatever the VSIX ships.
5. **VS Code has no `android` target platform for extensions.** VSIX targets are `win32-*`, `linux-x64|arm64|armhf`, `alpine-*`, `darwin-*` and `web`. How code-server on Termux picks a platform-specific extension from Open VSX, and whether it will install a `linux-arm64` VSIX given as a file, is **(to confirm)**: VS Code's own platform detection does not know `android`, and code-server's Termux build may patch it.
6. **Android apps run under a seccomp filter.** Zygote installs it in every app process (Android 8+), and a blocked system call kills the process with `SIGSYS` rather than returning `ENOSYS`, so a library's "try the new call, fall back" probe can crash. Termux's processes, and therefore the sidecar in phases A and B, are app processes. A static musl binary built for Linux makes system calls that bionic would not (for example `statx`, `clone3`, `faccessat2`, `close_range`, `rseq`, depending on the Rust std and musl versions); whether any of them is blocked on Android 7–15 is **(to confirm)**. Binaries built for the Android targets use bionic and the NDK, and are what Android itself supports.
7. **Processes started through `adb shell` are not app processes.** They do not get the app seccomp filter, and run as the `shell` user, with other SELinux rules. Tests must run inside the Termux app (its `RUN_COMMAND` intent, or a debuggable Termux build and `run-as`; whether `run-as` applies the filter is **to confirm**) to test what users get.
8. **Termux can execute files in its own data directory** because it targets API 28. Apps targeting API 29 or later cannot (W^X: only files under the app's `nativeLibraryDir`, installed from the APK's `lib/`, are executable). This matters for phase C only.
9. **Android 12+ kills "phantom processes".** The system counts the child processes of all apps and kills them beyond 32, and also kills processes that use too much CPU in the background. A long-lived daemon plus a shell per tab counts against that. Termux documents how to turn it off (`settings put global settings_enable_monitor_phantom_procs false` on Android 14+, a `device_config` command over adb on 12–13). Termux's wake lock and its foreground notification keep it running when the screen is off.
10. **Some Android 15+ devices use 16 KB memory pages.** ELF segments must be aligned to 16 KB to load there. NDK r27 and later can link with `-z max-page-size=16384`; what the Zig-linked static musl binaries use today is **(to confirm)** with `readelf -l`.
11. **Android browsers have no app mode and no command line.** Chrome for Android cannot be started with `--app` or a private profile. Termux opens URLs with `termux-open-url` (in the `termux-tools` package, always installed) or `am start -a android.intent.action.VIEW -d <url>`. Chrome can "Add to Home screen", which opens a page without the address bar; that is the user's choice (as D3 of the browser plan).
12. **Soft keyboards do not send ordinary key events.** Gboard and Samsung Keyboard send `keydown` with `key: "Unidentified"` and `keyCode: 229` for most input, and deliver text through `beforeinput`, `input` and composition events, often re-sending the whole word being composed. They have no Esc, Ctrl, Alt, Tab or arrow keys (Termux adds an "extra keys" row for this). The page handles composition (`term/terminal.ts`, a hidden textarea) but drops `keyCode === 229` keydowns and has no touch handling at all.
13. **There is no X11 or Wayland clipboard on Android.** arboard (used by browser mode) has no Android backend. Termux's `termux-clipboard-get` and `termux-clipboard-set` need the Termux:API app and package. In the page, the web clipboard API works on a user gesture.
14. **Notifications and links have Termux equivalents.** `notify-send` and `xdg-open` (used by `native/boot.rs`) do not exist; `termux-notification` (Termux:API) and `termux-open-url` do.
15. **Termux builds its own WebKitGTK** (in its X11 repository), linked against bionic. The glibc app (`gty-linux-arm64`) cannot run on Android at all, so on Android the app's window is phase C or nothing.
16. **The emulator runs Android for x86_64 at full speed with KVM.** The Android emulator in Docker needs `/dev/kvm`; GitHub's Ubuntu runners provide it. Termux publishes APKs for x86_64. `apkd` in this workspace (`thirdparty.android.emu`, `thirdparty.android.sdk`) already manages the SDK and emulators.

## 3. Design

### 3.1 Pieces

```
Phase A: code-server in Termux
  code-server (Termux node, process.platform "android")
    └─ code-gty (the linux-arm64 or linux-x64 VSIX)
         └─ bin/gty-sidecar-android (new, bionic)  ── daemon in $TMPDIR/code-gty-<uid>  ── PTYs: $SHELL / $PREFIX/bin/sh
  phone browser ── code-server ── webview ── page (+ touch and soft-keyboard input, §3.5)

Phase B: gty in Termux
  gty-android-arm64 / gty-android-x64 (launcher script, no app payload)
    └─ gty-browser (bionic) --browser
         ├─ HTTP + WebSocket on 127.0.0.1 (unchanged)
         ├─ the same daemon as phase A (shared sessions)
         ├─ clipboard, notifications, links: termux-* commands when present (§3.4)
         └─ termux-open-url http://127.0.0.1:<port>/  ── the default browser

Phase C (later, D5): gty.apk
  Activity + Android WebView ── the page (assets) ── bridge ── libgty_sidecar.so run as a process
```

### 3.2 The sidecar for Android

- **Targets (D1):** `aarch64-linux-android` and `x86_64-linux-android`, built with the NDK (pinned, r27 or later, API level 24) through `cargo-ndk`, in a new `sidecar-build-android` stage of the Dockerfile, with `-z max-page-size=16384` (§2.10). Not the static musl binaries already built: those may die from seccomp (§2.6), and the Android targets are what Android supports. If the spike finds that the musl binaries work on every Android version tested, D1 can switch to them and this stage is not needed.
- **Code changes:**
  - every `cfg(target_os = "linux")` that means "has `/proc`" becomes `any(target_os = "linux", target_os = "android")` (§2.3), and clippy runs for the Android targets in `sidecar-check`;
  - the shell fallback is `$SHELL`, then `$PREFIX/bin/sh`, then `/system/bin/sh` on Android (`lib.rs` `--selftest`, `native/boot.rs`);
  - the daemon directory is unchanged (`XDG_RUNTIME_DIR`, then `TMPDIR`): on Termux that is `$TMPDIR/code-gty-<uid>`, private to Termux's user;
  - `portable-pty` on bionic: `openpty` exists from API 23; the spike checks that it builds and that process-group kill and `tcgetpgrp` work.
- **Unchanged:** the protocol, the daemon, the replay buffer, wasmi and the libghostty-vt module (§2.6 does not concern WebAssembly).

### 3.3 The extension on Android (phase A)

- **Which binary.** `sidecarBinary.ts` picks `bin/gty-sidecar-android` when `process.platform === "android"`, with its own `.sha256`, and otherwise `bin/gty-sidecar` as today. The error for a missing binary names `android-<arch>`.
- **Packaging (D2).** The Android binary goes into the existing `linux-arm64` and `linux-x64` VSIXes, beside the Linux one: about 4 MB more each, no new VSIX target (there is none, §2.5). How code-server on Termux installs it depends on §2.5:
  - if it installs from Open VSX as `linux-arm64`, nothing more is needed;
  - if not, the README documents `code-server --install-extension code-gty-linux-arm64-<version>.vsix`, and, if code-server refuses that too, the plan adds a `universal` VSIX for Android only (published to the GitHub release, not the marketplaces) with both Android binaries.
- **Shell and environment.** `profiles.ts` falls back to `$PREFIX/bin/sh` before `/bin/sh` when `process.platform === "android"`. Shell integration needs no change: the scripts run under Termux's bash, zsh and fish. `os.userInfo()` is wrapped already (`loginShell()`).
- **Links and files.** File links already open in code-server's editor. `file://` paths are Termux paths and need no change.

### 3.4 gty in Termux (phase B)

- **The file.** `gty-android-arm64` and `gty-android-x64`: the launcher script with one program (browser mode, built for Android as §3.2, with the `page-payload` feature) and the page. No app payload, since the app cannot run on Android (§2.15). `app/pack.sh` already takes the payloads separately; it gains a "browser only" form.
- **The launcher (`app/gty.sh`).**
  - The first line, `#!/bin/sh`, does not resolve on Android. Termux's `termux-exec` (installed by default) rewrites it to `$PREFIX/bin/sh`; without it, the user runs `sh gty`. The README says so.
  - Detecting Android: `uname -o` prints `Android`, or `/system/bin/app_process` exists. On Android the launcher skips the WebKitGTK check and always runs browser mode; `gty.viewer` = `webview` gives a message that Android has no web-view app (yet). The Linux files, run on Android, say to use `gty-android-*`, as the wrong-libc message does today.
  - Running from memory: Termux's Python has `os.memfd_create`; whether SELinux lets a Termux process execute a memfd is **(to confirm)**. Otherwise the existing fallback, `~/.cache/gty/bin`, works (§2.8).
- **Browser mode on Android** (`sidecar/src/native/`, `cfg(target_os = "android")`):
  - starting the browser (`launch.rs`): `gty.browser` / `GTY_BROWSER` if set (an `am start` line, say, to choose Firefox: `am start -n org.mozilla.firefox/.App -a android.intent.action.VIEW -d`); otherwise `termux-open-url`, then `am start -a android.intent.action.VIEW -d`. No profiles and no app mode (§2.11): the page opens in the user's browser, as Safari does today;
  - clipboard (`browser.rs`): `termux-clipboard-set` and `termux-clipboard-get` when they are on `PATH` (Termux:API); otherwise the page's own clipboard (the web API, which works on the user's tap or key press), and OSC 52 from a program is dropped with a note in the log;
  - notifications: `termux-notification` when present, otherwise none; links: `termux-open-url`;
  - lifetime: Android browsers suspend pages in the background, so a 5 s grace after the last page disconnects would end the server whenever the user switches apps. On Android the server stays until `gty` is stopped (Ctrl+C in Termux) or the last session ends, and the page reconnects when it comes back (D4).
- **Security.** As browser mode on Linux: 127.0.0.1, `Origin` and `Host` checks, no authentication. On Android every app is its own user, so "anyone else on the same machine" (browser plan §5.2) means any other installed app with the INTERNET permission can connect to the port while gty runs. That is a bigger exposure than on a desktop. Proposed (D6): on Android, browser mode requires a token in the URL fragment (`#t=<random>`), which only the browser opened by gty receives (an intent, not a command line other apps can read), and the page sends it in the WebSocket handshake; this is the one place where this plan departs from D5 of the browser plan.

### 3.5 Touch and soft keyboard (the page, all phases)

In `extension/term/` and `extension/webview/`, shared by every host. On when `matchMedia("(pointer: coarse)")` matches, or by `codeGty.touch` = `"on"` (`"auto"` the default, `"off"`).

- **Soft-keyboard text.** Stop dropping `keyCode === 229` keydowns: take text from `beforeinput` (`insertText`, `insertCompositionText`, `deleteContentBackward`) and the hidden textarea, diffing what the keyboard re-sends, so that what is sent to the PTY is each character once and Backspace as DEL. Autocorrect, autocapitalisation and suggestions are turned off on the textarea (`autocapitalize="off"`, `autocorrect="off"`, `spellcheck="false"`, `inputmode="text"`); Gboard may still compose, so composition stays supported.
- **Extra-keys row.** A row above the soft keyboard (shown when the keyboard is open, using `visualViewport`), like Termux's: Esc, Tab, Ctrl, Alt, the arrows, Home, End, PgUp, PgDn, `-`, `/`, `|`, `~`. Ctrl and Alt are sticky for the next key (tap) or locked (double tap). The keys go through the same encoder as hardware keys (`term/keyboard.ts`), so kitty keyboard protocol and application cursor mode are respected. Its keys are a setting (`codeGty.touch.extraKeys`, a list), as in Termux's `extra-keys`.
- **Viewport.** The terminal resizes to `visualViewport` when the keyboard opens, so the cursor row stays visible, and the PTY gets the new size (debounced, so the keyboard animation does not send a dozen resizes).
- **Touch.** One-finger drag scrolls the scrollback, or sends wheel events when the program has mouse reporting on (as a mouse wheel); a tap sends a click when mouse reporting is on, otherwise focuses and opens the keyboard; a long press starts a selection with two handles and a small Copy / Paste bar; two-finger pinch changes the font size for this view (not the setting).
- **Hardware keyboards on Android** (Chromebooks, tablets with keyboards) send ordinary key events, and keep the current path.

### 3.6 Phase C: a standalone app (later, D5)

For the record, so the earlier phases do not close it off:

- A small Android app (Kotlin, Gradle, in `android/`): one Activity with Android's WebView, loading the page from the APK's assets through `WebViewAssetLoader` (an `https://appassets.androidplatform.net/` origin, no network server); IPC through `addJavascriptInterface` in place of `window.ipc`, and the daemon frames over a local socket the app bridges. tao and wry support Android (as Tauri does), which would keep more of `app/src/main.rs`; which of the two is less work is a question for that phase.
- The sidecar ships as `lib/<abi>/libgty_sidecar.so` and runs from `nativeLibraryDir` (§2.8), started by a foreground service, so sessions survive the Activity.
- Without Termux there is only `/system/bin/sh` and toybox: no package manager, editors or compilers. Sessions cannot be shared with Termux (another Android user). That is why the plan proposes not to build it yet: the value is in a userland, which Termux already provides, and phase B gives Termux users the same terminal.

### 3.7 Configuration

| Where | Key / form | Values |
|---|---|---|
| VS Code / gty settings | `codeGty.touch` | `"auto"` (default: on with a coarse pointer), `"on"`, `"off"` |
| VS Code / gty settings | `codeGty.touch.extraKeys` | the extra keys, e.g. `["ESC", "TAB", "CTRL", "ALT", "LEFT", "DOWN", "UP", "RIGHT"]` |
| gty settings | `gty.browser` | on Android, an `am start …` line or a command (default: `termux-open-url`) |
| environment | `GTY_BROWSER_NO_LAUNCH=1` | as today: print the address instead |

The gty settings file is `~/.config/code-gty/settings.json` in Termux's home, as on Linux.

## 4. Testing

- **Unit (page):** the soft-keyboard input diffing, with recorded event sequences from Gboard, Samsung Keyboard and SwiftKey (§2.12: recorded once on real devices in the spike, kept as fixtures); the extra-keys encoder (sticky and locked modifiers, application cursor mode, kitty protocol); touch gestures with synthetic pointer events.
- **Webview (Chromium, Firefox, WebKit, as `test-webview`):** the page with mobile emulation (Playwright's device descriptors: coarse pointer, touch, a small viewport, a `visualViewport` that shrinks): extra keys appear, a drag scrolls, a long press selects, a pinch changes the font size; and with a fine pointer nothing changes.
- **Sidecar:** clippy and `cargo test` for both Android targets (built; tests run in the emulator, below); `readelf -l` checks 16 KB alignment (§2.10).
- **Emulator, in Docker with KVM and in GitHub Actions** (a new `android` job: an x86_64 Android image per API level 24, 29, 34 and 35, Termux installed from its GitHub release APK; `apkd`'s emulator tooling may serve locally):
  - in Termux's app process (§2.7, through `RUN_COMMAND`): `gty-sidecar-android --selftest`, the conformance tests against the Android sidecar (the Node test runner on Termux's `nodejs`), and the daemon surviving its client;
  - phase B: `gty-android-x64` with `GTY_BROWSER_NO_LAUNCH=1`, then Playwright on the host against the forwarded port (`adb forward`): typing, resize, paste, reload and reattach; and once with Chrome in the emulator opened by `termux-open-url`;
  - phase A: code-server in Termux, the VSIX installed (whichever way §2.5 allows), and the existing e2e suite against the forwarded port.
- **Real devices (release checklist):** an arm64 phone on Android 12 or later (phantom process killer on), a Samsung device (its keyboard and its process killing), a tablet or Chromebook with a hardware keyboard, and a 16 KB-page device or the 16 KB emulator image.

## 5. Risks

- **Seccomp (§2.6).** The reason D1 builds for the Android targets. If a call is still blocked on some version, the symptom is a daemon that dies with `SIGSYS`; the emulator matrix covers API 24 to 35 for this.
- **The phantom process killer and background limits (§2.9).** Sessions can be killed when Termux is in the background. Not something code-gty can prevent; the README points to Termux's wake lock and to turning the killer off, and the daemon's state file lets the extension notice and say why ("the sidecar was killed by Android").
- **Soft keyboards (§2.12).** The input diffing is heuristic: each keyboard and version behaves a little differently, and swipe typing and voice input send whole words or sentences. Keep the fixtures from real keyboards, and keep a setting that sends the textarea's contents raw on Enter as a fallback.
- **code-server on Termux (§2.5).** If code-server will not install a platform VSIX on `android` at all, phase A needs the universal Android VSIX, released outside the marketplaces. Found out in the spike, before the rest is built.
- **Exposure of browser mode to other apps (§3.4).** Addressed by D6. Without D6, any app on the phone could open a shell as Termux.
- **Termux variants.** The F-Droid and GitHub builds of Termux are the maintained ones; the Play Store build is older and differs. Test the GitHub build; the README names it.
- **Upstream libraries.** `portable-pty` and `getrandom` on bionic are expected to work but are unproven here; the spike builds them.

## 6. Decisions (proposed, not taken)

- **D1: build the sidecar for the Android targets with the NDK**, not reuse the static musl binaries, unless the spike shows the musl binaries work everywhere. Reason: §2.6.
- **D2: ship the Android sidecars inside the `linux-arm64` and `linux-x64` VSIXes**, about 4 MB more each, rather than a separate Android VSIX, unless §2.5 forces one.
- **D3: arm64 and x86_64 only, Android 7.0 (API 24) and later.** armv7 Android phones are few and old; adding `armv7-linux-androideabi` later is a build-matrix line.
- **D4: on Android, browser mode does not exit after a grace period**; it lives until stopped or until its last session ends, because Android suspends background pages.
- **D5: phase C (a standalone APK) is not built now.** Revisit if people want code-gty without Termux.
- **D6: on Android, browser mode requires a per-run token** in the URL fragment, because every other app on the device can reach 127.0.0.1.
- **D7: the touch and soft-keyboard support is on automatically with a coarse pointer** (`codeGty.touch` = `"auto"`), in every host, code-server on iPads included.

## 7. Work, in order

1. **Spike (a few days, no product code).** On the emulator (API 24, 29, 34, 35) and one real arm64 phone, inside Termux: run the existing static `gty-sidecar` (linux-arm64, linux-x64) and an NDK build, `--selftest` and a long session; check §2.1, §2.5 (install code-gty in code-server on Termux, from Open VSX and from a file), §2.6, §2.7, §2.10, memfd execution (§3.4); record soft-keyboard event sequences (§2.12). Write the results into `docs/spikes.md` and settle D1 and D2.
2. Sidecar for Android: the `cfg` changes, the shell fallback, the `sidecar-build-android` stage (NDK, 16 KB alignment), clippy for both targets; existing tests unchanged on Linux.
3. The extension: binary selection, the `$PREFIX/bin/sh` fallback, the VSIX packaging (D2), unit tests.
4. The emulator test stage and the GitHub Actions `android` job: selftest and conformance inside Termux.
5. The page: soft-keyboard input, the extra-keys row, `visualViewport` resizing, touch gestures; unit and mobile-emulation webview tests.
6. Phase A end to end: code-server in Termux in the emulator, the e2e suite.
7. Phase B: browser mode for Android (browser start, the termux-* clipboard, notifications and links, lifetime, the token), the `gty-android-*` files from `app/pack.sh`, the launcher's Android detection; the emulator tests.
8. Docs: `extension/README.md` (code-server on Termux, the extra keys, the phantom process killer), `app/README.md` (the Android files, Termux:API, the token), the root README's layout and build tables, `docs/release-checklist.md` (the real devices of §4).

## 8. Open questions

1. Does code-server's Termux build report the platform as `linux` to the extension gallery, or something else (§2.5)? This decides D2.
2. Should the extra-keys row also appear in VS Code on a touch-screen laptop (coarse pointer but a hardware keyboard)? Proposed: only while the soft keyboard is open, which `visualViewport` shows.
3. Should phase B also be offered as a Termux package (the TUR repository), so `pkg install code-gty` works? It is less work for users than downloading a file and makes `termux-exec` and the shebang a non-issue, but means maintaining a package recipe outside this repo.
