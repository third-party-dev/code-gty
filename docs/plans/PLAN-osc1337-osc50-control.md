# OSC 1337, OSC 50 and `gty` terminal control: Plan

Dec 10, 2026. Status: **proposal, nothing built**. §3 holds the decisions; §11 is the order of work; §13 records the answered questions; §14 is how it is built with no human in the loop, and §15 is its log.

code-gty acts on the OSC 1337 and OSC 50 sequences that [PLAN-termseq-osc1337-osc50.md](PLAN-termseq-osc1337-osc50.md) tests. The `gty` program gets commands that change the settings of the terminal it runs in, for that tab only or saved to `settings.json`. Settings profiles can be switched with `SetProfile`, from any program or from `gty profile`. This works the same in every UI: the VS Code extension (desktop, Remote, code-server) and the native app (window and browser mode).

## 1. Scope

**In**

- Every OSC 1337 command in the termseq plan (§4.1–4.3 there), plus `ClearScrollback`.
- OSC 50 in both forms: xterm's (font) and Konsole's (cursor).
- Settings that one tab changes for itself, with a way back.
- Saving a change to settings (`--persist`), in VS Code's settings and in gty's `settings.json`.
- Settings profiles: named, and from a file.
- `gty font`, `gty set`, `gty get`, `gty unset` and `gty profile`, in the one `gty` file (and its Windows and macOS binaries), usable from VS Code's terminals too.

**Out**

- `StealFocus`: lets any output pull the window forward. Can be added later behind a setting.
- `SetBadgeFormat`, `SetKeyLabel`, buttons, `ReportFocus`, upload, and anything else not in the termseq plan.
- Unicode 8 widths: libghostty-vt has one width table, so `UnicodeVersion` is accepted and ignored (§5.1).
- Changing the shell, environment, keys, clipboard policy or viewer from a sequence (§9).
- Tabs and splits in the native app; menus. The CLI is the native app's only UI for this.

## 2. Facts this plan rests on

