# Manual checks: OSC 1337, OSC 50 and `gty` terminal control

Checks from [PLAN-osc1337-osc50-control.md](PLAN-osc1337-osc50-control.md) that need a person, a screen, another OS or another terminal (§14.9). Collected from each step agent's "deferred to a person". Tick each when done.

## Step 2: replies

- [ ] **VS Code, app window, browser mode** (HiDPI and non-HiDPI screen): in a gty tab run `python3 termseq.py -m exec -u osc1337 osc50`. `osc1337_cellsize`, `osc1337_capabilities`, `osc1337_variable` and `osc50_font_query` PASS, `osc1337_unicode_version` UNSUPPORTED. The `ReportCellSize` scale matches the screen (1.0, 2.0, or fractional on Windows) and the cell size matches the font.
- [ ] **Windows (ConPTY)**: the OSC 1337 and OSC 50 replies come through (passthrough).

## Step 3: how the tab looks

- [ ] **VS Code, code-server, app window, browser mode**: run `python3 termseq.py -m exec osc1337_cursorshape osc1337_setcolors osc1337_cursorline osc50_font_set osc50_font_menu osc50_cursorshape osc50_cursorcolor` and judge each:
  - cursor shapes, and the cursor turning red;
  - font and size steps drawn with the right glyphs;
  - the cursor-line band, on light and dark themes, with text, a selection and coloured cells on that row.
- [ ] **Firefox and WebKit** (browser mode): the cursor-line band draws correctly.
- [ ] **VS Code**: `SetColors=tab=red` shows a red dot as the tab icon (does a `data:` URI work as `iconPath`?); `tab=default` restores the icon.
- [ ] **Native app**: `SetColors=tab=…` does nothing.
- [ ] **Windows and macOS**: the same checks.

## Step 4: session information, clipboard, attention

- [ ] **VS Code, code-server, app window, browser mode**: run `python3 termseq.py -m exec osc1337_setmark osc1337_currentdir osc1337_remotehost osc1337_shellintegration osc1337_uservar osc1337_notify osc1337_attention osc1337_attention_once osc1337_fireworks osc1337_copy osc1337_copyto` and judge:
  - **Scroll to Previous Command** jumps to the marked line, and the mark does not change the screen;
  - a new tab opens in the directory set by CurrentDir;
  - the desktop notification appears;
  - the clipboard holds the text after Copy and CopyToClipboard.
- [ ] **Native window**: the taskbar or Dock flashes for `RequestAttention`, `once` against `yes`, on Linux, Windows and macOS.
- [ ] **VS Code**: the "● " tab marker and the info message; a file link is refused while `RemoteHost` names another host; another extension sees `onDidChangeUserVar`.
- [ ] **Browser mode**: the title blinks until the window is focused.

## Step 5: settings profiles

- [ ] **VS Code, code-server, Remote**:
  - **Switch Settings Profile…**: the quick pick; **From File…** gives a path on the remote machine.
  - **Reset Terminal Settings**.
  - The ` — Presenter` tab title.
  - `python3 termseq.py -m exec osc1337_setprofile --profile Presenter`.
  - Another extension sees `onDidChangeSettingsProfile`.
- [ ] **VS Code**: edit `codeGty.settingsProfiles` and `codeGty.settingsProfile` while tabs are open. Tabs with no profile of their own follow the change; switched tabs keep theirs.
- [ ] **App window and browser mode**: `SetProfile=SETTINGS_PTR:<abs path to a JSONC file>:/pointer` applies.
- [ ] **Windows and macOS**: the native title suffix; a Windows path in `SETTINGS_PATH`.

## Step 6a: the `Gty.Ctl` channel

- [ ] **Your decisions**: D-6a-16 (`get` reads fewer keys than §4.2 says), D-6a-8 (the `unset` `all` field), D-6a-11 (the engine holds output while a `Gty.Ctl` request is answered).
- [ ] **VS Code, Remote, code-server**: `hello` reports the right `ui` (`vscode` or `code-server`); `get` reports the right layer for settings made at user and workspace scope.
- [ ] **App window and browser mode**: `hello` gives `app` and `browser`.

## Step 6b: the `gty` CLI

- [ ] Run `gty font X`, `gty get` and `gty profile NAME` in each of these:
  - VS Code, code-server, the app window, browser mode;
  - Windows: ConPTY passes OSC 1337 and DA1 through, the console reader thread works, and the app's `parent_console()` path;
  - macOS;
  - over SSH from a gty tab;
  - inside tmux on a real terminal, with `allow-passthrough on`.
