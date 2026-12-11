# Sidecar protocol (version 2)

The sidecar runs in one of two modes. With `codeGty.persistentSessions` off, the extension host starts `gty-sidecar` with no arguments and talks to it over stdin and stdout. stderr is free-form log text. When stdin closes, the sidecar sends SIGHUP to every session's process group, sends SIGKILL to any group still alive after one second, and exits. With persistent sessions (the default), one daemon per user serves every window; see [Daemon](#daemon).

## Framing

```
u32 LE length | u8 kind | u32 LE session | payload
```

`length` counts kind, session and payload, so it is at least 5. Frames over 16 MiB are a protocol error. Session 0 is for frames that do not belong to a session.

## Frames

| Kind | Name | Direction | Payload |
| --- | --- | --- | --- |
| 1 | `hello` | sidecar to host | JSON `{protocol, build, pid, os}`, always the first frame |
| 2 | `spawn` | host to sidecar | JSON `{command, args, env, cwd?, cols, rows, width?, height?, window?, replayLimit?}` |
| 12 | `spawned` | sidecar to host | JSON `{pid}` |
| 3 | `input` | host to sidecar | raw bytes for the PTY |
| 15 | `decode` | host to sidecar | Binary: `u32 request id, u8 kind (0 image file, 1 sixel DCS body), u8 flags (bit 0: sixel transparent), u8[4] background RGBA, data`. Decoded on a worker thread (at most 4 at once) with size limits; panics are caught. |
| 16 | `decoded` | sidecar to host | Binary: `u32 request id, u8 status`; on success `u32 width, u32 height, u32 frames`, then per frame `u32 delay ms, u32 length, zlib-compressed RGBA`; on failure a UTF-8 message. |
| 4 | `resize` | host to sidecar | JSON `{cols, rows, width?, height?}` (`width` and `height`: the text area in pixels, reported through `TIOCGWINSZ`; 0 when unknown) |
| 5 | `output` | sidecar to host | raw PTY bytes |
| 6 | `ack` | host to sidecar | `u32 LE` count of output bytes drawn |
| 9 | `attach` | host to sidecar | empty; asks for a replay |
| 10 | `replay` | sidecar to host | `u8 truncated` followed by the replay bytes |
| 7 | `kill` | host to sidecar | empty |
| 8 | `exit` | sidecar to host | JSON `{code, signal}` |
| 13 | `query_process` | host to sidecar | empty |
| 14 | `process_info` | sidecar to host | JSON `{name, busy}`; also pushed whenever the foreground process changes (Unix) |
| 11 | `error` | sidecar to host | JSON `{message}` |
| 17 | `auth` | host to daemon | the token from the state file; must be the first frame on a daemon connection |
| 18 | `list` | host to daemon | empty |
| 19 | `sessions` | daemon to host | JSON array of `{id, pid, exited, attached, mine, cols, rows, created (ms since epoch), meta}` |
| 20 | `claim` | host to daemon | empty; takes the session over |
| 21 | `claimed` | daemon to host | `u32 LE json length`, JSON `{cols, rows, pid, exact, exited, meta}`, then the data: a libghostty-vt snapshot when `exact`, else the recent raw output |
| 22 | `detached` | daemon to host | JSON `{reason}`; another window claimed the session |
| 23 | `checkpoint` | host to daemon | `u64 LE stream position`, `u32 LE meta length`, JSON meta, libghostty-vt snapshot |

`env` is the child's complete environment: the sidecar does not pass on its own.

## Flow control

Each session has a window (`codeGty.flowControlWindow`, default 256 KiB). The reader thread stops reading the PTY while unacknowledged output is at or above the window, so the overshoot is at most one 64 KiB read. Output first goes through the host's libghostty-vt engine, which forwards the same bytes to the webview. The webview acks each chunk once its mirror engine has parsed it, and the host passes the credit on. Parsing, not drawing, is the cost the window has to bound, and drawing pauses in hidden tabs. When no webview can draw (not ready, or hidden without `retainContextWhenHidden`), the host acks on its behalf and the next webview starts from a snapshot of the host engine. Bytes the host injects itself (notices, Clear) carry no credit.

## Coalescing

The single stdout thread merges output that arrives within 4 ms (up to 128 KiB) into one frame per session. Control frames flush pending output first, so frame order always matches event order.

## Replay

Each session keeps the last `replayLimit` bytes (default 2 MiB). `attach` snapshots the buffer under the same lock the reader uses to queue output. Every `output` frame queued before the snapshot is therefore also in the replay, and the host drops `output` frames between sending `attach` and receiving `replay`. `attach` resets the session's credit to the replay size.

## Daemon

`gty-sidecar --server <dir> --vt <ghostty-vt.wasm>` keeps sessions alive when windows reload or close, so the next window (or any other window of the same user) can reattach to them, like tmux.