From the code (Dec 10, 2026) and the [iTerm2 escape codes](https://iterm2.com/documentation-escape-codes.html) and [feature reporting](https://iterm2.com/feature-reporting/) pages. Items marked **(to confirm)** are not checked.

1. **Every OSC goes through [`HostEngine`](../../extension/src/engine/hostEngine.ts)** before the webview sees it. `process()` stops at each OSC start and classifies the body (clipboard read, iTerm2 image, OSC 66, ConEmu OSC 9, Kitty OSC 99) before libghostty-vt gets it. Replies go to the PTY synchronously, so they come before any later reply (DA1). New handlers slot in the same way.
2. **OSC 1337 `File=`/`MultipartFile=`/`FilePart=`/`FileEnd` are already handled** (inline images, [`imageBridge.ts`](../../extension/src/engine/imageBridge.ts)). Other OSC 1337 commands, and OSC 50, reach the `unknownSequence` effect and the API for other extensions **(to confirm** that libghostty-vt does not parse either).
3. **One session code for every UI.** [`core/session.ts`](../../extension/src/core/session.ts) runs in the extension host (VS Code) and in the page (native app). It reaches its host through [`Platform`](../../extension/src/core/platform.ts). Anything added to `Platform` must be implemented in [`src/session.ts`](../../extension/src/session.ts)/VS Code and [`native/platform.ts`](../../extension/native/platform.ts).
4. **Settings become page config in one function**, [`buildWebviewConfig(read, platform)`](../../extension/src/core/config.ts), from a `SettingsReader`. VS Code reads its configuration; the native app reads `boot.settings`, the parsed `settings.json`.
5. **VS Code re-pushes config on change** (`onDidChangeConfiguration` → `pushConfig()` on every session). **The native app reads `settings.json` once at start** ([`boot.rs`](../../sidecar/src/native/boot.rs)) and has no write path. It is strict JSON, and `serde_json` does not keep key order (no `preserve_order` feature).
6. **Session state survives reloads through the daemon's checkpoint** `meta` (`title`, `cwd`, `name`, `scrollback`, `workspace`), in `checkpointNow()`.
7. **Shell environment**: VS Code sets `TERM_PROGRAM=vscode` and `CODE_GTY=1` ([`env.ts`](../../extension/src/env.ts)); the native app sets `TERM_PROGRAM=code-gty` ([`native/launch.ts`](../../extension/native/launch.ts)).
8. **The `gty` file** is a POSIX shell launcher, then the gzipped app, the gzipped static browser-mode program, and the page. Python, if present, runs programs from a memfd. The launcher checks WebKitGTK with `ldd` before running the app. `main.rs` dispatches `--server`, `--selftest`, `--version` and `--list`/`ls` before loading the page. The Windows exe is a GUI-subsystem program that attaches to the parent console for commands that print (`parent_console()`).
9. **VS Code terminals have the sidecar** (`gty-sidecar`, from the same `gty_sidecar` crate as the app) but no `gty` on `PATH`.
10. iTerm2's `Capabilities` codes: `T`(n) 24-bit, `Cw` clipboard writable, `Lr` DECSLRM, `M` mouse, `Sc`(n) DECSCUSR, `U` Unicode basic, `Aw` ambiguous wide, `Uw`(n) Unicode widths, `Ts`(n) titles, `B` bracketed paste, `F` focus reporting *and* file, `Gs` strikethrough, `Go` overline, `Sy` synchronized output, `H` hyperlinks, `No` notifications, `Sx` sixel, `P` progress. The same string goes in `TERM_FEATURES`.
11. iTerm2's `SetColors` keys: `fg bg bold link match selbg selfg curbg curfg underline badge tab`, `black`…`white`, `br_black`…`br_white`, and `preset`. Values: `RGB`, `RRGGBB`, `cs:…` (srgb/rgb/p3), `i:N`. `CopyToClipboard` takes a clipboard name (`rule`, `find`, `font`, or empty). The page does not say whether the text before `EndCopy` is also displayed.
12. `ReportCellSize` replies `height;width;scale` in points (CSS pixels), with scale 1.0 or 2.0.

## 3. Decisions

- **D1. Settings come in layers, per tab.** What a tab uses is, from lowest to highest: settings (VS Code's, or `settings.json`), then the tab's **settings profile**, then the tab's **overrides** (from `gty set`, OSC 50, `SetColors`…). The two upper layers belong to the session, are saved in its checkpoint `meta`, and so survive reloads and `gty --attach` from another UI. `buildWebviewConfig` reads through the layers; nothing else changes how config is built.
- **D2. Profiles overlay settings; they do not replace the settings file.** This is the answer to "switch `settings.json` files, or several profiles in one?": both, as *sources* of one overlay.
  - In VS Code, settings belong to VS Code: an extension cannot swap `settings.json`, only read other files and layer them. So swapping files would have to be an overlay there anyway, and the native app should not behave differently.
  - A swapped-in file would also bring keys that cannot change while running (`gty.viewer`, shell, `env`), so they would apply on some paths and not others. An overlay limited to the keys in §4.2 avoids that.
  - It matches iTerm2: `SetProfile` changes how one session looks, not the app's configuration.
  - Named profiles live in settings (`codeGty.settingsProfiles`), so they sync with VS Code Settings Sync and are edited where everything else is. Files are reached through namespaced specs (§6), as you suggested, so more sources can be added later.
- **D3. "Settings profile", not "profile".** `terminal.integrated.profiles.*` already means *shell* profiles in VS Code and in [`profiles.ts`](../../extension/src/profiles.ts). The new settings are `codeGty.settingsProfiles` (the named overlays) and `codeGty.settingsProfile` (the spec new tabs start with). The CLI word stays `gty profile`, matching iTerm2's `SetProfile`.
- **D4. Standard sequences stay standard; gty's extras go through one private command.** OSC 50, `SetProfile`, `SetColors` and the rest behave as in xterm, Konsole and iTerm2: per tab, never saved. Saving, `get`/`set` of any allowed key, and replies the CLI can check go through `OSC 1337 ; Gty.Ctl=<base64 JSON> ST` (§7). The payload is versioned JSON, so new verbs need no new syntax. **`Gty.` is reserved as gty's namespace in OSC 1337:** `Gty.Ctl` is the first channel (control: settings, plus `hello` and `challenge`), and later channels get their own `Gty.<Name>` key. `Gty` alone is never a command. iTerm2 and others ignore an unknown OSC 1337 key, so the command is harmless elsewhere. **The `gty` CLI uses `Gty.Ctl=` for everything, including changes that are not saved** (`gty font X` sends `op: font`, not OSC 50). Every `Gty.Ctl=` request gets a reply, so the CLI can report errors and exit codes, and DA1 arriving without one tells it the terminal is not gty (exit 3). Both paths set the same per-tab override; only `Gty.Ctl=` can also save, and only when signed (§9.1).
- **D5. Effects that are terminal state go back into the engine as standard sequences.** `CursorShape` becomes `CSI n SP q`, colours become OSC 4/10/11/12, and `ClearScrollback` becomes `CSI 3 J`. The host engine injects them in place of the original, so both engines, snapshots and reattach agree with no new state. Only fonts, line highlight and profiles are config (D1).
- **D6. Sequences may change a tab freely; saving needs proof, never a click.** A save is accepted only if:
  - it is **signed with the local secret**: the CLI ran on the terminal's machine as the same user, proven by reading an owner-only secret, as daemon clients already are. This covers the console and SSH to the same machine.
  - or it is **signed with the session's token** (`GTY_CTL_TOKEN`), for everything else: other machines, containers, other users.

  Either way the CLI first gets a one-time **challenge** from the tab and signs the request together with it. Neither secret ever appears in the terminal's output, and no signed request can be replayed or altered. Anything else (a file being `cat`ed, remote output, a replayed log) is refused and changes only the tab. Nothing prompts. See §9.1.
- **D7. One CLI implementation, in Rust, in the `gty_sidecar` crate** (`native::ctl`). The app, browser mode and `gty-sidecar` all carry it, so `gty` works the same on Linux, Alpine, Windows and macOS. In VS Code's terminals, a `gty` shim on `PATH` runs `gty-sidecar ctl` (§8.4). It talks only through the terminal (writes to and reads from the tty), never through the daemon socket, so it works over SSH, in `sudo`, in containers and in code-server, wherever the shell is.
- **D8. The CLI resolves files itself.** `gty profile ./work.json` reads the file where the shell runs and sends its contents (`SETTINGS_INLINE:`). That is always the file the user meant, even over SSH. Only `--persist` stores a path (`SETTINGS_PATH:`), which the terminal reads on its own machine, and the CLI warns when the two may differ (`SSH_CONNECTION` set).
- **D9. Saved changes go to gty's own keys where there is one.** `gty font X --persist` writes `codeGty.fontFamily`, not `terminal.integrated.fontFamily`, so VS Code's built-in terminal is not changed. Keys with no `codeGty.*` twin (`lineHeight`, say) write `terminal.integrated.*`, and the CLI says that VS Code's terminal changes too.
- **D10. `CopyToClipboard` text is copied and also shown.** Hiding it would let a missing `EndCopy` swallow all later output. If iTerm2 hides it (to confirm), this is a documented difference.

## 4. Settings layers

### 4.1 Model

```
effective(key) = overrides[key] ?? profile[key] ?? settings(key)
```

- `overrides`: a map from key to value, per session. Set by `gty set`, OSC 50, Konsole OSC 50, `SetColors`, `HighlightCursorLine`. `gty unset KEY` or OSC 50 `#0` removes a key; `gty set --clear` removes all.
- `profile`: the resolved object of the session's profile spec, and the spec itself (for `ReportVariable profileName`, `gty profile`, and re-reading on change).
- **Switching profile removes only the overrides the new profile sets.** A key the profile names explicitly wins over the tab's own change to it. Overrides for keys the profile does not mention are left alone. For `codeGty.colors` this works per colour: a profile that sets `colors.background` removes a `background` override and keeps a `selectionBackground` one. `gty profile --clear` (back to settings) removes no overrides, because it sets no keys.
- **RIS (`ESC c`) is the intended full reset**: it removes every override and sets the tab's profile back to the one it started with (`codeGty.settingsProfile` at the time). The engine's `reset` effect already fires on RIS; step 1 confirms it does not also fire on DECSTR, which leaves overrides and profile alone. **Ghostty: Reset Terminal Settings** (VS Code) and `gty unset --all` + `gty profile --clear` do the same without resetting the screen.
- `codeGty.colors` merges by colour name across layers: `SetColors=fg=…` changes one colour, not the whole map.
- When settings change (VS Code event, or the native app's file watcher, §4.4), a profile from `codeGty.settingsProfiles` or `SETTINGS_PATH` is resolved again; `SETTINGS_INLINE` is a snapshot and is not.

In code, `Platform.webviewConfig()` becomes `Platform.webviewConfig(layers?)`, and session code calls a new `this.config()` that passes the session's layers. `buildWebviewConfig` wraps `read` so that `read(section, key)` looks in `overrides`, then `profile`, then settings.

### 4.2 Keys a tab may change

`core/control.ts` holds the list, with short names for the CLI:

| short name | key |
|---|---|
| `font` | `codeGty.fontFamily` |
| `size` | `codeGty.fontSize` |
| `lineHeight`, `letterSpacing`, `fontWeight`, `fontWeightBold` | `terminal.integrated.*` |
| `cursorStyle`, `cursorBlinking`, `cursorWidth` | `terminal.integrated.*` |
| `drawBoldTextInBrightColors`, `minimumContrastRatio`, `customGlyphs` | `terminal.integrated.*` |
| `scrollback` | `terminal.integrated.scrollback` (engine and mirror resize their scrollback, as `pushConfig()` does today) |
| `colors` | `codeGty.colors` (an object; `colors.background` sets one entry) |
| `highlightCursorLine` | `codeGty.highlightCursorLine` (new, default `false`) |
| `bell` | `terminal.integrated.enableBell` |

Everything else is refused: keys and pass-through keys, `osc52`, `notifications`, `env`, `term`, `sidecarPath`, `gty.viewer`, `gty.browser` (a command line: saving it from a sequence would run a program), and every shell and profile setting. `gty get` can read any key (§7), so nothing is hidden from the CLI, but `set` stays within this list.

`codeGty.settingsProfile` can be *saved* (`gty profile … --persist`) but is not a per-tab key: switching the tab's profile is the per-tab form.

### 4.3 Saving (`--persist`)

| UI | where it goes | how |
|---|---|---|
| VS Code desktop, Remote, code-server | the scope where the effective value comes from now (`inspect()`: workspace if set there, else user); `--persist=user` or `--persist=workspace` chooses | `getConfiguration().update(key, value, target)`; `onDidChangeConfiguration` then updates every tab in every window |
| native window, browser mode | `settings.json` (`boot::settings_file()`) | new ipc `settingsUpdate {key, value}` (§10); Rust rewrites the file; the watcher (§4.4) tells every gty process |

After a save the key is removed from the tab's `overrides`, so the tab follows the setting again and every tab looks the same. If the tab's *profile* sets the key, the profile still wins for that tab, and the reply says so (`"shadowedBy": "profile"`). The CLI prints it.

Writing `settings.json` (Rust, `native::settings`):

- Read it; if it is not a JSON object, refuse rather than overwrite (the reply says why).
- Set or remove the one key; turn on `serde_json`'s `preserve_order` so the user's order is kept.
- Write a temporary file next to it and rename it over the original (atomic). Create the directory and file if missing.
- `settings.json` is strict JSON today, so comments cannot be lost. Accepting comments (JSONC) is a separate change; if made, writes must keep them (to decide then).

### 4.4 Live settings in the native app

The app and browser-mode server check `settings.json`'s modification time every second (std only, no watcher crate). On a change they re-read it and send `FromRust { type: "settings", settings }`. The page replaces `boot.settings` and calls `pushConfig()`. Hand edits apply live too, as in VS Code. Keys read only at start (`gty.viewer`, `gty.browser`) still need a restart.

## 5. The sequences

All are `OSC 1337 ; <body> ST` (or BEL; a reply ends the way the request did). "Translated" means D5: the host engine injects the standard sequence in its place. UI columns: **VS** = VS Code desktop and Remote; **cs** = code-server; **app** = native window; **br** = native browser mode. Where they are the same, one entry covers them.

### 5.1 Replies

| body | reply / effect |
|---|---|
| `ReportCellSize` | `ReportCellSize=<h>;<w>;<scale>`. h and w in CSS pixels from the page's metrics, scale = `devicePixelRatio` (new field in the `resize` message) |
| `Capabilities` | `Capabilities=<codes>` from what the tab has on: always `T3 Lr M Sc U B F Gs Go Sy H`; `Cw` if `osc52` ≠ off; `No` if notifications ≠ off; `Sx` if images on; `P` if progress on. Exact suffix values **(to confirm)**. The same string is set as `TERM_FEATURES` in new shells |
| `ReportVariable=<b64 name>` | `ReportVariable=<b64 value>` for: `name`/`session.name` (tab title), `path`/`session.path` (cwd), `columns`, `rows`, `hostname`, `username` (from `RemoteHost`), `profileName` (the profile spec), `user.<x>` (from `SetUserVar`), `termid`. Others get an empty value. Names with and without `session.` both work **(to confirm** which iTerm2 uses) |
| `UnicodeVersion=…` | accepted, no effect, no reply (one width table; termseq reports UNSUPPORTED, which is right) |
| `ShellIntegrationVersion=…` | accepted, no effect |

### 5.2 How the tab looks (temporary)

| body | effect | notes |
|---|---|---|
| `CursorShape=0/1/2` | translated: `CSI 2/6/4 SP q` (block/bar/underline), or the blinking forms 1/5/3 when `cursorBlinking` is on | reset by DECSTR, RIS, `CSI 0 SP q` |
| `SetColors=fg/bg/curbg=<c>` | translated: OSC 10/11/12 | reset with OSC 110/111/112 |
| `SetColors=black…br_white=<c>` | translated: OSC 4 ; n | reset with OSC 104 |
| `SetColors=selbg/selfg/curfg=<c>` | override `colors.selectionBackground` / `selectionForeground` / `cursorAccent` | `gty unset colors` |
| `SetColors=preset=<name>` | applies only `codeGty.colors` from settings profile `<name>` | unknown name: ignored |
| `SetColors=tab=<c>` / `tab=default` | **VS/cs**: tab icon becomes a coloured dot (a generated SVG as `iconPath`); `default` restores the icon. **app/br**: no tabs, ignored | |
| `SetColors=bold/link/match/underline/badge` | ignored | |
| `HighlightCursorLine=yes/no` | override `highlightCursorLine`; the renderer draws a band behind the cursor row | new renderer feature |
| `ClearScrollback` | translated: `CSI 3 J` | |
| `SetProfile=<spec>` | §6 | |

Colour values: `RGB`, `RRGGBB`, `cs:` (the colour space is dropped: sRGB), and `i:N` (the current palette entry).

### 5.3 Session information

| body | effect |
|---|---|
| `CurrentDir=<path>` | the same as OSC 7: the tab's cwd (new tabs, file links, persisted) |
| `RemoteHost=<user>@<host>` | stored per session. If `host` is not this machine's hostname, file links are not opened locally (they would name another machine's files). Read back with `ReportVariable` |
| `SetUserVar=<name>=<b64>` | stored per session (capped at 64 vars × 4 KiB). Read back with `ReportVariable user.<name>`; also an event for other extensions (`onDidChangeUserVar` in [`api.ts`](../../extension/src/api.ts)), as WezTerm offers |
| `SetMark` | adds the line to command navigation (**Scroll to Previous/Next Command**) beside prompt marks. Needs a look at how prompt marks are kept **(to confirm** they can hold a mark that is not a prompt) |

### 5.4 Clipboard, attention, notifications

| body | VS / cs | app | br |
|---|---|---|---|
| `Copy=:<b64>` | clipboard write under the `osc52` policy (`write` or `readWrite`) | same | same |
| `CopyToClipboard=[name]` … `EndCopy` | text between them is collected (up to 1 MiB, then dropped with a log line), shown as usual (D10), and written on `EndCopy` under the same policy. Names other than empty: ignored | same | same |
| `Notification=title=…;subtitle=…;message=…` | existing `notify()` under `codeGty.notifications`; subtitle joined to the title; `image` ignored | same | same |
| `RequestAttention=yes` | the tab is marked (as program status changes are) until it is focused or `=no`; if the window is not focused, VS Code's window attention via an info message **(to confirm** what VS Code offers to extensions) | `Window::request_user_attention(Critical)` through new ipc `attention` | the page's title blinks until focused |
| `RequestAttention=once` | the same, cleared on focus | `Informational` | same as `yes` |
| `RequestAttention=fireworks` | treated as `once` | `once` | `once` |
| `RequestAttention=no` | clears | `request_user_attention(None)` | clears |

### 5.5 Needs the user's consent (off, or ask)

| body | setting (default) | VS / cs | app | br |
|---|---|---|---|---|
| `File=inline=0;…` and the multipart form with `inline=0` | `codeGty.downloads`: `ask` / `off` | a message names the file and size; **Save…** opens the save dialog (on the extension host's machine: the remote one in Remote and code-server) | the same message in the page; saves to Downloads (unique name) through new ipc `saveFile` | the browser downloads it (a `Blob` and `a[download]`), after the same message |
| `OpenURL=:<b64>` | `codeGty.openUrl`: `ask` / `off` | `openLink('url')` after a message showing the URL; `http(s)` only | same | same |

Both reuse the image path's size cap (16 MB decoded).

### 5.6 Annotations (last phase)

`AddAnnotation` and `AddHiddenAnnotation` in all three argument forms. The text range gets a dotted underline and a hover tooltip in the renderer. `AddAnnotation` also shows the message once (info message). Annotations have to move with their text as it scrolls, which needs a tracked position from libghostty-vt **(to confirm)**. Without one this phase is dropped and both commands are accepted and ignored.

### 5.7 OSC 50

`OSC 50 ; <body> ST`. One parser, `engine/osc50.ts`:

| body | form | effect |
|---|---|---|
| `?` | xterm query | `OSC 50 ; <font> ST`, where `<font>` is `<fontFamily>:size=<fontSize>` (the effective values). Setting that string back restores exactly that font (round trip, tested) |
| `<family>[:size=<n>]`, optional `xft:` prefix | xterm set | overrides `font` (and `size`). `<family>` is a CSS family list, as `codeGty.fontFamily` takes |
| `#+[n]` / `#-[n]` | xterm menu step | `size` ± n (default 1), between 6 and 72 |
| `#0` or `#` | xterm default | removes the `font` and `size` overrides |
| `#<n>`, n ≥ 1 | xterm menu entry | the n-th bundled family (`BUNDLED_FAMILIES`); past the end, ignored |
| `CursorShape=0/1/2` | Konsole | as §5.2 |
| `BlinkingCursorEnabled=0/1` | Konsole | translated: the blinking or steady form of the current shape |
| `CustomCursorColor=#rrggbb`, `UseCustomCursorColor=0/1` | Konsole | translated: OSC 12 / OSC 112 |
| `AnimatingCursorEnabled=…` | Konsole | ignored |

Konsole's form is `Key=value[;Key=value…]` with a key from that list; anything else is a font name.

A missing font is handled as it is today (the page warns once and uses monospace).

## 6. Settings profiles

### 6.1 Defining them

```jsonc
// VS Code settings.json, or ~/.config/code-gty/settings.json
"codeGty.settingsProfiles": {
  "Presenter": { "codeGty.fontSize": 22, "terminal.integrated.lineHeight": 1.2 },
  "Light":     { "codeGty.colors": { "background": "#fdfdfd", "foreground": "#222" } }
},
"codeGty.settingsProfile": ""        // the spec new tabs start with; "" = none
```

A profile holds settings keys as in `settings.json`. Keys not in §4.2 are ignored, and the reply to the CLI names them. A whole `settings.json` therefore works as a profile file: only its appearance keys apply.

### 6.2 Spec syntax

`SetProfile=<spec>`, `gty profile <spec>`, and `codeGty.settingsProfile` all take one spec:

| spec | source |
|---|---|
| *(empty)* | none: back to settings (`gty profile --clear`) |
| `<name>` | `codeGty.settingsProfiles[<name>]`, so plain iTerm2-style names just work |
| `NAME:<name>` | the same, for a name that starts with an `UPPER_CASE:` prefix |
| `SETTINGS_PATH:<path>` | a JSON file: its top-level object |
| `SETTINGS_PTR:<path>:<pointer>` | the object at an [RFC 6901 JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) inside a JSON file, e.g. `SETTINGS_PTR:/home/me/team.json:/gty/presenter`. Split at the **last** `:`, so Windows paths work; a `:` inside the pointer is written `%3A` |
| `SETTINGS_INLINE:<base64 JSON>` | the object itself (what the CLI sends, D8) |
| any other `UPPER_CASE:` prefix | not supported: rejected, with the prefix named in the reply and log |

A prefix is `^[A-Z][A-Z0-9_]*:`. Anything else is a name.

**Why a JSON Pointer and not jq** (your `SETTINGS_JQ:` idea): jq is a language. It would need an implementation in TypeScript (the terminal) and in Rust (the CLI), and it lets a sequence run arbitrary filters. A pointer does what is needed here, picking one object, in about twenty lines on each side. `SETTINGS_JQ:` stays free for later if filters are ever wanted. The path comes before the pointer, as in your example, and the split at the last `:` keeps Windows drive letters working.

**Paths** must be absolute (relative paths and `~` are rejected; the CLI makes them absolute). They are read on the terminal's machine: the extension host in VS Code, Remote and code-server (also where the shell runs), the local machine in the native app. Only regular files of up to 1 MiB are read. Files are JSONC (comments and trailing commas allowed), parsed in TypeScript by one function shared by every UI. The native page asks Rust for the text through new ipc `readText {path}`.

### 6.3 Switching, saving and how each UI shows it

- `SetProfile` or `gty profile <spec>` changes **this tab** (D1) and removes the overrides for the keys the profile sets (§4.1). It is kept in the checkpoint, so a reload or `gty --attach` keeps it.
- `gty profile <spec> --persist` saves the spec as `codeGty.settingsProfile` (§4.3). With a file, the CLI sends `SETTINGS_PATH`/`SETTINGS_PTR` with an absolute path (not inline), so later edits to the file apply.
- A tab with no profile of its own follows `codeGty.settingsProfile` as it changes. A tab that switched keeps its own.
- An unknown name or unreadable file changes nothing; the CLI gets an error and other programs get no reply (iTerm2 gives none).

| | VS Code (desktop, Remote, code-server) | native window, browser mode |
|---|---|---|
| define | Settings (JSON); Settings Sync carries them | `settings.json` |
| switch | `SetProfile`, `gty profile`, and a new command **Ghostty: Switch Settings Profile…** (quick pick of names, plus "None" and "From File…") | `SetProfile`, `gty profile` |
| see the active one | tab tooltip: "Settings profile: Presenter" | window title suffix, only while a profile is active: `vim — Presenter` |
| back to settings | **Ghostty: Reset Terminal Settings** (clears profile and overrides for the tab), `gty profile --clear` (profile only), RIS (both) | `gty profile --clear`, RIS |

## 7. The control channel: `Gty.Ctl=`

```
request: OSC 1337 ; Gty.Ctl=<base64 of JSON> ST
reply:   OSC 1337 ; Gty.Ctl=<base64 of JSON> ST        (same terminator)
```

The key is `Gty.Ctl`: the `Gty.` namespace (D4) and the channel name. iTerm2 reads an OSC 1337 key up to `=` and ignores keys it does not know, dots included. WezTerm and Konsole should do the same **(to confirm**, one `printf` each in step 6).

Request: `{"v":1,"id":"<random>","op":…, …}`. The reply carries the same `id`, and `"ok":true` with results, or `"ok":false,"error":"<code>","message":"…"`.

| op | fields | does |
|---|---|---|
| `challenge` | | `{challenge, ttlMs}`: 16 random bytes (base64) for one signed request in this tab; see §9.1 |
| `hello` | | `{version, ui: "vscode"\|"code-server"\|"app"\|"browser", os, persist: ["user","workspace"]\|["file"], keys: [...§4.2]}` |
| `get` | `key?` | the effective value and its layer (`override`/`profile`/`settings`/`default`); without `key`, every key in §4.2 |
| `set` | `key, value, persist?, proof?` | §4.1 / §4.3 |
| `unset` | `key, persist?, proof?` | removes the override (and, with `persist`, the setting) |
| `font` | `family?, size?, step?, persist?, proof?` | the same as `set` on `font`/`size`, with step |
| `profile` | `spec?, persist?, proof?` | no `spec`: the active one and the names in `codeGty.settingsProfiles`; `""`: clear |

Error codes: `unknownKey`, `notAllowed` (not in §4.2), `badValue`, `denied` (the setting is off), `notTrusted` (a save with no proof, an unknown, used or expired challenge, or a wrong MAC; the change was applied to the tab only; `reason` says which), `noPersist` (this UI cannot save to that scope), `badSettingsFile`, `profileNotFound`, `unsupportedSpec`.

The reply is written straight from the host engine, synchronously, as DA1 is. Ops that wait (a save, a file read) reply when done. The CLI waits for up to 10 s for those and up to 2 s for the rest.

## 8. The CLI

### 8.1 Commands

```
gty font                              # this tab's font and size
gty font FAMILY [--size N]            # this tab only
gty font --size N | --bigger [N] | --smaller [N] | --reset
gty set KEY VALUE                     # KEY: a short name (§4.2) or a full key; VALUE: JSON, else a string
gty get [KEY] [--json]
gty unset KEY | --all
gty profile                           # the active spec, and the names defined
gty profile NAME | FILE[#POINTER] | --clear
… any of the above with --persist[=user|workspace]
```

- `gty profile FILE#/pointer`: the CLI splits the pointer at the last `#` followed by `/`, and reads the file itself (D8). A name and a file are told apart by whether the argument exists as a file (or contains a path separator). `--name X` forces a name.
- Exit codes: 0 ok; 1 refused or failed (the message from the reply); 2 usage; 3 **not in a gty terminal** (no reply before DA1, §8.2).
- `gty set font "'JetBrainsMono Nerd Font Mono', monospace" --persist` and `gty font "JetBrainsMono Nerd Font Mono" --persist` do the same. `font` quotes a bare family and adds `monospace`.
- **The command names are provisional**, top level for now. They may later move under one word (`gty ctl …`) once the CLI is stable. Until then the docs say so, and no compatibility is promised.
- These words join the commands `main.rs` dispatches before loading the page (`ls`/`--list` already does). `font`, `set`, `get`, `unset` and `profile` are not valid today, so nothing breaks.

### 8.2 Talking to the terminal

- Opens the controlling terminal (`/dev/tty`; Windows: `CONIN$`/`CONOUT$` after attaching to the parent console), so stdout can be piped. With no terminal: exit 3.
- Puts it in raw mode (termios; Windows: `ENABLE_VIRTUAL_TERMINAL_INPUT`), restored in every exit path, including Ctrl+C.
- Sends the request, then DA1 (`CSI c`). It reads until DA1's reply: a `Gty.Ctl=` reply before it means gty answered. DA1 with no `Gty.Ctl=` means another terminal: exit 3 with "not a code-gty terminal". This is the same sentinel termseq uses.
- **tmux**: with `$TMUX` set, wraps requests in `DCS tmux; … ST` (needs `set -g allow-passthrough on`, which the error message says). **screen**: not supported (message).
- **Signing** (§9.1): for a `persist` request the CLI first sends `challenge` (with DA1, as above), then signs the request with the local secret if it can read it, else with `$GTY_CTL_TOKEN` (or `--token`). The secret and the token are never written to the terminal. Requests that do not save need no challenge.
- **Carrying the token to another machine**: `ssh -o SendEnv=GTY_CTL_TOKEN` (with `AcceptEnv GTY_CTL_TOKEN` on the server), or `gty token`, which prints this session's token for you to set there. Printing it puts it in the scrollback and any log of it; the docs prefer `SendEnv`.
- A refused save (`notTrusted`) exits 1 with: "applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN". 
- Over SSH (`SSH_CONNECTION` set): works, through the same tty. `--persist` with a file says the path is read on the terminal's machine.
- No reply after DA1 while the tab has no window (the session is detached in the daemon): exit 3 with "no window shows this terminal". The daemon's engine does not act on these sequences.

### 8.3 In the `gty` file (Linux, Alpine)

The launcher recognises the CLI words before the viewer and library checks. It runs the **static browser-mode program**, not the app: that one runs where WebKitGTK is missing (headless servers over SSH), and it is smaller to decompress. The program dispatches the CLI before it reads the page, so `GTY_PAGE` is not needed. Cost per call: one decompress through the memfd, or the cached `~/.cache/gty/bin` copy **(to measure**; if it is over ~150 ms, the launcher always uses the cached copy for CLI words).

Windows: the exe handles the words in `main()` after `parent_console()`. macOS: the binary does; `gty.app` is not involved.

### 8.4 In VS Code's terminals

- `gty-sidecar ctl <words…>` runs the same `native::ctl`.
- The extension writes a shim next to the sidecar, `cli/gty` (`#!/bin/sh` + `exec "<sidecar>" ctl "$@"`) and `cli/gty.cmd` on Windows. It **appends** that directory to `PATH` in its terminals, so an installed native `gty` still wins. Setting `codeGty.cli` (default `true`).
- The shim answers only the CLI words. Anything else says "the gty app is not installed; this is the terminal control command".
- Remote and code-server: the sidecar runs on the remote, beside the shell, so the shim is there too.

## 9. Security

What can send a sequence: any output, including a file being `cat`ed, a remote host, or a log replayed with `cat`. What can run the CLI: only programs the user started, which can already edit `settings.json` directly.

| capability | allowed from any output? | guard |
|---|---|---|
| reply queries (§5.1) | yes | only the values in §5.1; `ReportVariable` gives no environment or files |
| change this tab's look (§5.2, OSC 50, profiles) | yes | only §4.2 keys; per tab; undone with **Reset Terminal Settings**, `gty profile --clear`, or closing the tab. `codeGty.programSettings: "off"` refuses all of it |
| read a profile file (`SETTINGS_PATH/PTR`) | yes | absolute path, regular file, ≤ 1 MiB; contents never sent back, only §4.2 keys applied |
| save a setting | **no: only when signed with the local secret or the session token, over a fresh challenge** (§9.1) | no prompt, ever. Without either, the change applies to the tab only and the reply is `notTrusted`. `codeGty.programSettings: "tab"` refuses all saves |
| clipboard | as `osc52` today | |
| download, open URL | ask (or off) | §5.5 |

`codeGty.programSettings`: `"save"` (default: changes per tab; saves signed with the local secret or the token), `"tab"` (per tab only), `"off"`.

### 9.1 Signed saves: challenge, local secret, token

**Why the PTY cannot decide.** The terminal cannot tell which process wrote the bytes it receives. Content `cat`ed from a file is written by `cat`, and output from a remote host by the local `ssh` client, both local processes of the same user. So the CLI has to *prove* it may save, with a key only it can have, without that key ever appearing in the output.

**The handshake** (only for saves):

1. The CLI sends `{"op":"challenge"}`. The tab replies with 16 random bytes, written to the PTY's input like any reply. The challenge belongs to that tab, lasts 10 s, and is used up by the first request that names it, valid or not. A tab keeps at most 8 outstanding.
2. The CLI builds the request and signs it: `proof: {kind: "local" | "token", challenge, mac}`, where `mac` = HMAC-SHA256(key, `"gty-ctl-v1\n" + kind + "\n" + challenge + "\n" + the request's canonical JSON without proof`). The key is the local secret or the token. `gty-ctl-v1` names the channel and its version, so a request signed for `Gty.Ctl` is never accepted by a later `Gty.*` channel that uses the same keys.
3. The tab checks that the challenge is one it issued and has not expired or been used, then checks the MAC (compared in equal time).

What that gives:

- **No replay.** Each challenge works once, in one tab, for 10 s. A captured request (a raw log, `script`, a recording) is dead as soon as it has been used.
- **No alteration.** The MAC covers the whole request.
- **No secret in the output.** Neither key is ever written to the terminal, so it is not in scrollback or logs.
- **No clocks.** The tab's own timer decides expiry, so clock differences between machines (common with the token, used from other machines) do not matter.
- **Content cannot sign, even with a leaked key.** The challenge comes back on the PTY's *input*, which only the program reading the terminal sees. A file being `cat`ed cannot read it. Only an active program in the foreground can complete the handshake, and it also needs a key.

**The local secret** uses the daemon's existing trust model (its clients authenticate with the token in `<dir>/daemon-v<N>.json`, in a directory only the user can open):

- `ctl-v1.key`, 32 random bytes, in `client::default_dir()` (`$XDG_RUNTIME_DIR/code-gty`, else `/tmp/code-gty-<uid>`, mode 0700; `%LOCALAPPDATA%\code-gty` on Windows). The file is mode 0600, created with `O_EXCL` by whichever starts first: the daemon, the native app, or the extension host when it runs the sidecar without the daemon (`persistentSessions` off). The CLI never creates it.
- The CLI looks for it in `$XDG_RUNTIME_DIR/code-gty` *and* `/tmp/code-gty-<uid>`, so an SSH login without `XDG_RUNTIME_DIR` still finds it. It uses it only if the file belongs to its effective uid, so `sudo` does not sign as root with your secret (root could anyway; this only keeps the default honest).
- It is checked on the machine of the session's host. That is the extension host (Node `crypto`) in VS Code, Remote and code-server, and Rust in the native app and browser mode, through new ipc `verifyLocalMac {message, mac}`. The page keeps the challenges and never holds the secret.
- That machine is the terminal *host's*, which in VS Code Remote and code-server is the remote, beside the shells. A home directory shared over NFS does not carry the secret, because it lives in the runtime directory or `/tmp`, which are per machine.

**The token** is 128 random bits per session, made when the session is created, set as `GTY_CTL_TOKEN` in the shell, and kept in the checkpoint `meta` (owner-only, as the daemon's directory is) so a reloaded window still accepts it. The session checks token MACs itself (Node `crypto` in the extension host; in the page, Web Crypto, or a small HMAC-SHA256 in TypeScript if `crypto.subtle` is missing on the `gty://` scheme, **to confirm**). Limits, stated in the docs:

- It is in the environment of everything the shell runs, and of any machine you forward it to. A program there that reads it and runs in the foreground can save settings to this tab. That is the trust you give by forwarding it.
- `tmux` keeps the environment of the session it started in: after re-attaching from another tab, the token is stale. Local signing does not use the environment, so this only matters for remote use.

| where the CLI runs | local secret | token in env | saved? |
|---|---|---|---|
| a local shell in any UI | ✓ | ✓ | yes (local) |
| SSH to the same machine, same user | ✓ | ✗ (not forwarded) | yes (local) |
| VS Code Remote / code-server terminal | ✓ (the remote is the host's machine) | ✓ | yes (local) |
| SSH to another machine | ✗ | only if forwarded or `--token` | only with the token |
| container, other user, `sudo` | ✗ | usually ✗ | only with the token |
| output: `cat`, remote content, a replayed log | ✗ | ✗ | no: tab only |

## 10. Code changes

**Shared (`extension/src/core`, `engine`)**

1. `core/control.ts`: the key list and short names (§4.2), value checks (reusing `buildWebviewConfig`'s clamps), layer merge, profile spec parser (§6.2), JSON Pointer, JSONC parser, `Gty.Ctl=` request and reply types, canonical JSON for signing, the per-tab challenge store, HMAC-SHA256 for token MACs.
2. `engine/iterm.ts`: classifies `1337;…` bodies other than images into commands, alongside `imageBridge.ts`. `engine/osc50.ts`: §5.7. Both use the `'incomplete'` / hold-back rule of `classifyConEmu`.
3. `HostEngine`: in the `atOsc` branch, call both classifiers. Replies go through `writePty`. Translations are injected with `forward(…, false)` and fed to `term`, and the original is consumed (not reported as unknown). Everything else becomes a new `EngineHost.control?(cmd)`, sync or `Promise`. `CopyToClipboard` collecting lives here, like `collecting` for images.
4. `core/session.ts`: `overrides`, `profile`, `userVars`, `remoteHost`, `token` per session; `this.config()` (D1) in place of `platform.webviewConfig()`; `control()` implementing §5 and §7; checkpoint `meta` grows those fields and restores them on claim; the window/tab title shows the profile; attention state.
5. `core/platform.ts`: `Platform` gains `webviewConfig(layers?)`, `updateSetting(key, value, scope)`, `inspectSetting(key)`, `readText(path)`, `saveFile(name, bytes)`, `requestAttention(kind)`, `setTabColor(color?)`, `verifyLocalMac(message, mac)`.
6. `shared/messages.ts`: `WebviewConfig.highlightCursorLine`; `resize` gains `dpr`; `HostToWebview` gains `download` (browser mode) and `annotations`.

**VS Code**

7. [`src/session.ts`](../../extension/src/session.ts) / platform: `getConfiguration().update` / `inspect`, `workspace.fs` reads, `showSaveDialog`, tab icon colour.
8. `package.json`: settings `codeGty.settingsProfiles`, `codeGty.settingsProfile`, `codeGty.highlightCursorLine`, `codeGty.programSettings`, `codeGty.downloads`, `codeGty.openUrl`, `codeGty.cli`; commands **Switch Settings Profile…** and **Reset Terminal Settings**.
9. `env.ts`: `GTY_CTL_TOKEN`, `TERM_FEATURES`, and the CLI directory appended to `PATH`. [`sidecarBinary.ts`](../../extension/src/sidecarBinary.ts): writes the shims.
10. `api.ts`: `onDidChangeUserVar`, `onDidChangeSettingsProfile`.

**Native (page and Rust)**

11. `native/platform.ts`, `native/ipc.ts`: `settingsUpdate`, `readText`, `saveFile`, `attention`, `verifyLocalMac` (requests with ids, like `clipboardRead`); `FromRust` `settings`.
12. `native/launch.ts`: `GTY_CTL_TOKEN`, `TERM_FEATURES`.
13. `sidecar/src/native/settings.rs` (new): atomic update with `preserve_order`, mtime poll, the `ctl-v1.key` secret (create, read, check a MAC), both used by `app/src/main.rs` and the browser-mode server ([`http.rs`](../../sidecar/src/native/http.rs) ipc socket). `main.rs`: the new ipc messages, `request_user_attention`, Downloads.
14. `sidecar/src/native/ctl.rs` (new): the CLI (§8): argument parsing, tty raw mode (unix `libc` termios; Windows `windows-sys` console modes), DA1 sentinel, tmux wrapping, JSONC + pointer for files, base64, the challenge handshake and signing (§9.1). New dependencies `hmac` and `sha2` (RustCrypto, MIT/Apache-2.0; checked by `deny.toml`). Dispatched from `app/src/main.rs`, `app/browser/src/main.rs` and `sidecar/src/main.rs` (`ctl`).
15. `app/gty.sh`: CLI words → static program, no `ldd` check, no viewer choice.

**Docs**

16. [`app/README.md`](../../app/README.md) (Settings, a new "Controlling the terminal" section), [`extension/README.md`](../../extension/README.md) (settings profiles, sequences, `gty` in VS Code terminals, security), [`docs/protocol.md`](../protocol.md) (`Gty.Ctl=`, ipc messages), and the termseq plan's §2 (gty as a terminal that implements them).

## 11. Order of work

| step | work | done when |
|---|---|---|
| 1 | Check fact 2 (libghostty-vt leaves OSC 50 and non-image OSC 1337 to `unknownSequence`); `control.ts`; layers in `buildWebviewConfig` and `this.config()`; checkpoint fields | unit tests: layer order, colour merge, profile switch keeps overrides for keys it does not set, RIS clears overrides and profile and DECSTR does not, spec parser (every row of §6.2, Windows paths, `%3A`), pointer, JSONC |
| 2 | `iterm.ts`, `osc50.ts`, `HostEngine` hook; §5.1 replies; `TERM_FEATURES`; `dpr` | `termseq.py -m exec -u osc1337 osc50` in a gty tab: `osc1337_cellsize`, `_capabilities`, `_variable`, `osc50_font_query` PASS; `_unicode_version` UNSUPPORTED |
| 3 | §5.2 and §5.7: translations, font overrides, `highlightCursorLine` in the renderer | the termseq observed tests for them look right in VS Code and the app; OSC 50 query → set round trip is exact (unit test); a reload keeps the overrides |
| 4 | §5.3, §5.4: cwd, remote host, user vars, marks, clipboard, notifications, attention (VS Code, app, browser mode) | termseq `osc1337_*` observed tests in all three |
| 5 | Settings profiles: settings, `SetProfile`, re-resolve on change, VS Code commands, title and tooltip | termseq `osc1337_setprofile --profile Presenter` applies it; `SETTINGS_PTR` into a JSONC file works in VS Code and the app |
| 6 | `Gty.Ctl=` command (no `persist` yet) and the CLI: `ctl.rs`, dispatch in three binaries, `gty.sh`, VS Code shim | `gty font X`, `gty get`, `gty profile NAME` in: VS Code, code-server, the app, browser mode, Windows (ConPTY), macOS, over SSH from a gty tab, inside tmux; exit 3 in xterm |
| 7 | Saving: challenge, local secret, token, VS Code `update`, `settings.rs`, mtime watcher | `gty font X --persist` changes every open tab and survives restart in VS Code and the app; it saves from `ssh localhost` with no token; from another machine only with `--token`; a token-signed save works from a machine whose clock is minutes off; a `printf` of the sequence, and a captured signed request replayed in the same tab or another, are refused (`notTrusted`) and change the tab only; neither key appears in a `--raw-log` of the run; `programSettings: "tab"` refuses |
| 8 | §5.5 downloads and OpenURL | termseq `persistent` tests in the three UIs; `off` refuses |
| 9 | §5.6 annotations, if step 1's check found tracked positions | termseq annotation tests |
| 10 | Docs (§10.16); termseq results appended for gty | |

Steps 2–5 need no CLI and are useful alone; 6 and 7 are the font/persist goal. If you want the font goal sooner, the order can be 1, 3 (fonts only), 6, 7, then the rest.

**Tests**

- Unit (`extension/test/unit`): classifiers (split across chunks, BEL and ST, held-back limits), each translation, replies byte for byte, layers, spec parsing, `Gty.Ctl=` ops and errors, signing checks (unknown, expired and reused challenges, a challenge from another tab, wrong MAC, altered request, more than 8 outstanding) with a fake `Platform`.
- Conformance (real sidecar): a shell runs `printf` of each sequence; checks replies and the snapshot after translations.
- Rust: `settings.rs` (order kept, refuses non-objects, atomic), `ctl.rs` argument parsing and reply parsing; a `pty`-based test of the CLI against a fake terminal that answers `Gty.Ctl=` and DA1, and one that answers only DA1 (exit 3).
- Webview (Chromium/Firefox/WebKit): cursor-line band, tab-colour dot, browser-mode download.
- termseq in each UI (steps 2–8), recorded as the termseq plan's step 8 asks.

## 12. Risks

- **Windows ConPTY** may swallow or reorder OSC sequences it does not know, in both directions **(to confirm** on Windows 10 and 11). If it does, the CLI on Windows only works under passthrough-capable ConPTY builds, and the README says so.
- **`ReportVariable` names**: iTerm2's variable scopes may want `session.name` or `name` **(to confirm)**; both are accepted.
- **`Capabilities` values** for `T`, `Sc`, `Ts` and `Uw` **(to confirm)** from iTerm2's own reply; a wrong value only misleads programs that read it.
- **`SetMark` and annotations** depend on libghostty-vt exposing tracked rows (steps 1 and 9).
- **VS Code attention**: extensions have no "flash the taskbar" API; the tab marker may be the only signal.
- **Remote/code-server saves**: `ConfigurationTarget.Global` from a remote extension host writes the *local* user settings; workspace settings live on the remote. That matches VS Code's own behaviour but may surprise; the CLI reply names the scope it wrote.
- **CLI start-up cost** on Linux (§8.3).
- **Two writers of `settings.json`** (two gty windows saving at once): last write wins per key; the atomic rename prevents a torn file. Acceptable.
- **iTerm2's `SetProfile` example omits the `;`** after 1337 (as the termseq plan notes). Both forms are accepted.

## 13. Questions answered

Nothing open.

**Answered (Dec 10, 2026)**

1. **Saves without a token**: no prompts. A save must be signed, over a one-time challenge from the tab, with the local secret (CLI on the terminal's machine as the same user, including `ssh localhost`) or the session token; anything else changes the tab only (D6, §9.1).

2. **CLI words**: top level for now, provisional; may move under one word later (§8.1).
3. **Spec prefixes**: `SETTINGS_PATH`, `SETTINGS_PTR` (JSON Pointer) and `SETTINGS_INLINE`, with `NAME:` to escape: kept (§6.2).
4. **Profiles and overrides**: a profile switch replaces only the overrides for keys the profile sets; others stay. RIS resets overrides and profile (§4.1).

## 14. Autonomous execution

The plan is built with no human in the loop, in auto mode. One **orchestrator** session runs §11 step by step. For each step it launches a **step agent**, with the model and effort that step needs, then runs the step's **gate**. It moves on only when the gate passes. Retries and model escalation follow fixed rules. Every decision is recorded for later review (§14.7).

**Out of scope:** code review and security review. You do both yourself, after the build. **Nothing is committed:** all work stays as uncommitted changes in the working tree of the current branch, until you say otherwise.

Start it by giving a new session in the repository this prompt:

```text
Build docs/plans/PLAN-osc1337-osc50-control.md with no human in the loop.

Read the whole plan first. Then follow §14 ("Autonomous execution") exactly.
You are the orchestrator described there: do not write code yourself. Run
each step in §14.3 through a sub-agent with the model and effort listed for
it, run that step's gates yourself, and retry or escalate as §14.6 says.

Record progress in §15 of the plan, every decision in
docs/plans/osc-control-decisions.md, and each step's records in
docs/plans/osc-control-run/. Do not commit, and do not run any git command
that changes state.

If §15 already shows progress, continue from the first step that is not
PASS or SKIPPED.
```

The same prompt resumes an interrupted run.

### 14.1 Roles

| role | runs as | does | never does |
|---|---|---|---|
| orchestrator | the main session (Opus, medium effort) | pre-flight; launches agents with the Agent tool (`subagent_type: general-purpose`, `model`, `effort` from §14.3); runs gate commands itself; escalates; keeps §15 and the decision log | writes product code or tests; edits §1–§13; any git command that changes state |
| step agent | a sub-agent per attempt | implements one step and its tests, runs the step's local checks, records its decisions, ends with the report in §14.8 | starts other agents; works outside its step; edits the plan or the logs; any git command that changes state |

**Git commands that change state** are forbidden to everyone: `commit`, `stash`, `checkout`, `switch`, `reset`, `restore`, `clean`, `rebase`, `merge`, `branch`, `tag`, `push`, `apply`, `add`. Reading is fine: `status`, `diff`, `log`, `show`. **Nothing is ever discarded.** A failed attempt's changes stay, and the next attempt works on top of them.

### 14.2 Pre-flight (once)

1. Record in §15 the current branch, `HEAD`, and `git status --porcelain`. The tree already holds work that is not this plan's: `termseq.py` (modified), `docs/plans/` (untracked), `gty-linux-x64` (a build). No agent may change those, except the orchestrator's own files in `docs/plans/` (this plan's §15, the decision log, the run directory and the manual checklist).
2. Check the termseq ids (§14.5).
3. Baseline gate, before any change: G-ts, G-rs and G-docker-unit (§14.4). Record the result in §15. If the baseline fails, stop with `BLOCKED (baseline)`: nothing can be judged against a failing base.
4. Create `docs/plans/osc-control-run/` for per-step records (§14.7).

### 14.3 Steps, models and gates

Steps are §11's, with step 6 split in two because its parts have different risks. Nothing runs above **opus / high**.

| step | work (§11) | model / effort | gate (§14.4) |
|---|---|---|---|
| 1 | layers, `control.ts`, checkpoint fields; fact 2 check | opus / high | G-ts, G-docker-unit |
| 2 | `iterm.ts`, `osc50.ts`, `HostEngine` hook, §5.1 replies; **plus the termseq harness (§14.5)** | opus / high | G-ts, G-docker-unit, G-docker-conf, G-termseq(2) |
| 3 | §5.2, §5.7: translations, fonts, cursor-line band | sonnet / medium | G-ts, G-docker-unit, G-docker-webview, G-termseq(3) |
| 4 | §5.3, §5.4 | sonnet / medium | G-ts, G-docker-unit, G-docker-conf, G-termseq(4) |
| 5 | settings profiles | sonnet / medium | G-ts, G-docker-unit, G-termseq(5) |
| 6a | `Gty.Ctl` channel in the session (no CLI) | sonnet / high | G-ts, G-docker-unit, G-docker-conf |
| 6b | the CLI: `ctl.rs`, dispatch in three binaries, `gty.sh`, VS Code shim | opus / high | G-rs, G-docker-unit, G-cli, G-docker-app |
| 7 | saving and signing | opus / high | G-ts, G-rs, G-docker-unit, G-docker-conf, G-cli, G-sign, G-audit |
| 8 | §5.5 downloads, OpenURL | sonnet / medium | G-ts, G-docker-unit, G-docker-webview |
| 9 | §5.6 annotations, **only if** step 1 recorded tracked rows; else `SKIPPED (fact)` | sonnet / high | G-ts, G-docker-unit, G-docker-webview |
| 10 | docs (§10.16), except the termseq results block (`termseq.py` is not this plan's to change; those results come from real terminals, §14.9) | sonnet / medium | G-docs |
| final | — | — | G-docker-ci, G-audit |

### 14.4 Gates

The orchestrator runs these itself and keeps the last 200 lines of any failure for the retry. Local `docker build .` sends the working tree (minus `.dockerignore`), so the Docker gates test the uncommitted changes.

| gate | commands | passes when |
|---|---|---|
| G-ts | `cd extension && npm ci && npm run typecheck && npm run lint && npm run build && npm run test:unit` | all exit 0 |
| G-rs | `cd sidecar && cargo clippy --all-targets -- -D warnings && cargo test` | exit 0 (the app crate needs WebKitGTK headers, so it is checked in Docker) |
| G-docker-unit | `docker build --target sidecar-check .` | exit 0 |
| G-docker-conf | `docker build --target test-conformance .` | exit 0 |
| G-docker-webview | `docker build --target test-webview .` | exit 0 |
| G-docker-app | `docker build --target test-app . && docker build --target test-app-deps .` | exit 0 |
| G-docker-ci | `docker build --target ci .` | exit 0 |
| G-audit | `docker build --target sidecar-audit .` | exit 0 (licences and advisories, including `hmac` and `sha2`) |
| G-termseq(n) | `cd sidecar && cargo build && cd ../extension && GTY_TERMSEQ=1 npm run test:conformance` (§14.5), for the tests step *n* makes pass | each listed test has the expected result |
| G-cli | the CLI's pty tests (§11 Tests, Rust), run by G-rs; plus the harness running `gty get` and `gty font X` in a harness shell | exit codes and replies as §8.1; exit 3 against a fake DA1-only terminal |
| G-sign | the §11 step 7 cases, as conformance tests, without `ssh`: a second shell as the same user stands in for `ssh localhost`, and `--token` with the secret file hidden stands in for another machine | every case gives the result in the §9.1 table; a captured request replayed gives `notTrusted`; neither key appears in a `--raw-log` |
| G-docs | the orchestrator checks that every relative link in changed `.md` files resolves to a file, and that every setting and command they name exists in `package.json` | both checks pass |

Every gate also requires:

- **no test deleted, skipped or loosened.** The orchestrator compares the step's diff of test files (`extension/test/`, Rust `#[cfg(test)]` and `sidecar/tests/` if any) and greps it for `.skip`, `todo`, `#[ignore]` and changed expected values in existing tests. Any of these fails the gate, unless the agent's report justifies it **and** the plan requires the change; if so, it is recorded as a decision.
- **no new dependency** beyond `hmac` and `sha2` (step 7). Any other is recorded as a decision, and G-audit must pass.

### 14.5 The termseq harness (built in step 2)

The manual "run termseq in a gty tab" checks in §11 need a person. The harness makes their automated parts a gate:

- A conformance test starts a real sidecar session whose shell runs `python3 termseq.py -m exec -u --log <file> <ids>`, with the session's `HostEngine` answering, exactly as in a tab. The page's metrics are fixed at 9×18 px and `dpr` at 2.
- It reads termseq's summary from the log and compares each test's result with the expected table in `extension/test/conformance/termseq-expected.json`. Each step agent adds its rows: for example `osc1337_cellsize: PASS`, `osc1337_unicode_version: UNSUPPORTED`.
- **It runs only with `GTY_TERMSEQ=1`, locally.** It depends on `termseq.py` from the repo root, with the termseq plan's tests, and the Docker test images are not set up to provide `termseq.py` and Python **(to confirm)**. Without the variable the test does not run, so the Docker gates are unaffected. Pre-flight checks that `python3 termseq.py --list` shows the `osc1337_*` and `osc50_*` ids. If they are missing, every G-termseq gate is recorded `SKIPPED (termseq tests missing)` and the steps rely on their other gates.
- Observed (visual) tests cannot be judged by the harness. For those the step agent writes a conformance test of the *effect*: the engine state, the config pushed to the page, the reply. The visual check goes to the deferred checklist (§14.9).

### 14.6 Failures and escalation

**Ladder:** sonnet / medium → sonnet / high → opus / high. A step starts at its row in §14.3 and never goes above opus / high.

| attempt | what the orchestrator does |
|---|---|
| gate fails, 1st time | sends the failure (gate, command, log tail) to the **same** agent (SendMessage) to fix |
| fails again | a **fresh** agent one rung up the ladder (or opus / high again if already there), given the plan step, `git diff` of the step's files, both failure logs and the previous report |
| fails again | another fresh agent, one more rung up (or opus / high again) |
| fails a 4th time | record `BLOCKED` in §15, with the failure and the last report. The changes stay in the tree. **Stop**: later steps depend on earlier ones |

**Questions with no human to ask.** Each "to confirm" item already has a fallback:

| item | if not as hoped |
|---|---|
| fact 2: libghostty-vt parses OSC 50 / non-image OSC 1337 itself | classify before libghostty-vt sees them anyway (the classifier runs first) |
| tracked rows in libghostty-vt (`SetMark`, annotations) | `SetMark` adds a prompt-style mark to command navigation; step 9 `SKIPPED (fact)` |
| `crypto.subtle` on the `gty://` scheme | the TypeScript HMAC-SHA256 |
| `Capabilities` suffix values, `ReportVariable` names | the values and names in §5.1, as written |
| Docker images and `termseq.py` | the harness stays local-only (§14.5) |
| ConPTY passthrough, WezTerm/Konsole dotted keys, iTerm2 `CopyToClipboard` display | cannot be checked here: deferred checklist (§14.9), and the README states the assumption |
| VS Code attention API | the tab marker only |
| CLI start-up over 150 ms | the launcher uses the cached copy (§8.3) |

**Anything new** that the plan does not settle: the step agent picks the option that is, in order, (1) safer by §9, (2) smaller, (3) closest to iTerm2/xterm behaviour, and records it (§14.7). A choice that would change §3, §4.2, §7's wire format or §9 is not made: the step is `BLOCKED` instead.

### 14.7 Records for later review

Nothing is committed, so the records are the history.

**Decision log: `docs/plans/osc-control-decisions.md`.** Every decision made during the build goes here, not only the ones made for lack of a human. Step agents report their decisions (§14.8) and the orchestrator appends them, adding its own. That includes:

- choices where the plan leaves room: names, data structures, file layout, limits, error texts;
- each "to confirm" item met, with what was found and the fallback used, if any;
- any deviation from the plan, however small, and why;
- tests changed or dependencies added (§14.4);
- each escalation or retry, and why;
- steps skipped or blocked.

One entry each:

```markdown
### D-<step>-<n>: <one-line title>
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.7
- decision: …
- alternatives considered: …
- why: … (for decisions without a human: which rule of §14.6 applied)
- files: …
- review: open
```

`review: open` is for you; set it to `accepted` or `changed` as you go through them.

**Per-step records: `docs/plans/osc-control-run/step-<N>/`.** Before a step, the orchestrator saves `git status --porcelain` and `git diff --stat` as `before.txt`. After its gate passes (or it blocks), it saves:

- `after.txt`, the same two outputs;
- `step.patch`, `git diff` of the files the step changed (those in the agent's report, checked against the status difference), plus the full text of any new untracked files;
- `report-<attempt>.md`, each agent's report;
- `gate.txt`, each gate command with its result, and the failure tails.

`step.patch` lets you review one step on its own even though all steps share one working tree. A file changed by two steps appears in both patches, in its state at the end of each.

**Resuming.** §15 is the state. On start, the orchestrator reads it and resumes at the first step that is not `PASS` or `SKIPPED`. A step left `RUNNING` (the session died) is run again from attempt 1, with the agent told to inspect and continue the partial changes already in the tree. Nothing is rolled back.

### 14.8 Agent prompt and report

**Step agent prompt** (the orchestrator fills the `<…>`):

```text
You are implementing step <N> of docs/plans/PLAN-osc1337-osc50-control.md in
/opt/ityssd/thirdparty-ws/code-gty, on the current branch, in the working
tree. Read the whole plan first; §<sections> are the spec for this step and
§11 row <N> is its goal. Steps <done> are already built, as uncommitted
changes in the tree: build on them.
Scope: only this step. Do not edit the plan or anything in docs/plans/, and
do not start other agents. Do not touch termseq.py, gty-linux-x64 or dist/.
Do not run any git command that changes state (commit, stash, checkout,
reset, restore, clean, add, apply, ...); reading (status, diff, log) is fine.
Write the tests §11 lists for this step; never delete, skip or loosen an
existing test. Add rows to extension/test/conformance/termseq-expected.json
for the termseq tests this step makes pass (steps 2–5).
Record every decision you make (§14.7): where the plan leaves room, every
"to confirm" item you meet, any deviation, and anything settled by §14.6.
Before finishing, run: <the gate commands that do not need Docker>.
<On a retry: the failure log, the previous report and what to fix.>
End with this report and nothing after it:
## Report
- status: DONE | BLOCKED
- files: <every path created or changed>
- tests added or changed: <names; for changed ones, why>
- checks run: <command → result>
- decisions: <each as: title; plan reference; decision; alternatives; why>
- facts found: <for each "to confirm" item met: what is true>
- deferred to a person: <checks only a person or another OS can do>
- blocked because: <only if BLOCKED>
```

The orchestrator does not paste the plan into prompts: each agent reads it from disk.

### 14.9 What still needs a person

Some §11 checks need a screen, another OS or another terminal, so they cannot be gates. Step agents list them under "deferred to a person". The orchestrator collects them in `docs/plans/osc-control-manual-checks.md`, a checklist of what to run, in which UI, and what to look for. It covers:

- the termseq *observed* tests by eye in VS Code, code-server, the app window and browser mode;
- Windows (ConPTY passthrough, the CLI in a ConPTY) and macOS;
- WezTerm, Konsole and iTerm2 ignoring `Gty.Ctl`;
- `ssh` to a real second machine with the token;
- the termseq results block in `termseq.py`.

When the final gate passes, the orchestrator writes a summary at the top of §15: steps passed, skipped and blocked; the number of decisions in the log; and the checklist's location. Then it stops. The build is done at that point. It is ready to commit after your code and security review and the manual checklist.

## 15. Execution log

**Summary (2026-12-10).** The build is done. All 11 steps (baseline, 1–5, 6a, 6b, 7–10) and the final gates PASS. None were SKIPPED or BLOCKED. Step 9 ran because step 1 found tracked rows (D-1-21).
- **Attempts:** every step passed on attempt 1. The baseline took 2 attempts: the user raised the webview budget to 250,000 (D-0-3, D-0-4). The step 8 agent was resumed once after a usage-limit stop (D-8-1).
- **Decisions:** 173 in `docs/plans/osc-control-decisions.md`, all `review: open`.
- **Manual checklist:** `docs/plans/osc-control-manual-checks.md`.
- **Per-step records:** `docs/plans/osc-control-run/`.
- **Nothing is committed.** The work is ready to commit after your code and security review and the manual checklist.
- **Needs your decision:**
  - D-6a-16: `get` reads fewer keys than §4.2.
  - D-7-13 and D-7-17: serde and serde_json lock bumps, because HEAD's lock already failed `cargo deny`.
  - D-8-5: browser mode has no `download` message, a deviation from §10.6.
  - D-9-6: the AddAnnotation argument order is unverified against iTerm2.
  - D-10-3: `codeGty.sendText` is not listed in package.json.
- **For the security review:**
  - D-6a-18: profile-file probing.
  - D-7-3, D-7-6, D-7-7, D-7-8: challenges, token, local key and CLI retry.
  - D-8-2, D-8-4, D-8-9, D-8-10: download and OpenURL consent, file names and URL rules.
  - D-9-5: annotation caps.


Kept by the orchestrator (§14.7). One row per step. Notes point to the step's decisions (`D-<step>-*`) and records (`osc-control-run/step-<N>/`).

Branch / HEAD at start: `main` / `419b59d009d0f3e11eafca7cd219dffaacb57882` · Baseline: **PASS** (attempt 2, after the user raised the webview budget to 250,000: D-0-4)

`git status --porcelain` at start: ` M termseq.py`, `?? docs/plans/`, `?? gty-linux-x64` (as §14.2 expects; diff stat `termseq.py | 809 +++…, 745 insertions(+), 64 deletions(-)`). Termseq ids (§14.5): all `osc1337_*` and `osc50_*` ids listed by `python3 termseq.py --list`, so G-termseq gates run.

| step | status | model / effort (final) | attempts | gates | notes |
|---|---|---|---|---|---|
| baseline | PASS | — | 2 | G-ts PASS (69 unit tests), G-rs PASS, G-docker-unit PASS | attempt 1 BLOCKED: dev `webview.js` 222,263 bytes over the 200,000 budget (D-0-3); the user raised the budget to 250,000 (D-0-4). `osc-control-run/baseline/` |
| 1 | PASS | opus / high | 1 | G-ts PASS (92 unit), G-docker-unit PASS | fact 2 half true: OSC 1337 is consumed by libghostty-vt, so step 2 classifies first (D-1-20); tracked rows exist, so step 9 runs (D-1-21). D-1-1…D-1-23; `osc-control-run/step-1/` |
| 2 | PASS | opus / high | 1 | G-ts PASS (110 unit), G-docker-unit PASS, G-docker-conf PASS, G-termseq(2) PASS (4 PASS + 1 UNSUPPORTED as expected) | harness local-only (D-2-13); `Sc7` not `Sc` (D-2-9). D-2-1…D-2-13; `osc-control-run/step-2/` |
| 3 | PASS | sonnet / medium | 1 | G-ts PASS (132 unit), G-docker-unit PASS, G-docker-webview PASS, G-termseq(3) PASS (no new rows: observed tests SKIP in `-u`, D-3-17) | `setTabColor(view, color)` deviation (D-3-10). D-3-1…D-3-17; `osc-control-run/step-3/` |
| 4 | PASS | sonnet / medium | 1 | G-ts PASS (164 unit), G-docker-unit PASS, G-docker-conf PASS, G-termseq(4) PASS (no new rows, D-3-17) | SetMark via the prompt-mark fallback (D-4-2); app/src/main.rs not compiled until 6b (D-4-14). D-4-1…D-4-14; `osc-control-run/step-4/` |
| 5 | PASS | sonnet / medium | 1 | G-ts PASS (184 unit), G-docker-unit PASS, G-termseq(5) PASS (no new rows, D-3-17) | Reset Terminal Settings = RIS without the screen (D-5-1, settles D-1-19); title suffix instead of a VS Code tooltip (D-5-6); `codeGty.programSettings` carried to 6a/7 (D-5-14); app/src/main.rs not compiled until 6b. Paused here (D-5-15); resume at 6a. D-5-1…D-5-15; `osc-control-run/step-5/` |
| 6a | PASS | sonnet / high | 1 | G-ts PASS (209 unit), G-docker-unit PASS, G-docker-conf PASS | resumed after the pause (D-5-15). `get` narrower than §4.2 (D-6a-4, accepted in D-6a-16: **needs your decision**); engine waits for Gty.Ctl (D-6a-11); `unset all` field (D-6a-8); flaky waits in a step-5 test (D-6a-17); file probing for the security review (D-6a-18). D-6a-1…D-6a-18; `osc-control-run/step-6a/` |
| 6b | PASS | opus / high | 1 | G-rs PASS, G-docker-unit PASS, G-cli PASS, G-docker-app PASS | first compile of app/src/main.rs (steps 4/5): clean, no fixes (D-6b-2); CLI start-up 44 ms from memory, 6.6 ms cached (§8.3); tmux needs request and DA1 wrapped (D-6b-11); first test-app build took over 30 min on apt downloads. D-6b-1…D-6b-22; `osc-control-run/step-6b/` |
| 7 | PASS | opus / high | 1 | G-ts PASS (234 unit), G-rs PASS (46, incl. pty::signed_saves), G-docker-unit PASS, G-docker-conf PASS, G-cli PASS, G-sign PASS (3/3), G-audit PASS | signed saves end to end; serde/serde_json patch bumps because HEAD's lock already failed cargo deny (D-7-13, D-7-17: check in review); `unset all --persist` → badValue (D-7-5); 6a/6b stub expectations superseded (D-7-15). D-7-1…D-7-18; `osc-control-run/step-7/` |
| 8 | PASS | sonnet / medium | 1 | G-ts PASS (241 unit), G-docker-unit PASS, G-docker-webview PASS | resumed once after a usage-limit stop, not a gate failure (D-8-1); programSettings does not gate downloads/OpenURL (D-8-2); browser mode downloads in the page, no `download` message (D-8-5, deviation from §10.6); one prompt per tab (D-8-4). D-8-1…D-8-13; `osc-control-run/step-8/` |
| 9 | PASS | sonnet / high | 1 | G-ts PASS (262 unit), G-docker-unit PASS, G-docker-webview PASS | tracked refs wrapped in vt/tracked.ts (D-9-1); position sent as `fromBottom` (D-9-3); none on the alt screen, lost on reload (D-9-4); iTerm2 argument order unverified (D-9-6); webview.js 235,603 bytes. D-9-1…D-9-11; `osc-control-run/step-9/` |
| 10 | PASS | sonnet / medium | 1 | G-docs PASS (4 files) | app/README.md, extension/README.md, docs/protocol.md, termseq plan §2 item 12 only (D-10-1); `codeGty.sendText` mention reworded (D-10-3); no termseq results (§14.9). D-10-1…D-10-4; `osc-control-run/step-10/` |
| final | PASS | — | 1 | G-docker-ci PASS (475 s, full rebuild of every app target), G-audit PASS (66 s) | HEAD unchanged (`419b59d`), nothing committed or stashed. `osc-control-run/final/` |

Orchestrator tools: `osc-control-run/tools/gate.sh <gate> <logdir>` runs one §14.4 gate exactly and logs it; `rec.sh before|after|gate|patch <step> …` writes the per-step records (§14.7). Logs go to a scratch directory; `gate.txt` keeps results and failure tails.

Status values: `—` (not started), `RUNNING`, `PASS`, `SKIPPED (<reason>)`, `BLOCKED (<reason>)`.