- [ ] **xterm**: `gty get` exits 3 with "not a code-gty terminal".
- [ ] **Windows**: the `gty.cmd` shim works.
- [ ] **code-server system install**: when the extension directory is read-only, the shim falls back to `globalStorage/cli/`.
- [ ] **Alpine**: busybox `setsid` and `script` work, before `app/test/cli.sh` is added to `test-app-deps-alpine`.

## Step 7: saving and signing

- [ ] **Your review**: the serde 1.0.230 / serde_json 1.0.157 lock bumps (D-7-13, D-7-17). Check that HEAD's lock really fails `cargo deny` (RUSTSEC-2026-0649, -0650, -0659; serde 1.0.229 yanked).
- [ ] **Security review**: the challenge, HMAC and token design (D-7-3, D-7-6, D-7-7, D-7-8). The CLI retries with the token after a local `wrongMac` (D-7-8). An inherited `GTY_CTL_TOKEN` is dropped (D-7-6).
- [ ] **VS Code, Remote, code-server**: `gty set size 18 --persist` saves to user settings, or to workspace settings when a workspace value is set. A colour save keeps the other colours. `--persist=workspace` with no workspace open gives noPersist. A `terminal.integrated.*` note appears. The real `inspect`/`update` path is typecheck-only.
- [ ] **VS Code**: a user-scope save while a workspace value is set gets no `shadowedBy` hint (§4.3 defines only `"profile"`). Decide if that is acceptable.
- [ ] **Native app and browser mode**: a save writes `settings.json` with key order kept. A hand edit reaches open tabs within about 1 s. The browser-mode watcher has no end-to-end test.
- [ ] **macOS (WKWebView) and Windows (WebView2)**: does `gty://` count as a secure context, so that `crypto.subtle` is used? The TS fallback covers either case. Check which one the log reports.
- [ ] **Over SSH from a gty tab**: `gty … --persist` is refused locally, then saves with `--token "$GTY_CTL_TOKEN"` passed by hand.
- [ ] **A second VS Code started from a gty shell**: it does not inherit that tab's token.

## Step 8: downloads and OpenURL

- [ ] **Your review**:
  - D-8-2: `programSettings: off` does not stop download or OpenURL prompts.
  - D-8-5: browser mode has no `download` message, a deviation from §10.6.
  - D-8-4: a second prompt arriving while one is open is dropped.
- [ ] **VS Code desktop, Remote, code-server**: the download message names the file and its size, and Save… opens the save dialog. In Remote and code-server the dialog is on the remote machine.
- [ ] **Native window**: the file saves to the real ~/Downloads under a unique name, and the message shows in the page. Also try a 16 MB download through the ipc.
- [ ] **Browser mode**: the download starts (Blob and a[download]) in Chromium, Firefox and Safari.
- [ ] **termseq `persistent` tests** for download and OpenURL in all three UIs, with each setting at ask and at off. OpenURL opens only http(s) links.
- [ ] **Windows and macOS**: the Downloads folder is found correctly.

## Step 9: annotations

- [ ] **Your review**:
  - D-9-6: the argument order of the three forms was written from memory of iTerm2's docs. Check it against real iTerm2, and whether form 1 covers the rest of the line.
  - D-9-4: annotations are lost on reload or claim, and none are shown on the alt screen.
- [ ] **VS Code, code-server, native window, browser mode**: run `termseq osc1337_annotation` and `osc1337_annotation_hidden`.
  - "annotated text" gets a dotted underline and a hover tooltip.
  - Only the visible one shows an info message.
  - Check tooltip placement and colours in light and dark themes, and with the native app's theme.
- [ ] **VS Code**: a hidden tab with `retainContextWhenHidden: false` gets its annotations back when shown again.
- [ ] **macOS and Windows**.

## Step 10: docs

- [ ] Read app/README.md, extension/README.md and docs/protocol.md for tone and accuracy.
- [ ] Run the `gty` examples in a real window, on Windows and macOS, and over SSH. Include `gty set colors.background '"#101010"'`.
- [ ] Decide whether `codeGty.sendText` should be listed in package.json (D-10-3).
- [ ] Run termseq in real terminals and add gty's results to the termseq results block. That is not this plan's to change (§14.9).
- [ ] Repo-root README.md has broken links to PLAN.md and PLAN-redo.md, and names `codeGty.engine`. These were there before this run.
