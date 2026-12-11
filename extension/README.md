# code-gty: Ghostty Terminal

A terminal that opens as an editor tab and uses [Ghostty](https://ghostty.org)'s terminal emulation through [libghostty-vt](https://ghostty.org/docs), Ghostty's own terminal library, compiled to WebAssembly. Because each terminal is an editor tab, you can drag it, split it, dock it next to code or pop it out into its own window.

It runs on desktop VS Code, Remote SSH, WSL, Dev Containers, Codespaces, and server-hosted editors such as code-server and Coder. It does not run in vscode.dev or github.dev without a remote, because those cannot start a shell.

## Getting started

- **Ghostty: New Terminal** (`Ctrl+Alt+\``) opens a terminal in the current editor group.
- **Ghostty: New Terminal to the Side** opens one beside it, in the same directory.
- Drag the tab anywhere, or right-click it and choose **Move into New Window**.

The terminal follows your `terminal.integrated.*` settings: default profile, font size, line height, letter spacing, font weights, cursor style and width, scrollback, environment, copy on selection, right-click behaviour (including `selectWord`), word separators, minimum contrast ratio, bold text in bright colours, custom glyphs, multi-line paste warning, bell, `confirmOnKill` and so on. It also uses your colour theme's terminal colours, and changes with it without losing anything on screen.

## What programs can do

The terminal speaks the same protocols as Ghostty itself:

- **Queries** get exact answers: device attributes, XTVERSION (`code-gty <version> (libghostty-vt <version>)`), colour queries (OSC 4/10/11/12) with your theme's colours, mode reports (including synchronized output, mode 2026), size reports, the colour scheme (mode 2031, also reported when you switch theme).
- **The Kitty keyboard protocol**, so editors such as Neovim, Helix and Kakoune can tell every key and modifier apart (`codeGty.kittyKeyboard` turns it off).
- **Images** with the Kitty graphics protocol (`kitty +kitten icat`, `chafa -f kitty`, yazi, ...), including Unicode placeholders inside tmux; **sixel** (`img2sixel`, `chafa -f sixel`, ImageMagick's `sixel:-`); and **iTerm2 inline images** (`imgcat`, OSC 1337 `File=`, also the multipart form) in PNG, JPEG, GIF (animated), WebP, BMP, ICO, TIFF, TGA, PNM and QOI. Sixel and iTerm2 images are decoded by the extension's native helper and shown through the same Kitty graphics engine (`codeGty.images`). AVIF, HEIC and SVG are not supported.
- **Synchronized output**, so full-screen programs never show half-drawn frames.
- **Mouse reporting** in every format (X10, UTF-8, SGR, URxvt, SGR pixels), focus reporting, bracketed paste and Kitty paste events.
- **Notifications** (OSC 9, OSC 777, and Kitty's OSC 99) as VS Code notifications when the tab is not focused (`codeGty.notifications`). Kitty notifications can be sent in pieces, set urgency (critical ones show as warnings), choose when to show (`o=unfocused`/`invisible`), add buttons, and ask to hear back when they are clicked or dismissed; **Show Terminal** counts as clicking the notification. Closing a notification from the program, expiry, icons and sounds are not supported, and the capability query (`p=?`) says so. At most 8 are shown per 10 seconds per terminal; **progress** (OSC 9;4) in the status bar and tab title (`codeGty.progress`), **program status** (OSC 7501, used by build tools and coding agents) in the status bar, and the other ConEmu commands that make sense outside ConEmu: tab title (OSC 9;3; empty resets it), message box (OSC 9;2, shown even when the tab is focused, unless notifications are off), current directory (OSC 9;9) and prompt start (OSC 9;12). ConEmu's GUI macros, run-process, print-variable, sleep and wait commands (OSC 9;1, 9;5 to 9;8) do nothing, because they would let any output run commands or read your environment; extensions can still see them through `onDidReceiveSequence`.
- **The clipboard** through OSC 52 and the Kitty clipboard protocol, as `codeGty.osc52` allows.
- **iTerm2 and xterm control sequences** (OSC 1337 and OSC 50), to read and change the tab's own settings, ring its bell for attention, copy, and offer files: see [Sequences and the `gty` command](#sequences-and-the-gty-command).

Not supported: DEC double-width and double-height lines (`ESC # 3/4/6`), which show at normal size, and Kitty text sizing (OSC 66), whose text is shown at normal size.

## Keyboard

Keys go to the shell exactly as in VS Code's own terminal: only shortcuts whose default command is in VS Code's `commandsToSkipShell` list go to the workbench (Quick Open `Ctrl+P`, the Command Palette, `F1`, the terminal and panel toggles, `Ctrl+Tab`, `Ctrl+PageUp`/`PageDown`, `Ctrl+1`–`8`, `F6`, `F11`, zoom). Everything else, including `Ctrl+B` for tmux and Emacs-style keys, reaches the program.

While a full-screen program such as Neovim, tmux, htop or less is running, it gets almost every key, `Ctrl+P`, `Ctrl+F`, `Ctrl+K`, `Ctrl+J`, `Ctrl+Tab` and `Ctrl+W` included. Only the Command Palette, `F1`, your own `codeGty.passThroughKeys` and the `Ctrl+Shift+C`/`Ctrl+Shift+V` clipboard keys still go to VS Code. Turn this off with `codeGty.keysToFullScreenPrograms`. With `terminal.integrated.sendKeybindingsToShell` on, almost every key goes to the shell at the prompt too.

VS Code does not let extensions read your keybindings, so if you have custom shortcuts that should work while the terminal has focus, add them to `codeGty.passThroughKeys` (for example `"ctrl+shift+o"`). For keys the shell should always get, use `codeGty.shellKeys`.

| Action | Linux and Windows | macOS |
| --- | --- | --- |
| Copy | `Ctrl+Shift+C` (Windows: also `Ctrl+C` with a selection) | `Cmd+C` |
| Paste | `Ctrl+Shift+V`, `Shift+Insert` (Windows: also `Ctrl+V`) | `Cmd+V` |
| Find | `Ctrl+F` | `Cmd+F` |
| Previous or next command | `Ctrl+Up`, `Ctrl+Down` | `Cmd+Up`, `Cmd+Down` |
| Clear | Command Palette | `Cmd+K` |
| Scroll a page | `Shift+PageUp`, `Shift+PageDown` | `Shift+PageUp`, `Shift+PageDown` |

## Sequences and the `gty` command

Programs can ask about and change the terminal they run in. A change is for that tab only (it survives a reload and reattaching, and goes when the tab closes), unless it is saved with a signed request (see Security below). Every sequence is `OSC 1337 ; <body> ST` unless it says OSC 50.

| What | Sequences |
| --- | --- |
| Replies | `ReportCellSize`, `Capabilities` (also `TERM_FEATURES` in new shells), `ReportVariable=<base64 name>` (`name`, `path`, `columns`, `rows`, `hostname`, `username`, `profileName`, `termid`, `user.<x>`; never the environment or files) |
| The tab's look | `CursorShape=0/1/2`; `SetColors=` for `fg`, `bg`, `curbg`, the 16 ANSI names, `selbg`, `selfg`, `curfg`, `preset=<profile>`, and `tab=<colour>` (a coloured dot on the tab icon; `default` restores it); `HighlightCursorLine=yes/no`; `ClearScrollback`; `SetProfile=<spec>` |
| Session information | `CurrentDir=`, `RemoteHost=<user>@<host>` (file links are not opened when the host is another machine), `SetUserVar=<name>=<base64>` (read back with `ReportVariable user.<name>`; extensions get `onDidChangeUserVar`), `SetMark` (adds a stop for **Scroll to Previous/Next Command**) |
| Clipboard, attention, notifications | `Copy=:<base64>`, `CopyToClipboard` ... `EndCopy` (the text is also shown), under `codeGty.osc52`; `Notification=title=...;message=...` under `codeGty.notifications`; `RequestAttention=yes/once/fireworks/no` marks the tab title with a dot until it is focused (VS Code has no way to flash the window) |
| Annotations | `AddAnnotation=` and `AddHiddenAnnotation=` mark text with a dotted underline and a hover tooltip; `AddAnnotation` also shows the message once. They follow their text through scrolling and resizing, but are lost on a reload, and are not made or drawn on the alternate screen (full-screen programs). At most 256 per tab |
| Needing consent | `File=...;inline=0` (and the multipart form) offers a file, and `OpenURL=:<base64>` a web address; see Security |
| OSC 50 | `OSC 50 ; ? ST` answers `<family>:size=<n>`; `OSC 50 ; <family>:size=<n> ST` sets the font; `#+n`, `#-n`, `#0`, `#<n>` step the size, reset it or pick a bundled family; Konsole's `CursorShape=`, `BlinkingCursorEnabled=`, `CustomCursorColor=`, `UseCustomCursorColor=` set the cursor |

`UnicodeVersion` is accepted and ignored (there is one width table), as are `ShellIntegrationVersion` and the key labels, badges and buttons that iTerm2 has and this terminal does not.

### Settings profiles

A settings profile is a named object of appearance settings that a tab can switch to without touching your settings. Define them in `settings.json` (they sync with Settings Sync):

```jsonc
"codeGty.settingsProfiles": {
  "Presenter": { "codeGty.fontSize": 22, "terminal.integrated.lineHeight": 1.2 },
  "Light":     { "codeGty.colors": { "background": "#fdfdfd", "foreground": "#222" } }
},
"codeGty.settingsProfile": ""   // what new tabs start with; empty for none
```

A tab uses your settings, then its profile, then its own changes (`gty set`, OSC 50, `SetColors`). Switching profile removes the tab's own changes to the keys the profile sets. Only the appearance keys apply (`codeGty.fontFamily`, `codeGty.fontSize`, `codeGty.colors`, `codeGty.highlightCursorLine` and the `terminal.integrated` font, cursor, scrollback, contrast, glyph and bell settings), so a whole `settings.json` works as a profile file. A profile is named by a spec:

| Spec | Source |
| --- | --- |
| `<name>`, `NAME:<name>` | `codeGty.settingsProfiles` |
| `SETTINGS_PATH:<path>` | a JSON file (comments allowed), absolute path, up to 1 MiB, read on the machine the terminal runs on (the remote, in Remote and code-server) |
| `SETTINGS_PTR:<path>:<pointer>` | an object inside a JSON file, by [JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) (`:` in it as `%3A`) |
| `SETTINGS_INLINE:<base64 JSON>` | the object itself |

Switch with **Ghostty: Switch Settings Profile…** (the names, *None*, or *From File…*), `OSC 1337 ; SetProfile=<spec> ST`, or `gty profile`. The tab's title shows the active profile (`bash — Presenter`). **Ghostty: Reset Terminal Settings** returns the tab to the profile it started with and removes its own changes, without touching the screen; `ESC c` (RIS) does the same and resets the screen. A tab that never switched follows `codeGty.settingsProfile` as it changes. Extensions get `onDidChangeSettingsProfile`.

### `gty` in VS Code's terminals

With `codeGty.cli` on (the default), new terminals have a `gty` command, which changes the terminal it runs in:

```sh
gty font "Fira Code" --size 14    # this tab only (also --bigger, --smaller, --reset)
gty set cursorStyle underline     # a short name or a full key; the value is JSON, else a string
gty get [KEY] [--json]            # the value and where it comes from (override, profile, settings, default)
gty unset KEY                     # or --all
gty profile Presenter             # or ./team.json#/presenter, or --clear; alone: the active one and the names
gty set fontSize 16 --persist     # save it to your settings (--persist=user or =workspace)
```

The command is a shim that runs this extension's sidecar (`gty-sidecar ctl`), and is added to the *end* of `PATH`, so an installed gty app's `gty` wins; it answers only these commands. It talks through the terminal, so it works over SSH, in `sudo`, in containers and inside tmux (`set -g allow-passthrough on`). `gty get` reads the keys a tab can change (`font`, `size`, `lineHeight`, `letterSpacing`, `fontWeight`, `fontWeightBold`, `cursorStyle`, `cursorBlinking`, `cursorWidth`, `drawBoldTextInBrightColors`, `minimumContrastRatio`, `customGlyphs`, `scrollback`, `colors`, `highlightCursorLine`, `bell`) and a few read-only policy settings, nothing else. Exit codes: 0 done, 1 refused (the message says why), 2 usage, 3 not in a code-gty terminal. The command names are provisional.

A saved change goes to the scope the value comes from now (workspace if set there, else user), or the one you name. `gty font X --persist` writes `codeGty.fontFamily`, so VS Code's built-in terminal is not changed; keys with no `codeGty.*` twin, such as `lineHeight`, write `terminal.integrated.*`, which the built-in terminal also follows.

## Shell integration

For bash, zsh, fish and PowerShell, code-gty loads a small script through the shell's normal startup files. The script reports prompts, commands, exit codes and the current directory. That information powers "scroll to previous/next command", new terminals in the same directory, file links relative to the right directory, and restoring tabs after a reload. Turn it off with `terminal.integrated.shellIntegration.enabled`.

## Sessions

Terminals keep running when the window reloads or closes, like tmux sessions. When the workspace opens again, each tab reattaches to its shell with the screen and scrollback as they are now, including output written while no window was open. The shells live in a small per-user background process (the sidecar daemon), which exits a minute after the last session ends.

**Ghostty: Manage Sessions…** lists every session, in this window and others: open one in this window (if another window shows it, it moves here and the other tab says so), or kill it with the trash button. Closing a tab still ends its shell, as in the built-in terminal. Turn persistence off with `codeGty.persistentSessions`; then a reload restarts the shell in the same directory.

## Links

Ctrl+click (Cmd+click on macOS) opens:

- web links, through VS Code, so `localhost` links are forwarded when you work remotely;
- file paths such as `src/main.rs:10:5`, at the given line and column.
- OSC 8 hyperlinks (text that a program marks as a link, as `ls --hyperlink`, `gcc` and `systemctl` do), to the URL or file they point at.

## Settings

| Setting | Purpose |
| --- | --- |
| `codeGty.passThroughKeys` | Extra keys that go to the workbench instead of the shell |
| `codeGty.shellKeys` | Keys that always go to the shell |
| `codeGty.keysToFullScreenPrograms` | Full-screen programs (Neovim, tmux, ...) get workbench keys too (default on) |
| `codeGty.env` | Extra environment variables (`null` removes one) |
| `codeGty.fontFamily` | Terminal font (default: bundled IosevkaTerm Nerd Font Mono; also bundled: JetBrainsMono Nerd Font Mono; any installed font by name; `null` follows `terminal.integrated.fontFamily`) |
| `codeGty.fontSize` | Override the terminal font size for this extension only |
| `codeGty.colors` | Override individual theme colours |
| `codeGty.osc52` | Whether programs may set (`write`) or also read (`readWrite`) the clipboard |
| `codeGty.notifications` | Program notifications: `off`, `unfocused` (default) or `always` |
| `codeGty.progress` | Show program progress in the status bar and tab title (default on) |
| `codeGty.kittyKeyboard` | Allow the Kitty keyboard protocol (default on) |
| `codeGty.persistentSessions` | Keep sessions running across reloads and closed windows (default: follows `terminal.integrated.enablePersistentSessions`) |
| `codeGty.images` | Show Kitty graphics images (default on) |
| `codeGty.answerback` | Reply to ENQ (default empty) |
| `codeGty.term` | Value of `TERM` (default `xterm-256color`) |
| `codeGty.retainContextWhenHidden` | Keep background tabs alive in memory (default on; off saves memory and redraws the tab exactly when shown) |
| `codeGty.settingsProfiles`, `codeGty.settingsProfile` | Named settings profiles, and the one new terminals start with (see Settings profiles) |
| `codeGty.programSettings` | What programs may do to a terminal's settings: `save` (default), `tab` or `off` (see Security) |
| `codeGty.downloads` | Files programs offer with `OSC 1337 ; File=...;inline=0`: `ask` (default) or `off` |
| `codeGty.openUrl` | Addresses programs ask to open with `OSC 1337 ; OpenURL=`: `ask` (default) or `off` |
| `codeGty.highlightCursorLine` | Draw a band behind the cursor's row (default off) |
| `codeGty.cli` | Put the `gty` command on `PATH` in new terminals (default on) |
| `codeGty.flowControlWindow`, `codeGty.replayBufferSize` | Output tuning |

### Fonts

The extension bundles two complete fonts (regular, bold, italic, bold italic), so they work the same in VS Code, VSCodium and code-server (including in the browser) without installing anything. Every glyph is included, the Nerd Font icons too, and each icon is sized to one cell.

| Font | `codeGty.fontFamily` |
|---|---|
| **IosevkaTerm Nerd Font Mono** (the default) | `'IosevkaTerm Nerd Font Mono', monospace` |
| **JetBrainsMono Nerd Font Mono** | `'JetBrainsMono Nerd Font Mono', monospace` |

IosevkaTerm is narrow, so more columns fit a small or low-resolution screen, and its glyphs are exactly half an em wide, so at even font sizes the cells line up on whole pixels with no extra spacing. JetBrains Mono is wider. Its ligatures are not used: each cell is drawn on its own, as in a terminal they should be. Only the font in use is loaded.

Box drawing (U+2500–257F), block elements (U+2580–259F), Braille (U+2800–28FF), sextants (U+1FB00–1FB3B) and Powerline separators (U+E0B0–E0BF, including the rounded arches) are drawn as shapes that exactly fill their cell, as native Ghostty and VS Code's own terminal do, so they line up with neighbouring cell backgrounds at any font, size or display scale. `terminal.integrated.customGlyphs: false` uses the font's glyphs instead.

Set `"codeGty.fontFamily": null` to use `terminal.integrated.fontFamily` instead, or name any font installed on your machine, as a CSS font list (`"'Fira Code', monospace"`). For Nerd Font icons with another font, use its *Nerd Font Mono* build: the canvas renderer draws each glyph at the font's own size, so icons only fit their cell when they come from the same font as the text.

Installed fonts work in desktop VS Code and VSCodium. In code-server, only fonts on the machine running the browser can be used (not those on the server), and some browsers hide fonts you installed yourself (Safari; Firefox with fingerprinting protection). When none of the fonts named can be drawn, the terminal falls back to a generic monospace font and shows a warning once; the bundled fonts always work.

### Built-in settings that are not supported yet

- Middle-click paste and the Linux primary selection.
- `terminal.integrated.gpuAcceleration`: the terminal draws with canvas 2D.

## Security

Any output can contain a sequence: a `cat`ed file, a remote host, a replayed log. So what a sequence may do is limited:

- **Queries** answer only fixed values (no environment, no files).
- **Changing a tab's look** (`SetColors`, `CursorShape`, OSC 50, `SetProfile`, `gty set`) affects that tab only, and only the appearance settings above. `codeGty.programSettings` set to `tab` refuses every save, and `off` refuses every change (queries still answer). Shell, `env`, keys, clipboard policy, `sidecarPath` and the viewer cannot be changed by a sequence.
- **Saving** needs proof, never a click. The `gty` command first asks the tab for a one-time challenge (10 seconds, used once, in that tab only) and signs its request with HMAC-SHA256 over it, using either the **local secret** (`ctl-v1.key` in the sidecar's per-user directory, owner-only: proves `gty` runs on the terminal's machine as you, which holds in Remote and code-server, where that is the remote) or the session's **token** (`GTY_CTL_TOKEN`, in the shell's environment: for other machines, containers and other users, forwarded with `ssh -o SendEnv=GTY_CTL_TOKEN`). Neither is ever written to the terminal, a captured request cannot be replayed or altered, and output that is only `cat`ed cannot read the challenge, which comes back on the terminal's input. Without proof the change applies to the tab and is not saved. A program in your shell that can read the token can save settings; that is the trust you give by forwarding it.
- **Downloads and links** need a click. `codeGty.downloads` shows a message naming the file and its size, and **Save…** opens the save dialog (on the machine the extension runs on, so the remote one in Remote and code-server); files over 16 MB are refused, and names are made safe. `codeGty.openUrl` shows the whole address, and **Open** opens it through VS Code; only `http` and `https`. One request waits at a time per tab. `codeGty.programSettings` does not govern these two: they change no setting and have their own `off`.
- **Files read for profiles** (`SETTINGS_PATH`, `SETTINGS_PTR`) must be absolute, regular, up to 1 MiB, and their contents are never sent back. Known limit: a request from any output, with a file spec, can still learn whether a path exists and is JSON, and the names (up to 32) of a JSON file's top-level keys. `codeGty.programSettings: "off"` closes this.

## Known limitations

This terminal is a webview, not a VS Code terminal, so:

- it does not appear in the terminal panel's list or in `window.terminals`, and the Tasks system and debugger cannot use it;
- other extensions' terminal link providers, quick fixes and environment contributions (for example the git extension's askpass helper) do not apply. Extensions can use this extension's own API instead (below);
- **Terminal: Run Selected Text** targets the built-in terminal. Use **Ghostty: Run Selected Text in Active Ghostty Terminal** (`Ctrl+Alt+Enter`) instead;
- in a browser (code-server, Coder), keys the browser keeps for itself, such as `Ctrl+W`, cannot be captured;
- a session is shown in one window at a time. Opening it in another window (with **Ghostty: Manage Sessions…**) moves it there, and the old tab says so;
- in browser-hosted editors, tab state is saved lazily, so a tab opened in the last few seconds before a reload may come back as a new shell rather than reattaching;
- browser-hosted editors must be served over HTTPS or from `localhost`. Over plain HTTP from another host, VS Code disables all webviews, including this terminal;
- screen-reader support is basic: a live region of the visible screen when `editor.accessibilitySupport` is `on`, and **Ghostty: Show Recent Output (Accessible)**.

## API for other extensions

```ts
const api = vscode.extensions.getExtension('code-gty.code-gty')?.exports;
const term = api.createTerminal({ name: 'build', cwd: '/work', env: { CI: '1' } });
term.sendText('make');
const off = api.contributeEnvironment('my-extension', { MY_TOOL_SOCKET: '/tmp/s' });

term.readScreen();           // the visible screen as text
await term.readOutput(200);  // the last 200 lines of screen and scrollback
term.lastCommandOutput();    // output of the last command (needs shell integration)
term.lastExitCode;           // its exit code

// Sequences the terminal does not implement, for your own protocols:
api.onDidReceiveSequence(({ terminal, id, content }) => {
  if (id === '7400') console.log(new TextDecoder().decode(content)); // ESC ] 7400 ; ... ST
});
```

The command `codeGty.new` and the unlisted `sendText` command (with `{ text, addNewLine }`, under the same `codeGty.` prefix) can also be called with `vscode.commands.executeCommand`.

## Privacy

code-gty collects no telemetry.
