# gty: the code-gty terminal as a desktop app

`gty` is the terminal from the code-gty VS Code extension, in a window of its own. It runs the extension's own code, so it behaves the same:

- the terminal page (renderer, keyboard, mouse, selection, find, links, images) is the extension's webview, unchanged;
- each tab's logic (the authoritative libghostty-vt engine, flow control, titles, notifications, OSC 52, ConEmu and Kitty notifications) is the extension's session code (`extension/src/core/`), running in the page;
- shells live in the extension's sidecar daemon. `gty` contains it (`gty --server`), and the app and VS Code use the same one, so they share sessions.

## Running it

Each build is one file, named for VS Code's platform it runs on:

| File | For |
|---|---|
| `gty-linux-x64`, `gty-linux-arm64`, `gty-linux-armhf` | glibc Linux (Debian, Ubuntu, Fedora, Arch, openSUSE, Raspberry Pi OS…), glibc 2.34 or later for x64 |
| `gty-alpine-x64`, `gty-alpine-arm64` | Alpine and other musl Linux |
| `gty-win32-x64.exe`, `gty-win32-arm64.exe` | Windows 10 and 11 (WebView2 is part of Windows) |
| `gty-darwin-x64`, `gty-darwin-arm64`, and `.app.zip` of each | macOS 11 or later (WKWebView is part of macOS) |

`SHA256SUMS` lists the files' checksums.