- **Finding it.** `<dir>` is `$XDG_RUNTIME_DIR/code-gty`, else `$TMPDIR/code-gty-<uid>`, or `%LOCALAPPDATA%\code-gty` on Windows; it is created with mode 0700. The daemon writes `daemon-v2.json` there (mode 0600): `{pid, protocol, build, token, socket}` on Unix (a socket in the same directory, mode 0600) or `{..., port}` on Windows (a loopback TCP port, with an exclusive lock file so only one daemon runs). A host that finds no live daemon starts one detached from itself, with its log in `<dir>/sidecar.log`.
- **Authentication.** The first frame on a connection must be `auth` with the token, compared in constant time. Anything else closes the connection without a `hello`. Only the user can read the state file, so only they can connect.
- **Ownership.** A session belongs to the window that spawned or last claimed it. Output goes only to the owner. When the owner disconnects, the session is detached: the daemon goes on reading the PTY and feeds the output into its own libghostty-vt engine (the same WASM module, run with wasmi on a thread of its own), so the screen stays current. `claim` from another window moves the session; the previous owner gets `detached`, and its tab says the terminal moved.
- **Checkpoints.** The owner sends `checkpoint` about a second after output settles, and at least every 30 s while it does not. The stream position is the count of output bytes its engine consumed since it got the session. The daemon keeps the snapshot and the output after that position (up to 32 MiB; past that it gives up on an exact restore). On detach, its engine restores the snapshot and replays the rest, so `claimed` returns an exact snapshot. Without a checkpoint, `claimed` carries the recent raw output instead (`exact: false`).
- **Lifetime.** Sessions stay until their process exits and the exit is collected by a claim, or until `kill`. A detached session whose process exits keeps its exit status for the next claim. The daemon exits once no client has been connected and no session has been running for 60 s.

## Control channel: `Gty.Ctl=`

The `gty` command (and any program) reads and changes the terminal's settings through the terminal itself, not through the frames above, so it works over SSH, in containers and in code-server. `Gty.` is gty's namespace in OSC 1337 (other terminals ignore an unknown key); `Gty.Ctl` is the first channel.

```
request: OSC 1337 ; Gty.Ctl=<base64 of JSON> ST
reply:   OSC 1337 ; Gty.Ctl=<base64 of JSON> ST        (ended as the request was: ST or BEL)
```