On macOS, the `.app.zip` holds `gty.app`, which opens from Finder; the bare binary runs from a terminal. Release builds come from GitHub Actions, built on macOS and signed (and notarized, when the project's signing secrets are set). Development builds from Docker are cross-built with Apple's SDK and signed ad hoc only: macOS refuses to open them from a download until the quarantine flag is removed (`xattr -dr com.apple.quarantine gty.app`).

Put the file anywhere on `PATH`, under any name (`gty`, say), and run it. The Linux and Alpine files are shell scripts with two programs appended, gzipped: the app, and browser mode (below), a static program for systems without WebKitGTK. The terminal's page (its scripts, libghostty-vt and the fonts) follows them once, for both: the program that runs reads it from the file into memory at start, so the file must stay where it is while gty starts, and the programs in `~/.cache/gty/bin` do not run without it. A file for another machine or C library says which one to use instead (on a 64-bit ARM system, `gty-linux-armhf` needs the 32-bit ARM libraries). The Windows exe unpacks WebView2's loader, with the app's other files, into `%LOCALAPPDATA%\code-gty`.

The script runs the app from memory: with Python 3.8 or later (`python3-minimal` is enough), it decompresses the app into a memfd and runs that, so nothing is written to disk. Without Python, or where the kernel does not allow running memfds (`vm.memfd_noexec=2`), it unpacks the app once per build into `~/.cache/gty/bin` and runs it from there; `GTY_NO_MEMFD=1` always does that. The script's Python is a section at its end, which the shell hands to `python3 -c`.

The app needs WebKitGTK 4.1 and GTK 3, which are system libraries on desktop distributions, and glibc 2.34 or later. Before starting the app, the launcher checks the libraries with `ldd`. If any are missing, it names them and prints the install command for apt, dnf, pacman and zypper (or apk, for the Alpine builds); it does not guess which package manager the system has. Then, by default, it shows the terminal in a web browser instead (browser mode, below). With the viewer set to `webview`, it stops there instead (exit 127). `GTY_SKIP_CHECK=1` skips the check.

```sh
sudo apt install libwebkit2gtk-4.1-0     # Debian, Ubuntu (brings in the rest)
sudo dnf install webkit2gtk4.1           # Fedora
apk add webkit2gtk-4.1                   # Alpine
```

The clipboard is GTK's on Linux, so copy and paste work the same on X11 and on every Wayland compositor; on Wayland, as with any native app, a program in the terminal can set or read the clipboard (OSC 52) only while the window has focus. Windows uses its own clipboard.

One window holds one terminal for now.

## Sessions

Shells live in the session daemon that gty shares with VS Code, so a window can open a shell another window started, as tmux does:

```sh
gty --list                # or `gty ls`: every session, in VS Code, in gty or in no window
gty --attach              # the newest session no window has
gty --attach 939396265    # a session by its id from --list
gty --attach vim          # or by a unique part of its title
```

```text
ID          STATE     PID     SIZE    STARTED     WORKSPACE  TITLE         CWD
939396265   detached  924136  111x57  40 h ago    project    bash          /home/me/src/project
119624792   attached  110452  138x79  10 min ago  notes      vim notes.md  /home/me/notes
```

`detached` sessions are kept by the daemon with no window, such as those of a VS Code window that closed or whose extension host crashed. `--attach` also takes an `attached` session from the window that has it (like `tmux attach -d`): that window says the terminal was opened in another window. **Ghostty: Manage Sessions…** takes one back into VS Code. Closing the gty window then ends the shell, as closing any of its windows does. `--list` exits with 1 when there are no sessions, and does not start the daemon.

## Browser mode

Where the system web view is missing (WebKitGTK on Linux, WebView2 on Windows), gty shows the terminal in a web browser instead, by default. It is the same terminal: the same page, settings, session code and daemon, so sessions are shared with VS Code and the app's window. On Linux it is a separate static program inside each file, so it runs where WebKitGTK and its libraries are missing; on Windows and macOS the app itself does it.

The viewer is chosen by `gty.viewer` in the settings file, `GTY_VIEWER`, or the command line, in reverse order of priority:

| Viewer | |
|---|---|
| `auto` (the default) | the app's window; a browser when the system web view is missing |
| `webview` | the app's window only; where it cannot run, the install message (Linux) |
| `browser` | always a browser (`gty --browser`, or `gty --browser=PATH` for a given one) |

**The browser** is `gty.browser` (or `GTY_BROWSER`, or `--browser=PATH`): a path or a command line, such as `"/usr/bin/chromium"` or `"flatpak run org.chromium.Chromium"`. Without one, it is the user's default browser (`xdg-settings` on Linux, the `https` association on Windows, Launch Services on macOS), or else the first of Chromium, Chrome, Edge, Brave and Firefox on `PATH` (Linux) or Edge (Windows).

- Chromium, Chrome, Edge, Brave, Vivaldi and Opera open it in app mode (`--app`: a window with no tabs or address bar), Firefox in a new window, each in a private profile under `~/.cache/gty/browser-profiles` (`%LOCALAPPDATA%\code-gty\browser-profiles`, `~/Library/Caches/gty/browser-profiles`), so your extensions, history and cookies are not involved.
- Any other browser (Safari, say) gets the address, in your own profile.
- `GTY_BROWSER_NO_LAUNCH=1` starts no browser: gty prints the address (`http://127.0.0.1:<port>/`) for you to open.

**Keys.** Browsers keep some keys for themselves, and a page cannot get them, as in code-server: Ctrl+W (which closes the window, and is "delete the previous word" in shells), Ctrl+T, Ctrl+N, Ctrl+Shift+N, Ctrl+Tab, Ctrl+Shift+Tab and Ctrl+Q in Chromium-family browsers, and more in Firefox. Everything else reaches the terminal. To get them back, use the app's window (install WebKitGTK), or what code-server suggests: install the page as a progressive web app in Chrome, or a third-party add-on in Firefox.

**Closing.** Reloading the page reattaches it to the same shell. Closing the window ends the shell a few seconds later, as closing a terminal window does (there is no "still running" confirmation: a browser cannot ask). `exit` closes the window.

**Security.** gty listens on 127.0.0.1 only, on a new port each time. It serves the terminal only to its own page: it checks the `Origin` and `Host` of every request, so no website open in any browser can reach it, but there is no password. **Anyone else who can log in to the same machine can connect to the port while browser mode runs, and get your shell.** On a machine shared with people you do not trust, install WebKitGTK and set `gty.viewer` to `webview`.

**Clipboard.** Handled by gty, not the browser (OSC 52 works): X11, or Wayland compositors with the data-control protocol (KDE, wlroots), or XWayland. Notifications and links are as in the app. Closing the window ends its shell (with the same "still running" confirmation as a VS Code tab), and so does `exit`.

## Settings

`~/.config/code-gty/settings.json` (`$XDG_CONFIG_HOME`; `%APPDATA%\code-gty` on Windows, `~/Library/Application Support/code-gty` on macOS), with VS Code's setting names:

```json
{
  "terminal.integrated.fontSize": 15,
  "terminal.integrated.cursorStyle": "line",
  "terminal.integrated.scrollback": 10000,
  "codeGty.colors": { "background": "#101010" },
  "codeGty.notifications": "always"
}
```

`gty.viewer` and `gty.browser` choose the viewer (see Browser mode).

`codeGty.fontFamily` picks the font: the bundled `"'IosevkaTerm Nerd Font Mono', monospace"` (the default) or `"'JetBrainsMono Nerd Font Mono', monospace"`, or any font installed on the machine, by name. In browser mode, the font must be installed where the browser runs, and some browsers hide fonts you installed yourself; when no font named can be drawn, gty says so and uses a generic monospace font.

The file is checked about once a second, so a hand edit or a `gty ... --persist` (below) applies to every open gty window and tab without a restart. The two keys read only at start, `gty.viewer` and `gty.browser`, need one. The colour theme follows the system's light or dark mode (VS Code's Dark Modern and Light Modern colours); `codeGty.colors` overrides it.

Settings a terminal can change while it runs, for programs and for the `gty` commands below (the appearance keys): `codeGty.fontFamily`, `codeGty.fontSize`, `codeGty.colors`, `codeGty.highlightCursorLine` and the `terminal.integrated.*` font, cursor, scrollback, contrast, glyph and bell settings. The settings that decide what programs may do:

| Setting | Default | |
|---|---|---|
| `codeGty.settingsProfiles` | `{}` | named settings profiles: objects of the appearance keys, as in this file |
| `codeGty.settingsProfile` | `""` | the profile new terminals start with (none, a name, or a spec, see below) |
| `codeGty.programSettings` | `"save"` | `save`: programs change a tab, and save when signed; `tab`: a tab only, nothing saved; `off`: no changes at all (queries still answer) |
| `codeGty.downloads` | `"ask"` | `ask` or `off`: files a program offers with `OSC 1337 ; File=...;inline=0` |
| `codeGty.openUrl` | `"ask"` | `ask` or `off`: web addresses a program asks to open (`OSC 1337 ; OpenURL=`) |
| `codeGty.highlightCursorLine` | `false` | a band behind the cursor's row |

`codeGty.cli` is a VS Code setting (it puts a `gty` shim on `PATH` in the extension's terminals) and does nothing here.

## Controlling the terminal

Programs in a tab, and the `gty` command, can change how that tab looks, and save changes to `settings.json`. It works the same in the window and in browser mode.

### The `gty` commands

In a gty terminal (and in VS Code's terminals, see the extension's README), `gty` has commands that act on the terminal they run in. They are in the same file as the app, on Linux, Alpine, Windows and macOS:

```sh
gty font                          # this tab's font and size
gty font "Fira Code" --size 14    # this tab only; a bare family gets `monospace` added
gty font --bigger 2               # or --smaller, --size N, --reset
gty set cursorStyle underline     # KEY: a short name or a full key; VALUE: JSON, else a string
gty set colors.background '"#101010"'
gty get                           # every key the tab can change, with its value and layer
gty get font --json
gty unset colors                  # or --all
gty profile                       # the active settings profile, and the names defined
gty profile Presenter             # a name from codeGty.settingsProfiles
gty profile ./work.json#/gty/presenter   # a file, and optionally an object inside it
gty profile --clear
gty set font "JetBrainsMono Nerd Font Mono" --persist   # save it to settings.json
gty token                         # this terminal's GTY_CTL_TOKEN (see Saving)
```

A change without `--persist` is for that tab only: it is kept when the window reloads or the session is attached from another window, and forgotten when the tab closes. The short names are `font`, `size`, `lineHeight`, `letterSpacing`, `fontWeight`, `fontWeightBold`, `cursorStyle`, `cursorBlinking`, `cursorWidth`, `drawBoldTextInBrightColors`, `minimumContrastRatio`, `customGlyphs`, `scrollback`, `colors`, `highlightCursorLine` and `bell`. Nothing else can be changed this way: not the shell, `env`, keys, the clipboard policy or the viewer. `gty get` reads those 16 and a few read-only policy settings (`osc52`, `notifications`, `images`, `progress`, `programSettings`, `settingsProfile`), and no others.

Exit codes: 0 done, 1 refused or failed (the message says why), 2 usage, 3 not in a gty terminal (the terminal did not answer: `gty` asks it, then asks the standard "what are you" question, and a different terminal answers only the second). Inside tmux, `gty` wraps its requests for passthrough (`set -g allow-passthrough on`); it does not work in GNU screen. Over SSH it works through the terminal, and `--persist` then needs the token (below).

**The command names are provisional.** They may move under one word later, and nothing is promised until then.

### Settings profiles

A settings profile is a named set of appearance keys that one tab switches to, without changing `settings.json`:

```json
"codeGty.settingsProfiles": {
  "Presenter": { "codeGty.fontSize": 22, "terminal.integrated.lineHeight": 1.2 },
  "Light":     { "codeGty.colors": { "background": "#fdfdfd", "foreground": "#222" } }
},
"codeGty.settingsProfile": ""
```

A tab uses, from lowest to highest: the settings, its profile, and its own changes (`gty set`, OSC 50, `SetColors`...). Switching profile removes the tab's own changes to the keys the profile sets, and leaves the others. A profile can be:

| Spec | |
|---|---|
| a name, or `NAME:<name>` | an entry of `codeGty.settingsProfiles` |
| `SETTINGS_PATH:<path>` | a JSON file (comments allowed), by absolute path, up to 1 MiB; a whole `settings.json` works, and only its appearance keys apply |
| `SETTINGS_PTR:<path>:<pointer>` | an object inside a JSON file, by [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) (a `:` in it is written `%3A`) |
| `SETTINGS_INLINE:<base64 JSON>` | the object itself (what `gty profile FILE` sends: it reads the file where the shell runs) |

A program switches with `OSC 1337 ; SetProfile=<spec> ST`; the active profile shows in the window title (`vim — Presenter`). `gty profile --persist` saves the spec as `codeGty.settingsProfile` (a file is saved by path, so later edits to it apply). A tab that never switched follows that setting as it changes. The full reset, `ESC c` (RIS), removes a tab's own changes and returns it to the profile it started with; `gty unset --all` removes only the tab's own changes, and `gty profile --clear` goes back to the settings with no profile.

### Sequences

All are `OSC 1337 ; <body> ST`, and work in the window and in browser mode. Those that change a tab are refused when `codeGty.programSettings` is `off`.

- **Replies**: `ReportCellSize`, `Capabilities` (also set as `TERM_FEATURES` in new shells), `ReportVariable=<base64 name>` (`name`, `path`, `columns`, `rows`, `hostname`, `username`, `profileName`, `termid`, `user.<x>`; never the environment or files).
- **The tab's look**: `CursorShape=0/1/2`, `SetColors=` (`fg`, `bg`, `curbg`, `black`...`br_white`, `selbg`, `selfg`, `curfg`, `preset=<name>`; `tab=` is ignored here, there are no tabs), `HighlightCursorLine=yes/no`, `ClearScrollback`, `SetProfile=`. `UnicodeVersion` is accepted and ignored (one width table).
- **Session information**: `CurrentDir=`, `RemoteHost=<user>@<host>` (file links are not opened when the host is another machine), `SetUserVar=<name>=<base64>`, `SetMark` (adds a stop for command navigation).
- **Clipboard, attention, notifications**: `Copy=:<base64>` and `CopyToClipboard` ... `EndCopy` under `codeGty.osc52` (the text between them is also shown), `Notification=` under `codeGty.notifications`, `RequestAttention=yes/once/fireworks/no` (the window asks for attention in the taskbar or dock; in browser mode the page title blinks until focused).
- **Annotations**: `AddAnnotation=` and `AddHiddenAnnotation=` mark text with a dotted underline and a tooltip. They follow their text as it scrolls and is resized, but not a reload, a reattach, or the alternate screen (full-screen programs). At most 256 per tab, text up to 1024 characters.
- **Needing a click**: `File=...;inline=0` (and the multipart form) offers a file: a message names it and its size, and **Save** puts it in your Downloads folder (a `name (1).ext` when the name is taken); in browser mode the browser downloads it instead. Up to 16 MiB. `OpenURL=:<base64>` shows the address in a message, and **Open** opens it (`http` and `https` only). Both are off with `codeGty.downloads` / `codeGty.openUrl` set to `off`.

OSC 50 works as in xterm and Konsole: `OSC 50 ; ? ST` answers `<family>:size=<n>`; `OSC 50 ; <family>:size=<n> ST` sets the tab's font; `#+n`, `#-n`, `#0` and `#<n>` step the size, reset it, or pick the n-th bundled family; Konsole's `CursorShape=`, `BlinkingCursorEnabled=`, `CustomCursorColor=` and `UseCustomCursorColor=` set the cursor.

### Saving

`--persist` rewrites one key of `settings.json` (atomically, in your key order, never overwriting a file that is not a JSON object; it is written with two-space indentation, so hand-made layout is not kept) and every gty window picks it up. A key with a `codeGty.*` name is saved under it (`gty font X --persist` writes `codeGty.fontFamily`); the others are saved as `terminal.integrated.*`. After saving, the tab follows the setting again; if its profile sets the key, the profile still wins for that tab, and `gty` says so.

Nothing a program prints can save: a `cat`ed file or a remote host can change a tab but not `settings.json`. A save is accepted only if it is signed over a one-time challenge from the tab (10 seconds, one use, at most 8 waiting), with either of:

- the **local secret**, `ctl-v1.key` in gty's per-user runtime directory (the daemon's, mode 0700; the file is 0600), when `gty` runs on the same machine as the terminal as the same user. This covers the window, browser mode and SSH to the same machine, and needs no setup;
- the **session token**, `GTY_CTL_TOKEN` in the shell's environment (128 random bits per terminal), for other machines, containers and other users: forward it with `ssh -o SendEnv=GTY_CTL_TOKEN` (and `AcceptEnv GTY_CTL_TOKEN` on the server), or `gty token`, then `--token`. Printing the token puts it in the scrollback.