Requests are at most 1 MiB. They are handled in the host engine, in stream order, and the reply is written to the PTY before any later reply (such as DA1's). A request that returns a Promise (a profile switch, a save) holds the later output until it is answered, at most 15 s. Terminals other than gty do not answer, which is how the `gty` command tells them apart: it sends DA1 after its requests and treats DA1 with no `Gty.Ctl=` reply as "not a gty terminal" (exit 3).

### Envelope

Request: `{"v":1,"id":"<1-128 chars>","op":"<op>", ...fields}`. Reply: the same `id`, and either `{"ok":true, ...results}` or `{"ok":false,"error":"<code>","message":"<text, at most 500 chars>"}`. A request with no readable `id` is logged and gets no reply. A bad `v`, a missing or unknown `op`, or a handler that fails gets `badValue`.

### Ops

| op | fields | result |
| --- | --- | --- |
| `hello` | | `{version, ui: "vscode" \| "code-server" \| "app" \| "browser", os: "linux" \| "mac" \| "windows", persist: ["user","workspace"] \| ["file"], keys: [{short, key}]}` |
| `get` | `key?` | `{key, short, value, layer}` with `layer` one of `override`, `profile`, `settings`, `default` (per colour for `colors.<name>`); without `key`, `{values: [...]}` for every key. Readable: the 16 keys a tab may change, and read-only `osc52`, `notifications`, `images`, `progress`, `programSettings`, `settingsProfile`. Any other key is `notAllowed` or `unknownKey`: a reply goes to the program in the foreground, so settings such as `codeGty.env` are never read back |
| `set` | `key, value, persist?, proof?` | changes the tab's override; with `persist`, also saves (below) |
| `unset` | `key` or `all: true`, `persist?`, `proof?` | removes the override (`all`: every override, keeps the profile, `{all: true, removed: n}`). `all` with `persist` is `badValue` |
| `font` | `family?, size?, step?, persist?, proof?` | like `set` on `font` and `size`; `size` with `step` is `badValue`; `step` is at most 66 either way, and the size stays within 6 to 72; no fields reads `{family, size, familyLayer, sizeLayer}` |
| `profile` | `spec?, persist?, proof?` | no `spec`: `{spec, names}`; `spec` (empty clears): `{spec, ignored: [...]}`, the keys of the profile that are not appearance keys (at most 32, 64 chars each, then `ignoredMore`) |
| `challenge` | | `{challenge, ttlMs}`: 16 random bytes, base64, for one signed request in this tab |

The keys a tab may change (short names for the CLI, otherwise the full setting): `font` (`codeGty.fontFamily`), `size` (`codeGty.fontSize`), `colors` and `highlightCursorLine` (`codeGty.*`), and `terminal.integrated.` `lineHeight`, `letterSpacing`, `fontWeight`, `fontWeightBold`, `cursorStyle`, `cursorBlinking`, `cursorWidth`, `drawBoldTextInBrightColors`, `minimumContrastRatio`, `customGlyphs`, `scrollback`, and `enableBell` (short name `bell`). `colors.<name>` addresses one colour. Values outside a key's range are refused (`badValue`), not clamped.

A profile spec is `<name>`, `NAME:<name>`, `SETTINGS_PATH:<path>`, `SETTINGS_PTR:<path>:<pointer>`, or `SETTINGS_INLINE:<base64 JSON>`.

### Errors

`unknownKey`, `notAllowed` (a known setting a tab may not change), `badValue`, `denied` (`codeGty.programSettings` refuses it; checked first), `notTrusted` (a save with no valid proof), `noPersist` (this UI cannot save to that scope), `badSettingsFile`, `profileNotFound`, `unsupportedSpec`. A refused or failed save still applies the change to the tab: the reply has `applied: "tab"`, and for `notTrusted` a `reason`: `notSigned`, `unknownChallenge`, `usedChallenge`, `expiredChallenge`, `otherTab`, `wrongMac`, `noLocalSecret` or `noToken`. A successful save replies `{saved: [keys], scope: "user" \| "workspace" \| "file", shadowedBy?: "profile"}`.

### Challenge and proof

A save (`persist` set) carries `proof: {kind: "local" | "token", challenge, mac}`. The sender first sends `challenge`, then signs the request:

```
mac = HMAC-SHA256(key, "gty-ctl-v1\n" + kind + "\n" + challenge + "\n" + canonical JSON of the request without proof)
```

`key` is the local secret (`ctl-v1.key`: 32 random bytes in the daemon's per-user directory, created with mode 0600 by whichever of the daemon, the app or the extension host starts first) for `kind: "local"`, or the UTF-8 bytes of the session's `GTY_CTL_TOKEN` (32 hex characters) for `kind: "token"`. Canonical JSON has sorted keys and no spaces, and numbers as ECMAScript prints them. A challenge belongs to one tab, lasts 10 s, and is used up by the first request that names it (or any request at all: it is consumed before the request is checked). A tab keeps at most 8; a ninth evicts the oldest. The checks, in order: request errors; `codeGty.programSettings` (`tab` and `off` refuse with `denied`); the proof; then the save. `unset` with `all` and `persist` is a request error. The MAC is compared in constant time. The tab's own timer decides expiry, so clocks need not agree.

## Page and program messages (native app)

The page in the native window talks to the program showing it through `window.ipc` (the app) or a WebSocket at `/ipc` (browser mode). Requests with an `id` get `FromRust { type: "reply", id, value }`.

| Message (page to program) | Reply `value` | Notes |
| --- | --- | --- |
| `title`, `open`, `clipboardWrite`, `clipboardRead` (id), `notify`, `log`, `quit`, `session` | | as before |
| `readText {id, path}` | `{text}` or `{error}` | a settings profile file; absolute path, regular file, up to 1 MiB, UTF-8; 10 s timeout |
| `settingsUpdate {id, key, value?}` | `{ok: true, settings}` (the file now) or `{error}` | sets one key of `settings.json`, or removes it when there is no `value`. Written atomically in key order, 2-space indentation, symlinks followed; refused if the file is not a JSON object |
| `verifyLocalMac {id, message, mac}` | `{ok: boolean}` or `{error}` (no secret) | checks a `kind: "local"` proof with `ctl-v1.key`; the page never holds the secret |
| `saveFile {id, name, data}` | `{path}` or `{error}` | a file a program offered, `data` base64, up to 16 MiB. Saved to the Downloads folder (`$XDG_DOWNLOAD_DIR`, else `~/Downloads`) as a name not yet there. The app only: browser mode downloads in the page, with no message |
| `attention {kind}` | | `critical`, `informational` or `none`: the window asks for attention until focused, once, or stops. The app only: browser mode blinks the page title |

| Message (program to page) | |
| --- | --- |
| `settings {settings}` | `settings.json` changed (checked about once a second, hand edits included): the page replaces its settings and applies them |

In the extension, the page's messages from the host also grow: `resize` may carry `dpr` (the device pixel ratio, for `ReportCellSize`), and `annotations {add?, remove?}` carries annotations to draw (the page tracks their positions itself). The CLI is `gty-sidecar ctl <words>` (also in the app and browser-mode programs); it never uses the daemon socket.