Neither secret is ever written to the terminal. Without a valid proof the change still applies to the tab, and `gty` exits 1 with "applied to this tab; not saved" and the reason. `codeGty.programSettings` set to `tab` refuses all saves. Anything that can read the token (a program in a shell that has it) can save settings, which is the trust you give by forwarding it.

A request that asks for a settings profile file, from any output, can learn whether a path exists and is JSON, and the names of the file's top-level keys (never its contents). `codeGty.programSettings: "off"` closes that.

## How it fits together

```
window (tao) + system web view (wry: WebKitGTK, WKWebView, WebView2)
  └─ gty://localhost/  embedded page: extension/media + app/assets
       ├─ webview/main.ts            the extension's terminal page
       └─ native/                    the page's host: core/session.ts with
            │                        a window view and a native platform
            ├─ WebSocket (127.0.0.1, random token, origin checked)
            │    └─ bridge.rs ── daemon socket ── PTYs   (same daemon as VS Code)
            └─ window.ipc ── main.rs: title, clipboard, web links, notifications, attention, saved files and settings, close
```

The page is built by `npm run build` in `extension/` (it writes `app/assets/`); `cargo build` embeds it. The Linux builds use `--features page-payload` instead: the page is not built in, and `app/pack.sh` appends it to the launcher once, for both programs (a program built that way runs only from its launcher).

```sh
docker build --target app-out --output type=local,dest=dist/app .   # all builds, and SHA256SUMS
docker build --target app-out-linux-windows --output type=local,dest=dist/app .   # without macOS
docker build --target test-app .                                    # gty-linux-x64 under Xvfb (Debian)
docker build --target test-app-alpine .                             # gty-alpine-x64 under Xvfb (Alpine)
docker build --target test-app-deps .                               # the launcher without WebKitGTK (Debian), and on the wrong system
docker build --target test-app-deps-alpine .                        # the same on Alpine
docker build --target test-browser-mode .                           # browser mode in real Chromium and Firefox
app/pack.sh target/release/gty gty-linux-x64 linux-x64 browser/target/x86_64-unknown-linux-musl/release/gty-browser   # one file from local builds with --features page-payload (in app/)
```

`app/cross.sh` holds each cross build: Debian multiarch WebKitGTK and a cross gcc for linux-arm64 and linux-armhf; an aarch64 Alpine sysroot and clang for alpine-arm64; Zig for Windows, as the sidecar; Zig and Apple's macOS SDK (cargo-zigbuild's image, `ghcr.io/rust-cross/cargo-zigbuild`) for macOS. Using Apple's SDK outside a Mac is against its licence, which is accepted for these development builds; GitHub Actions builds the released macOS app on macOS. The macOS builds are checked with `app/macho-info.py` (frameworks, minimum version, signature); clippy for macOS runs in GitHub Actions. In Docker, the ARM builds are smoke-tested under qemu-user (`--version`, and `--selftest`, a shell in a PTY), and only the x64 builds run the app end to end; the Windows builds are linted and checked to import only Windows' own DLLs. GitHub Actions adds real machines: `gty-linux-arm64` end to end under Xvfb on an arm64 runner, the Windows exes' `--selftest` (a ConPTY shell) on Windows x64 and arm64, and the macOS app's `--selftest` on macOS (see the root README).

## Not yet

- Tabs and splits; a menu; a session list in the window (the command line has `--list` and `--attach`).
- Terminal profiles (`terminal.integrated.profiles.*`): the login shell is used.
- File links (there is no editor to open them in); web links open in the browser.
- Running the macOS app: it builds (Docker and GitHub Actions) and GitHub Actions runs `--selftest`, but the window has not been used. It has no menu bar menus yet (so no Cmd+Q from a menu; closing the window quits).
- Testing the Windows window: GitHub Actions runs `--selftest` (a ConPTY shell) on Windows, but the window, WebView2 and the daemon over TCP have not been used.
- The page runs two libghostty-vt engines (the session's and the renderer's mirror), as the extension does. In one page, one would do; sharing them is an optimisation for later.
