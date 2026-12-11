# Decisions: OSC 1337, OSC 50 and `gty` terminal control

Every decision made while building [PLAN-osc1337-osc50-control.md](PLAN-osc1337-osc50-control.md) with no human in the loop (§14.7). Set `review:` to `accepted` or `changed` as you go through them.


### D-0-1: Resume a pre-flight that left no §15 record
- step / attempt / by: pre-flight / 1 / orchestrator (opus, medium)
- plan reference: §14.2, §14.7 (Resuming)
- decision: An earlier session had created `osc-control-run/baseline/before.txt` but written nothing in §15. Pre-flight was run again from the start; `before.txt` was kept (it matches the current tree).
- alternatives considered: treat the old file as a completed pre-flight.
- why: §15 is the state, and it showed nothing started; a pre-flight with no baseline result cannot be trusted.
- files: docs/plans/osc-control-run/baseline/
- review: open

### D-0-2: Gate runner
- step / attempt / by: pre-flight / 1 / orchestrator (opus, medium)
- plan reference: §14.4
- decision: Gates are run by one orchestrator script (kept outside the repo, in the session scratchpad) that runs exactly the §14.4 command for each gate and logs its full output; `gate.txt` in each step's run directory records the command, result, duration and, on failure, the last 200 lines.
- alternatives considered: running each command by hand.
- why: the same command text for every attempt, so results are comparable.
- files: none in the repo
- review: open

### D-0-3: Stop with BLOCKED (baseline): G-ts fails on HEAD
- step / attempt / by: pre-flight / 1 / orchestrator (opus, medium)
- plan reference: §14.2.3, §14.4 (G-ts)
- decision: The run stops before step 1. G-ts's `npm run build` is a development build (no `NODE_ENV=production`, so not minified); `scripts/build.mjs` checks the 200,000-byte webview budget on every build, and the dev `webview.js` is 222,263 bytes. Typecheck and lint pass; unit tests were not reached. `NODE_ENV=production node scripts/build.mjs` gives 124,389 bytes and passes. Docker builds set `NODE_ENV=production`, which is why CI does not see this. G-rs and G-docker-unit pass.
- alternatives considered: (a) run G-ts with `NODE_ENV=production`; (b) have an agent move the budget check to production builds only; (c) ignore the build step's exit code.
- why: §14.2.3 says a failing baseline stops the run, and the orchestrator may not change product code (b) or quietly redefine a gate (a, c). The fix is a one-line choice for a person: either change the G-ts command in §14.4 to `npm run build -- --production` (or `NODE_ENV=production npm run build`), or make `build.mjs` check the budget only when `production` is true. Then rerun the same prompt; pre-flight restarts.
- files: docs/plans/osc-control-run/baseline/gate.txt
- review: open

### D-0-4: Webview budget raised to 250,000 bytes (by the user)
- step / attempt / by: pre-flight / 2 / the user (applied by the orchestrator)
- plan reference: §14.2.3, D-0-3
- decision: `WEBVIEW_BUDGET` in `extension/scripts/build.mjs` goes from 200,000 to 250,000 bytes, so the dev build (222,263 bytes at HEAD) passes G-ts. The G-ts command in §14.4 is unchanged. This is the only product change made outside a step agent; it is in the tree as an uncommitted change and is not part of any step's patch.
- alternatives considered: the two options in D-0-3.
- why: the user's instruction. Note: the budget now also limits the dev bundle, so steps that add page code (3, 5, 8, 9) have about 28 KB of dev-build headroom; if a step exceeds it, that step's gate fails and the usual §14.6 rules apply.
- files: extension/scripts/build.mjs
- review: open

### D-1-1: Layer lookup by presence, not `??`
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.1
- decision: A key present in a layer wins even when its value is `null`.
- alternatives considered: `??` as the formula is written.
- why: `codeGty.fontFamily`/`fontSize` accept `null` as a real value (§14.6 rule 2: smaller and correct).
- files: extension/src/core/control.ts
- review: open

### D-1-2: Value limits live in control.ts; config.ts imports them
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §10.1 (reusing clamps)
- decision: `LIMITS`, `clamp`, `isFontWeightString` are exported from control.ts and used by buildWebviewConfig, with unchanged values.
- alternatives considered: Export them from config.ts.
- why: config.ts already imports `layeredReader` from control.ts; this avoids a runtime import cycle.
- files: extension/src/core/control.ts, extension/src/core/config.ts
- review: open

### D-1-3: Out-of-range values are refused, not clamped
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.2, §7
- decision: `checkValue` returns `badValue` naming the range; buildWebviewConfig still clamps every layer.
- alternatives considered: Clamp silently.
- why: The CLI can report the error (rules 2, 3).
- files: extension/src/core/control.ts
- review: open

### D-1-4: `size` range 6..72
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §5.7
- decision: `size` overrides are limited to 6..72; buildWebviewConfig still does not clamp fontSize from settings (existing behaviour).
- alternatives considered: No limit; or add a clamp to buildWebviewConfig.
- why: §5.7 gives the range; changing settings behaviour is out of scope.
- files: extension/src/core/control.ts
- review: open

### D-1-5: Valid values per key
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.2
- decision: fontFamily: string ≤1024 chars with no control characters, or null. fontWeight: `normal|bold|[1-9]00` or a number 1–1000. cursorStyle: `block|line|underline`. Booleans strict. cursorWidth and scrollback integers. Colours: background, foreground, cursor, cursorAccent, selectionBackground, selectionForeground and the 16 ANSI names (`ANSI_KEYS`), values accepted by `normalizeColor`, ≤64 chars.
- alternatives considered: Looser checks.
- why: The same forms the page accepts (rules 1, 2).
- files: extension/src/core/control.ts
- review: open

### D-1-6: `unknownKey` vs `notAllowed`
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §7
- decision: A name under `codeGty.`, `terminal.integrated.`, `editor.` or `gty.` that is not in the list gives `notAllowed`; anything else `unknownKey`; an unknown colour gives `unknownKey`.
- alternatives considered: Always `notAllowed`.
- why: The plan does not say how to tell them apart.
- files: extension/src/core/control.ts
- review: open

### D-1-7: `set colors {…}` replaces the tab's colour overrides
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.1
- decision: `set colors {…}` replaces them; `unset colors.X` removes one colour, and the key goes when none are left. The cross-layer per-colour merge still applies.
- alternatives considered: Merge into the existing colour overrides.
- why: `set` semantics.
- files: extension/src/core/control.ts
- review: open

### D-1-8: Spec error codes
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §6.2, §7
- decision: Malformed spec (relative or `~` path, missing/bad pointer, inline not base64 UTF-8 / JSON / object, inline >1 MiB) → `badValue`; other prefixes → `unsupportedSpec`; undefined name (also non-objects, inherited names like `toString`/`__proto__`, empty `NAME:`) → `profileNotFound`; unreadable file, not JSONC, >1 MiB, nothing at the pointer, not an object → `badSettingsFile`.
- alternatives considered: Other mappings.
- why: The plan lists the codes but not the mapping.
- files: extension/src/core/control.ts
- review: open

### D-1-9: `%3A` decoding in pointers
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §6.2
- decision: Only `%3A`/`%3a` is decoded, before RFC 6901 `~1`/`~0` unescaping; other `%` stay literal (a key literally containing `%3A` cannot be addressed).
- alternatives considered: Full percent-decoding.
- why: Smallest form of what the plan says.
- files: extension/src/core/control.ts
- review: open

### D-1-10: Absolute path forms
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §6.2
- decision: POSIX, `X:\`/`X:/` and UNC `\\server\share\` are accepted on every OS; `C:x`, `~` and relative paths are refused.
- alternatives considered: Per-OS checks.
- why: The reading host decides later.
- files: extension/src/core/control.ts
- review: open

### D-1-11: `SETTINGS_INLINE` is parsed as JSONC
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §6.2, D8
- decision: Inline contents are parsed as JSONC, not strict JSON.
- alternatives considered: Strict JSON.
- why: The CLI sends file contents, which may be JSONC.
- files: extension/src/core/control.ts
- review: open

### D-1-12: JSONC parser
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §6.2
- decision: `//` and `/* */` comments, trailing commas after a value only (`[,]` and `,,` stay errors), BOM; comments replaced by spaces so JSON.parse error positions match. No dependency.
- alternatives considered: A JSONC library.
- why: No new dependency (§14.4).
- files: extension/src/core/control.ts
- review: open

### D-1-13: Session settings state and checkpoint shape
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.1, §10.4
- decision: `overrides` by full key; `profile: {spec, values}` stored resolved (a reload needs no file read); `startProfile: {spec, values}` for the RIS rule. Checkpoint meta adds `overrides` (omitted when empty), `profile`, `startProfile`; checked again on claim. An old meta without them means no profile and no overrides.
- alternatives considered: For a missing `startProfile`, resolve the current `codeGty.settingsProfile`.
- why: Such a tab really started with none.
- files: extension/src/core/session.ts, extension/src/core/sidecarClient.ts
- review: open

### D-1-14: Start profile resolved at spawn
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.1, §6.3
- decision: A new session resolves `codeGty.settingsProfile` before creating its engine (so its scrollback applies), then pushes config if one is active. An unresolvable start spec logs a warning and uses settings. The settings are declared in package.json in step 5; VS Code returns undeclared values anyway.
- alternatives considered: Resolve after the engine starts.
- why: Scrollback must be known when the engine is created.
- files: extension/src/core/session.ts
- review: open

### D-1-15: File specs fail until step 5
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §10.5
- decision: `Platform.readText` is not added yet (needs native ipc, step 5). `resolveProfileSpec` takes an optional `readText`; without one it returns `badSettingsFile` "settings files cannot be read here". The session passes none yet.
- alternatives considered: Add `readText` now.
- why: Scope.
- files: extension/src/core/control.ts
- review: open

### D-1-16: RIS applies config after the write
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.1
- decision: The `reset` effect changes state synchronously; `pushConfig` and the checkpoint run in a `queueMicrotask`, because the effect runs inside libghostty-vt's write (where `setScrollback` must not be called). Nothing is done when there is nothing to reset, so `tput reset` does not resend config.
- alternatives considered: Push config inside the effect.
- why: Re-entrancy into the engine.
- files: extension/src/core/session.ts
- review: open

### D-1-17: Session API names
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §10.4
- decision: `setOverride`, `unsetOverride`, `clearOverrides`, `switchProfile`, `settingsProfile`, `settingsOverrides`, `config`: the entry points for steps 3, 5 and 6. The profile in the title is left to step 5.
- alternatives considered: —
- why: The plan leaves names open.
- files: extension/src/core/session.ts
- review: open

### D-1-18: Pre-existing bug found, not fixed: `codeGty.fontFamily: null`
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.1, D1
- decision: buildWebviewConfig reads `codeGty.fontFamily` with `read(...) ?? fallback`, turning `null` into `undefined`, so a `null` (documented "follow terminal.integrated.fontFamily") gives the bundled font instead, in settings and now equally in layers. The layer test asserts "same as null in settings". Suggested fix: read the raw value for that check.
- alternatives considered: Fix it now.
- why: Out of this step's scope; a behaviour change to settings.
- files: extension/src/core/config.ts
- review: open

### D-1-19: Open point for step 5: what Reset Terminal Settings resets to
- step / attempt / by: 1 / 1 / step agent (opus, high)
- plan reference: §4.1 vs §6.3
- decision: §4.1 says Reset Terminal Settings does the same as RIS (back to the start profile); the §6.3 table says it "clears profile and overrides". Not settled here: RIS uses the start profile, as §4.1 says.
- alternatives considered: —
- why: Belongs to step 5.
- files: —
- review: open

### D-1-20: Fact 2 is only half true: libghostty-vt consumes OSC 1337
- step / attempt / by: 1 / 1 / step agent (opus, high), recorded by the orchestrator
- plan reference: §2 fact 2, §14.6 (fact 2 fallback)
- decision: OSC 50 in every form reaches `unknownSequence`. Every `1337;…` body is consumed silently by libghostty-vt (only the no-`;` form `1337SetProfile=` reaches `unknownSequence`); `CurrentDir=` already fires `pwdChanged` and `Copy=:` already fires `clipboardWrite` under the `osc52` policy. The §14.6 fallback applies: step 2 classifies OSC 1337 in HostEngine's `atOsc` branch before libghostty-vt sees it. Step 4 is told that CurrentDir and Copy already work through the existing effects. Pinned in controlFacts.test.ts.
- alternatives considered: —
- why: §14.6 table, first row.
- files: extension/test/unit/controlFacts.test.ts
- review: open

### D-1-21: Tracked rows exist, so step 9 runs
- step / attempt / by: 1 / 1 / step agent (opus, high), recorded by the orchestrator
- plan reference: §5.3, §5.6, §14.3 row 9, §14.6
- decision: libghostty-vt's wasm exports tracked grid references (`ghostty_terminal_grid_ref_track`, `ghostty_tracked_grid_ref_point`, `_has_value`, `_set`, `_snapshot`, `_free`), not yet wrapped in vt/*.ts. They follow text into history and survive resize, go empty when the row is erased, and are not part of engine snapshots (host and mirror keep their own; checkpoints do not carry them). Prompt navigation uses only OSC 133 row flags, so `SetMark` needs its own list of tracked refs. Step 9 is therefore not `SKIPPED (fact)`.
- alternatives considered: the §14.6 fallback (prompt-style mark; step 9 skipped).
- why: the fact was checked and holds.
- files: —
- review: open

### D-1-22: RIS fires `reset`; DECSTR does not
- step / attempt / by: 1 / 1 / step agent (opus, high), recorded by the orchestrator
- plan reference: §4.1
- decision: Confirmed as the plan assumes (also from the alternate screen); pinned in controlFacts.test.ts.
- alternatives considered: —
- why: checked.
- files: extension/test/unit/controlFacts.test.ts
- review: open

### D-1-23: Tracked build output `app/assets/app.js(.map)` changes with every build
- step / attempt / by: 1 / 1 / orchestrator (opus, medium)
- plan reference: §14.2.1, §14.7
- decision: `npm run build` (part of G-ts) rewrites `app/assets/app.js` and `app.js.map`, which are tracked. They are accepted as build output of each step and left out of the step patches (they are regenerated from the sources).
- alternatives considered: treating them as changes to review.
- why: generated files; the sources are in the patches.
- files: app/assets/app.js, app/assets/app.js.map
- review: open

### D-2-1: How a classified sequence is consumed
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §10.3, D-1-20, §14.6 row 1
- decision: Classified commands are taken out of the stream with CAN written to both engines, as the image path does, and their bytes acknowledged through `dropped`. Consumed: the §5.1 replies, UnicodeVersion/ShellIntegrationVersion, the §5.2–§5.6 keys plus `Gty.Ctl`, and every OSC 50 form. CurrentDir, Copy, images and unknown keys go to libghostty-vt as today.
- alternatives considered: Let libghostty-vt drop OSC 1337 after acting, as with ConEmu (OSC 50 would still need CAN).
- why: One mechanism; the plan says the original is consumed; classifiers run first.
- files: extension/src/engine/hostEngine.ts, extension/src/engine/iterm.ts
- review: open

### D-2-2: Commands no step implements yet are consumed and sent to a stub
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §10.3
- decision: They go to `EngineHost.control(cmd)`; the session's `control()` is an empty stub for steps 3–6. The stream does not wait for a Promise from `control`; a rejection goes to `host.error`.
- alternatives considered: Pass them through without `control`; pause the stream like a clipboard read.
- why: The plan says consume; smallest. Steps 5–7 can add waiting.
- files: extension/src/core/session.ts
- review: open

### D-2-3: Visible change: OSC 50 no longer reaches `unknownSequence`
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §10.3
- decision: Every OSC 50 form, including set forms (no effect until step 3), no longer reaches `unknownSequence` or the api.ts event for other extensions.
- alternatives considered: Report the forms not yet implemented.
- why: The plan says consume.
- files: extension/src/engine/hostEngine.ts
- review: open

### D-2-4: Hold-back limits
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §10.2
- decision: Same shape as classifyConEmu: 'incomplete' only while the bytes could still become a known command; a command counts only when it ends in BEL or ST; CAN, SUB or another ESC gives 'other'. Unknown keys are given up as soon as no known key starts with them. MAX_ITERM_COMMAND 1 MiB, MAX_OSC50 4 KiB; past them the bytes go to libghostty-vt. The existing 1 MiB MAX_HELD_OSC still applies. Note for step 6: an inline `Gty.Ctl` profile may need more than 1 MiB.
- alternatives considered: Other limits.
- why: The classifyConEmu rule (§10.2).
- files: extension/src/engine/iterm.ts, extension/src/engine/osc50.ts
- review: open

### D-2-5: Full OSC 50 parser now, effects in step 3
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §5.7, §10.2
- decision: `parseOsc50` returns query, font (`xft:` stripped case-insensitively, `:size=` parsed), step (n up to 3 digits, default 1), default (`#`, `#0`), entry, konsole, or invalid (unknown `#…`). Konsole form when the first segment's key is a Konsole key; unknown later keys dropped. Only `?` has an effect in this step.
- alternatives considered: Parse only `?` now.
- why: §10.2 asks for one parser; it is unit-tested.
- files: extension/src/engine/osc50.ts
- review: open

### D-2-6: ReportCellSize number format
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §5.1, fact 12
- decision: Height and width in CSS pixels (device / dpr) with 2 decimals; scale with 1 decimal, or 2 when needed (1.25). E.g. `ReportCellSize=9.00;4.50;2.0`.
- alternatives considered: Shortest form (`9;4.5;2`).
- why: Matches iTerm2's documented example `17.50;8.00;2.0`.
- files: extension/src/engine/iterm.ts
- review: open

### D-2-7: Harness metrics read as device pixels
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §14.5
- decision: "9×18 px, dpr 2" is read as the page's `resize` fields (cellWidth 9, cellHeight 18 in device pixels) plus dpr 2, so the reply is `9.00;4.50;2.0`. control.test.ts uses 18×36 at dpr 2 (`18.00;9.00;2.0`), covering the other reading.
- alternatives considered: 9×18 CSS pixels.
- why: The `resize` message is in device pixels everywhere else.
- files: extension/test/conformance/termseq.test.ts
- review: open

### D-2-8: `dpr` in `resize` is optional
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §10.6
- decision: Absent means 1 (older pages keep working); a present value not finite in (0, 16] rejects the message.
- alternatives considered: Required field.
- why: Compatibility; strict like the other checks.
- files: extension/src/shared/messages.ts
- review: open

### D-2-9: Capabilities string; deviation `Sc7`
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §5.1, fact 10, §14.6
- decision: `T3`, `Cw` (osc52 ≠ off), `Lr M Sc7 U B F Gs Go Sy H`, `No` (notifications ≠ off), `Sx`, `P` (progress on), in order, no spaces. In the reply `Sx` follows actual sixel decoding (as DA1's `4`); `TERM_FEATURES` uses `codeGty.images`. Without a `features` host, notifications and progress are not claimed. Deviation: `Sc7` for the plan's bare `Sc`, because iTerm2's feature-reporting page defines Sc as a bitmask (1: modes 1–4, 2: 5–6, 4: mode 0).
- alternatives considered: The plan's `Sc` as written (the §14.6 fallback).
- why: The to-confirm item was checked against iTerm2's page, so the fallback does not apply; a bare `Sc` would read as a boolean.
- files: extension/src/engine/iterm.ts
- review: open

### D-2-10: TERM_FEATURES set before user env patches
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §10.9, §10.12
- decision: Built by a shared `featureFlags`/`featureString`, set in `buildEnvironment` before the user's env patches; replaces any inherited value; `codeGty.env` or `terminal.integrated.env` can still override or remove it.
- alternatives considered: Leave an inherited value.
- why: An inherited value would describe another terminal.
- files: extension/src/env.ts, extension/src/terminalConfig.ts, extension/native/launch.ts
- review: open

### D-2-11: ReportVariable names and values
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §5.1, §14.6
- decision: A leading `session.` is stripped (both forms work). `columns`/`rows` from the engine; `name` is the tab title without the progress badge; `path` the cwd; `profileName` the spec; `termid` the sidecar session id in decimal (iTerm2's `w0t0p0:UUID` not copied). `hostname`, `username`, `user.<x>` empty until step 4. Every other name, and names over 256 chars or with control characters, get an empty value. The reply is always sent.
- alternatives considered: iTerm2's termid form.
- why: The plan does not define termid; smallest.
- files: extension/src/core/session.ts, extension/src/engine/iterm.ts
- review: open

### D-2-12: OSC 50 `?` reply
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §5.7
- decision: `50;<fontFamily>:size=<fontSize>` from `config()` (all layers), with C0 and C1 controls removed so the family cannot end the reply. Without a `font` host the query gets no reply but is still consumed.
- alternatives considered: —
- why: Safer (§9).
- files: extension/src/core/session.ts, extension/src/engine/hostEngine.ts
- review: open

### D-2-13: Harness shape
- step / attempt / by: 2 / 1 / step agent (opus, high)
- plan reference: §14.5
- decision: The session's own code runs with a real SidecarClient, a page that acknowledges output, and recorded PTY writes. The expected file is a flat JSON map id → result, run in file order. The summary comes from the last `summary` block of termseq's `--log`, SGR stripped. Command `python3 termseq.py -m exec -u --log <tmp> <ids>` from the repo root. Skipped unless GTY_TERMSEQ=1, or when python3, termseq.py or the sidecar is missing. Docker's test-conformance image has no termseq.py, so the harness is local-only (§14.6 fallback).
- alternatives considered: —
- why: §14.5.
- files: extension/test/conformance/termseq.test.ts, extension/test/conformance/realSession.ts, extension/test/conformance/termseq-expected.json
- review: open

### D-3-1: Translations injected at the exact stream position
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: D5, §10.3
- decision: A new `HostEngine.injectNow()` writes the translation right after the original is consumed, called from the session's `control()`; falls back to the queued `inject()` if the engine is not at ground.
- alternatives considered: `inject()`, which queues until the chunk ends, so later output would come first.
- why: "In place of the original"; the order is tested.
- files: extension/src/engine/hostEngine.ts, extension/src/core/session.ts
- review: open

### D-3-2: Translations built in the session, not HostEngine
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: D5, §10.3
- decision: The session's `control()` builds them, because `cursorBlinking`, `i:N` and the current shape come from the session and engine state.
- alternatives considered: Translate inside HostEngine.
- why: The inputs live in the session.
- files: extension/src/core/session.ts, extension/src/engine/translate.ts
- review: open

### D-3-3: Injected colour OSCs end with ST, as `rgb:rr/gg/bb`
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: D5
- decision: Always ST.
- alternatives considered: Copy the original's terminator.
- why: Injected bytes go only to the engines.
- files: extension/src/engine/translate.ts
- review: open

### D-3-4: Colour value forms
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.2
- decision: `RGB` doubles each digit (`f80` → `ff8800`); prefixes `srgb:`, `rgb:`, `p3:`, `cs:srgb:` and an optional `#` accepted, colour space dropped; `i:N` reads the engine's current palette; no `default` form except `tab=default`.
- alternatives considered: Stricter parsing.
- why: The plan does not say how `RGB` or `cs:` are spelled; closest to iTerm2/CSS (§14.6 rule 3).
- files: extension/src/engine/translate.ts
- review: open

### D-3-5: Current shape for BlinkingCursorEnabled comes from the engine
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.7
- decision: Read from a short-lived `RenderState` on the host engine, so a shape a program set with DECSCUSR counts (hollow counts as block).
- alternatives considered: Track the last shape in the session.
- why: That would miss program-set shapes.
- files: extension/src/core/session.ts
- review: open

### D-3-6: CursorShape blinking uses the effective config
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.2
- decision: `config().cursorBlink`, so overrides count.
- alternatives considered: Settings only.
- why: D1 layers.
- files: extension/src/core/session.ts
- review: open

### D-3-7: Konsole custom cursor colour
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.7
- decision: `UseCustomCursorColor=1` re-applies the last Konsole `CustomCursorColor` and does nothing without one; `CustomCursorColor` applies at once; non-RGB values ignored.
- alternatives considered: Apply only after `UseCustomCursorColor=1`.
- why: Konsole programs usually send both; smaller.
- files: extension/src/core/session.ts
- review: open

### D-3-8: `SetColors=preset=` never reaches a file spec
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.2, §9
- decision: The name is looked up directly (own property only) in `codeGty.settingsProfiles`; only `codeGty.colors` accepted by `profileValues` are applied, as per-colour overrides. Unknown name or no colours: ignored.
- alternatives considered: Resolve through `resolveProfileSpec`.
- why: A sequence must never reach `SETTINGS_PATH:` etc. through `preset=` (§14.6 rule 1).
- files: extension/src/core/session.ts
- review: open

### D-3-9: selbg/selfg/curfg overrides
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.2
- decision: Set `colors.selectionBackground`, `selectionForeground`, `cursorAccent` as `#rrggbb` overrides; nothing saved.
- alternatives considered: —
- why: §5.2.
- files: extension/src/core/session.ts
- review: open

### D-3-10: Deviation: `setTabColor(view, color)`; colour not in the checkpoint
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §10.5, §5.2
- decision: The plan's `Platform.setTabColor(color?)` cannot say which tab, so it takes the view. VS Code sets `panel.iconPath` to a generated SVG dot as a `data:` URI, restores the default icon on `default`. The session re-applies it on rebind; it is not checkpointed, so a window reload loses it.
- alternatives considered: Checkpoint the colour.
- why: Only §4's overrides must survive; smaller.
- files: extension/src/core/platform.ts, extension/src/session.ts, extension/native/platform.ts
- review: open

### D-3-11: OSC 50 set is all or nothing
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.7
- decision: Family and size are checked together; a size outside 6..72 or a family with control characters changes nothing; an empty family with a size sets only the size.
- alternatives considered: Apply the valid part.
- why: Safer and predictable.
- files: extension/src/core/session.ts
- review: open

### D-3-12: `#±n` writes a size override
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.7
- decision: Effective size ± n, clamped to 6..72.
- alternatives considered: —
- why: §5.7.
- files: extension/src/core/session.ts
- review: open

### D-3-13: `#<n>` family form
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.7
- decision: Written as `'<name>', monospace` (the `BUNDLED_FONT` form).
- alternatives considered: Bare name.
- why: Matches how bundled fonts are named elsewhere.
- files: extension/src/core/session.ts
- review: open

### D-3-14: HighlightCursorLine values
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.2
- decision: `yes`/`true`/`1` and `no`/`false`/`0`, case-insensitive; anything else ignored.
- alternatives considered: Only `yes`/`no`.
- why: Lenient in what is accepted, smallest harm.
- files: extension/src/core/session.ts
- review: open

### D-3-15: Cursor-line band drawing
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §5.2
- decision: The row's base fill: background mixed 12% toward the foreground (`CURSOR_LINE_MIX`); cells with their own background draw over it; shown only while the cursor is visible; ignores focus and blink phase.
- alternatives considered: A translucent overlay.
- why: Keeps cell colours exact.
- files: extension/term/renderer.ts
- review: open

### D-3-16: No termseq rows for observed tests
- step / attempt / by: 3 / 1 / step agent (sonnet, medium)
- plan reference: §14.5
- decision: No rows added: `termseq.py -m exec -u` SKIPs every non-automated test ("needs a person") without sending anything, so a row would not check gty. `osc1337_cursorline` is also opt-in (persistent). Effects covered by look.test.ts and lookControl.test.ts. Ignored SetColors keys (bold/link/match/underline/badge) are consumed and do nothing.
- alternatives considered: SKIP rows.
- why: §14.5: observed tests are judged through conformance tests of the effect.
- files: extension/test/conformance/look.test.ts
- review: open

### D-3-17: G-termseq for steps with only observed tests
- step / attempt / by: 3 / 1 / orchestrator (opus, medium)
- plan reference: §14.4 (G-termseq), §14.5
- decision: G-termseq(3) passes when the harness runs and every row in termseq-expected.json matches, even though step 3 adds no rows: its ids are all observed, and observed tests SKIP in `-u` mode. Their effects are gated by the conformance tests (look.test.ts). The same rule applies to steps 4 and 5.
- alternatives considered: failing the gate for want of rows.
- why: §14.5 says the harness cannot judge observed tests, and that the step writes conformance tests of the effect instead.
- files: —
- review: open

### D-4-1: Notification values are base64, with a plain-text fallback
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.4, §14.6 (anything new)
- decision: `title`, `subtitle`, `message` are decoded as base64 UTF-8; if a value is not base64 of valid UTF-8 without controls, it is used as plain text. `image` ignored; subtitle joined to the title with " - ".
- alternatives considered: Plain text only.
- why: termseq (the tested sender) uses base64; a plain word that is also valid base64 would be mis-decoded, judged rare.
- files: extension/src/engine/iterm.ts
- review: open

### D-4-2: SetMark uses the §14.6 fallback: a prompt-style mark
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.3, §14.6, D-1-21
- decision: Inject OSC 133;A at the cursor row in both engines; navigation reads only row flags. Tracked refs (still available for step 9) would need vt/ wrappers, page storage and their own navigation.
- alternatives considered: Tracked refs.
- why: Smallest; the fallback is the plan's.
- files: extension/src/core/session.ts
- review: open

### D-4-3: SetMark side effects and their limits
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.3
- decision: Only `133;A` is written (a later `133;C` would clear the flag). Mid-line: `CR`, `133;A`, `CSI <x+1> G`, so the line is not split; at column 0 or the last column (pending wrap) plain `133;A`. Later text counts as prompt text until the program's next 133;C/A, so `cursorAtPrompt` may read true until then. The semantic-prompt event from injected bytes is muted (`sawPrompt`, status and exit code untouched). Ignored on the alternate screen.
- alternatives considered: —
- why: Differences from a true tracked mark, recorded.
- files: extension/src/core/session.ts
- review: open

### D-4-4: CopyToClipboard collected in HostEngine
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.4, D10
- decision: Raw bytes joined, decoded as UTF-8, `printedText` drops escapes and controls and turns CRLF into LF. Named forms collect nothing; a new start restarts. EndCopy writes only if osc52 ≠ off and the text is not empty. Over 1,048,576 bytes collecting stops with a warning through the new `EngineHost.log`; text is still shown.
- alternatives considered: Collect printed cells from the screen.
- why: The stream path is simpler.
- files: extension/src/engine/hostEngine.ts
- review: open

### D-4-5: RemoteHost syntax and file-link gating
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.3, §9
- decision: Accepts `user@host` or `host`; host `[A-Za-z0-9._:%[\]-]{1,255}`, user ≤128 chars, no controls, whitespace, `/` or `\`; empty clears. File links are refused (info log) when the host is not local; URLs unaffected. Local: equal to the hostname case-insensitively, equal up to the first dot, `localhost`, `127.0.0.1`, `::1`. A platform without `hostname()` treats nothing as local. New optional `Platform.hostname?()`: VS Code `os.hostname()`; native via a new boot JSON `hostname` (Rust `gethostname`, `COMPUTERNAME` on Windows). Not reset by RIS.
- alternatives considered: Gate only on exact match.
- why: Safer by §9.
- files: extension/src/engine/iterm.ts, extension/src/core/session.ts, sidecar/src/native/boot.rs, extension/native/boot.ts
- review: open

### D-4-6: SetUserVar limits and storage
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.3
- decision: Name 1–128 chars, no controls, split at the first `=`; value base64 UTF-8 ≤4096 bytes decoded (length checked first). A 65th name is refused with a log line; existing names can still change. Empty value stored as empty. Event only on change. Stored in a Map. `userVars` and `remoteHost` in checkpoint meta, re-validated on claim.
- alternatives considered: —
- why: §5.3 caps.
- files: extension/src/core/session.ts
- review: open

### D-4-7: api.ts: `onDidChangeUserVar` plus read-only `userVars`
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §10.10
- decision: Added `onDidChangeUserVar` (`{terminal, name, value}`) and, beyond the plan, a read-only `userVars` on `GtyTerminal`; API `version` stays 1.
- alternatives considered: Event only.
- why: Lets a listener read current state; small.
- files: extension/src/api.ts, extension/src/manager.ts
- review: open

### D-4-8: RequestAttention behaviour
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.4, §14.6
- decision: `yes`/`once`/`fireworks`/`no` plus `true`/`false`. `yes`/`once` mark the tab with a "● " title prefix until focused or `no` (not in `ReportVariable name`). Nothing if the tab is active and the window focused. `yes` → `critical`, `once`/`fireworks` → `informational`, `no`/focus → `none`, through optional `Platform.requestAttention?(kind)` (absent in VS Code). The info message appears only when `codeGty.notifications` allows; with notifications off the marker and window request still happen.
- alternatives considered: —
- why: VS Code has no window-attention API (§14.6 fallback: tab marker).
- files: extension/src/core/session.ts, extension/src/core/platform.ts
- review: open

### D-4-9: Native attention ipc; browser mode blinks the title
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.4, §10.11, §10.13
- decision: ipc `attention {kind: critical|informational|none}` → `FromPage::Attention` → `request_user_attention(Some(Critical|Informational))` / `None`; unknown kinds ignored. Browser mode never sends it: the page toggles "● " every 800 ms before the title until `focus`; browser.rs untouched.
- alternatives considered: —
- why: §5.4.
- files: extension/native/ipc.ts, extension/native/platform.ts, app/src/main.rs
- review: open

### D-4-10: Notification text format
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.4
- decision: Through `notify()` under `codeGty.notifications`: `<tab>: <title - subtitle>: <message>`.
- alternatives considered: —
- why: Existing path.
- files: extension/src/core/session.ts
- review: open

### D-4-11: CurrentDir and Copy left to libghostty-vt, verified
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.3, §5.4, D-1-20, D-2-1
- decision: No duplicate code: CurrentDir sets and persists the cwd as OSC 7 (relative paths ignored); Copy writes under the osc52 policy.
- alternatives considered: —
- why: Already correct.
- files: extension/test/unit/session1337.test.ts
- review: open

### D-4-12: No termseq rows for step 4
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §14.5, D-3-17
- decision: All step-4 ids are observed; effects covered by info.test.ts.
- alternatives considered: —
- why: D-3-17.
- files: —
- review: open

### D-4-13: ShellIntegrationVersion
- step / attempt / by: 4 / 1 / step agent (sonnet, medium)
- plan reference: §5.1
- decision: Already accepted with no effect or reply (step 2); a conformance test was added.
- alternatives considered: —
- why: —
- files: extension/test/conformance/info.test.ts
- review: open

### D-4-14: The app crate change waits for step 6b's G-docker-app
- step / attempt / by: 4 / 1 / orchestrator (opus, medium)
- plan reference: §14.3 (step 4 gates), §14.4
- decision: Step 4 changed app/src/main.rs (attention ipc), but its gates (G-ts, G-docker-unit, G-docker-conf, G-termseq) do not build the app crate, and the agent could not build it locally (no WebKitGTK/dbus headers). No extra gate was added; the change is first compiled by G-docker-app in step 6b and by G-docker-ci at the end. If it fails there, the fix belongs to that step's retry.
- alternatives considered: running G-docker-app now.
- why: the orchestrator runs the gates §14.3 lists; adding gates would change the plan.
- files: app/src/main.rs
- review: open

### D-0-5: Orchestrator scripts kept in the run directory
- step / attempt / by: 5 / — / orchestrator (opus, medium)
- plan reference: §14.7 (Resuming)
- decision: `gate.sh` and `rec.sh` (D-0-2) are copied to `docs/plans/osc-control-run/tools/` so that a resumed session runs the gates and writes the records the same way. Step 5 was RUNNING when the session paused for lack of credits; §15 says how to resume it.
- alternatives considered: keeping them only in the session scratchpad.
- why: the scratchpad does not survive the session.
- files: docs/plans/osc-control-run/tools/
- review: open

### D-5-1: Reset Terminal Settings = RIS without the screen reset (settles D-1-19)
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §4.1 vs §6.3
- decision: Overrides cleared, profile back to the start profile, screen untouched; with no start profile the profile is cleared. Tab colour and OSC 4/10/11/12 colours are not reset. One shared function, `restoreStartSettings`.
- alternatives considered: Clear the profile to none (§6.3's wording).
- why: §14.6 rule 2 (smaller: one function) and rule 3 (xterm's RIS returns to the initial state); §9 gives no difference.
- files: extension/src/core/session.ts
- review: open

### D-5-2: SetProfile without `;` is classified
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §12, D-1-20, D-2-1
- decision: `classifyIterm` also accepts `1337SetProfile=<spec>` (ST/BEL, chunk-safe, held back while incomplete), only that key without `;`; consumed with CAN.
- alternatives considered: Handle it from `unknownSequence`.
- why: Same path as every other command; never reaches other extensions.
- files: extension/src/engine/iterm.ts
- review: open

### D-5-3: "Own profile" is derived, not stored
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §6.3
- decision: A tab follows `codeGty.settingsProfile` while its profile equals its start profile; when following, the start profile moves with the setting (so RIS and Reset return to it). Switching back by hand to the start profile counts as following.
- alternatives considered: An `ownProfile` flag in the checkpoint meta.
- why: Smaller; no change to the meta shape (D-1-13).
- files: extension/src/core/session.ts
- review: open

### D-5-4: Re-resolution on settings change
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §4.1, §6.3
- decision: `settingsReloaded()` (from `onDidChangeConfiguration`) pushes config at once, then re-resolves the profile and start profile for names and SETTINGS_PATH/PTR (not INLINE) and pushes again if changed. A source that is gone or broken keeps the old values with a warning. A followed setting that becomes a different spec removes the overrides it sets; edited contents keep overrides. A reload waiting on a file is dropped if the profile changed meanwhile. Native: not called until step 7's settings.json watcher.
- alternatives considered: —
- why: §4.1.
- files: extension/src/core/session.ts, extension/src/extension.ts
- review: open

### D-5-5: Profile switches are serialised
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §6.3
- decision: `switchProfile` waits on a promise queue, so `SetProfile=A` then `SetProfile=bad` applies A; a reset drops switches started before it. (A first version let a later failing switch cancel a good one; the conformance test caught it.) A slow file read delays later switches.
- alternatives considered: Last-wins.
- why: Sequences apply in order.
- files: extension/src/core/session.ts
- review: open

### D-5-6: Deviation: title suffix in VS Code instead of a tooltip
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §6.3, §10.4
- decision: VS Code's WebviewPanel has no tooltip API, so both UIs show `<title> — <label>`; the session's own `title` (persisted, API `name`) has no suffix. Label: the name, a file name, `file#/pointer`, or `inline`; none without a profile.
- alternatives considered: No indicator in VS Code.
- why: §14.6 rule 3: the closest working indicator.
- files: extension/src/core/session.ts, extension/src/session.ts
- review: open

### D-5-7: SetProfile outcome and logging
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §6.3, §9
- decision: `SetProfile=` (empty) clears and removes no overrides; `SetProfile` without `=` ignored. A failure logs `SetProfile "<spec, 80 chars>" ignored: <code>: <message>` and sends no reply; the log never contains file contents.
- alternatives considered: —
- why: §6.3: other programs get no reply.
- files: extension/src/core/session.ts
- review: open

### D-5-8: `readText` plumbing and guards
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §6.2, §10.5, §10.11, §10.13, §9
- decision: `Platform.readText?` optional. VS Code: Node fs, absolute path, `stat` isFile, opened non-blocking (a FIFO cannot hang), size checked again after open, read capped at 1 MiB + 1, strict UTF-8. Native ipc `readText {id, path}` → `{text}` / `{error}`; `boot::read_text` shared by the app (on a thread) and browser mode, same guards plus `Path::is_absolute`. 10 s request timeout. No dependency.
- alternatives considered: —
- why: §9 guards.
- files: extension/src/readText.ts, extension/native/ipc.ts, sidecar/src/native/boot.rs, sidecar/src/native/browser.rs, app/src/main.rs
- review: open

### D-5-9: Commands
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §10.8
- decision: `codeGty.switchSettingsProfile`: a quick pick from `profilePicks` (names, with `NAME:` where a name looks like a prefix; None; From File…, via `showOpenDialog`, `file:` URIs only, giving `SETTINGS_PATH:<fsPath>`). `codeGty.resetTerminalSettings`. Failures from the command are shown as a warning; ignored keys as an info message.
- alternatives considered: —
- why: The user's own action, so errors are shown.
- files: extension/src/extension.ts, extension/package.json
- review: open

### D-5-10: API events
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §10.10
- decision: `onDidChangeSettingsProfile` (`{terminal, profile}`) and `GtyTerminal.settingsProfile`; fires on every spec change (switch, follow, reset, RIS) and for a tab's initial or restored profile.
- alternatives considered: —
- why: —
- files: extension/src/api.ts, extension/src/manager.ts
- review: open

### D-5-11: Only the two profile settings added; `codeGty.programSettings` not yet
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §10.8, §9
- decision: Added `codeGty.settingsProfiles` and `codeGty.settingsProfile`. `codeGty.programSettings` (§9) is not added: it does not exist yet for SetColors or OSC 50 either, and the step lists only these two. SetProfile is not gated by it yet.
- alternatives considered: Add it now.
- why: Scope.
- files: extension/package.json
- review: open

### D-5-12: Parse errors never quote file contents
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §9
- decision: The JSONC parser's message quoted text near the error (`Unexpected token 'h', "hunter2 is"...`). For files the message is now `<path> is not JSON (at position N)`; INLINE messages unchanged (the program supplied the text).
- alternatives considered: —
- why: §9: contents never sent back.
- files: extension/src/core/control.ts
- review: open

### D-5-13: No termseq rows for step 5
- step / attempt / by: 5 / 1 / step agent (sonnet, medium)
- plan reference: §14.5, D-3-17
- decision: osc1337_setprofile is observed (and persistent); effect in profile.test.ts.
- alternatives considered: —
- why: D-3-17.
- files: —
- review: open

### D-5-14: `codeGty.programSettings` is carried to steps 6a and 7
- step / attempt / by: 5 / 1 / orchestrator (opus, medium)
- plan reference: §9, §11 row 7, D-5-11
- decision: The §9 setting `codeGty.programSettings` (`save` / `tab` / `off`) does not exist yet, so no sequence is gated by it. The 6a and 7 agents will be told to add it: `off` refuses every tab change from sequences (§5.2, OSC 50, profiles) and `tab` refuses saves; step 7's gate tests `"tab"`.
- alternatives considered: sending step 5 back to add it.
- why: the plan's step list does not give it to step 5, and its gates passed; the guard is needed before saving exists (step 7).
- files: —
- review: open

### D-5-15: Run paused after step 5 (credits)
- step / attempt / by: 5 / — / orchestrator (opus, medium)
- plan reference: §14.7 (Resuming)
- decision: The user said the session was about to run out of credits. Step 5 was recorded as PASS and step 6a was not started, so the pause falls cleanly between steps. Resuming with the same prompt starts at 6a.
- alternatives considered: launching 6a and letting it be cut off.
- why: a clean boundary avoids a partial step.
- files: —
- review: open

### D-6a-1: No readable id means no reply
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: D4, §7, §9
- decision: The request is consumed and logged (`Gty.Ctl ignored: …`); nothing is written. A readable id is a string of 1–128 chars in a JSON object. A bad `v` or missing `op` with a readable id gets `badValue`.
- alternatives considered: Reply with `id: null`.
- why: A reply lands on the foreground program's input; the CLI always sends an id; safer first (§9).
- files: extension/src/core/ctl.ts
- review: open

### D-6a-2: Codes for malformed requests
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7
- decision: Bad version, no op and unknown op give `badValue` with a message.
- alternatives considered: A new code.
- why: §7's list is fixed.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-3: `ctl.ts` is its own file
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §10.1
- decision: A new pure `core/ctl.ts` with a `CtlContext` filled by the session, not part of `control.ts`.
- alternatives considered: Add to control.ts (577 lines).
- why: Testable without a terminal.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-4: `get` reads only §4.2 keys and six read-only policy keys (narrower than "any key")
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §4.2 last paragraph, §7, §9, D-1-6
- decision: Readable: the 16 §4.2 keys (short/full, `colors.<name>`) and read-only `osc52`, `notifications`, `images`, `progress`, `programSettings`, `settingsProfile` (`set`/`unset` refuse those with `notAllowed`). Everything else is refused: known settings namespaces `notAllowed`, else `unknownKey` — including `codeGty.env`, `answerback`, `sidecarPath`, `term`, `gty.*`, shell/profile settings, pass-through key lists.
- alternatives considered: Any `codeGty.*` key, or literally any key.
- why: A `get` from any output (a remote host, a `cat`ed file) is answered on the PTY's input, so `env` (possibly secrets) would leak; §9 says replies give no environment. The plan's sentence is left unchanged; see D-6a-16.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-5: Value shapes for `get` and `hello`
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7
- decision: `get` returns the value in use (defaults and clamps applied). One key: `{key, short, value, layer}`; all: `{values:[…]}`; `colors.<name>` gives that colour or null. `layer`: `override`/`profile`/`settings`/`default`, per colour for colours; settings vs default needs optional `Platform.inspectSetting` (without it, `settings`). `hello`: `{version: extension version, ui, os: linux|mac|windows, persist, keys:[{short,key}]}`; persist `["user","workspace"]` for vscode/code-server, `["file"]` for app/browser; default ui `vscode`.
- alternatives considered: —
- why: §7 leaves shapes open.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-6: `persist`/`proof` apply to the tab and reply `notTrusted`
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7, D6
- decision: Reply `{"ok":false,"error":"notTrusted","message":"applied to this tab; not saved: saving is not implemented","reason":"saving is not implemented","applied":"tab"}`. Request errors win over notTrusted. `persist` must be true/`user`/`workspace`/`file`, else `badValue`; `proof` alone counts as a save request; no proof checked; `programSettings: tab` behaves like `save` for now. `reason` and `applied` are extra fields on an error reply.
- alternatives considered: —
- why: Nothing can be saved before step 7.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-7: `challenge` returns `noPersist` until step 7
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7
- decision: `noPersist`: "saving is not implemented in this version, so there is no challenge to sign".
- alternatives considered: `notTrusted`, `badValue`.
- why: Closest code in §7's list.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-8: `unset` takes an optional `all: true`
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7, §8.1 (`gty unset --all`)
- decision: Removes every override, keeps the profile; `all` with a key or a non-boolean `all` is `badValue`; reply `{all:true, removed:n}`. An optional field added to §7's `unset` row (the request format is unchanged otherwise).
- alternatives considered: The CLI sends one `unset` per key from `hello`.
- why: Smaller for the CLI; the agent asks whether the field is acceptable.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-9: `font` op rules
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7, D-3-11, D-3-12
- decision: Fields `family`, `size`, `step`; `size`+`step` together `badValue`; `step` integer, |step| ≤ 66, on the size in use, clamped to 6..72; 0 changes nothing. All-or-nothing. Empty family only beside a size or step. `size: null` refused. No fields = a read: `{family, size, familyLayer, sizeLayer}`.
- alternatives considered: —
- why: Same rules as OSC 50.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-10: `profile` op shapes
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7
- decision: No `spec`: `{spec: active or "", names}` (object entries of `codeGty.settingsProfiles`). With `spec`: `{spec, ignored:[…]}`, `ignored` capped at 32 names × 64 chars with `ignoredMore`. Errors are `resolveProfileSpec`'s code and message.
- alternatives considered: —
- why: A file's key names are not echoed back whole.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-11: The stream waits for a Gty.Ctl Promise (changes D-2-2 for this key)
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7, §8.2, D-2-2
- decision: A Gty.Ctl request returning a Promise holds later output (as a clipboard read does) until it is answered, at most 15 s (then logged). Other keys and OSC 50 still do not wait.
- alternatives considered: No waiting.
- why: `switchProfile` is always async; without waiting, `profile NAME` would answer after DA1 and the CLI would think it is not in gty. A hung request holds the tab ≤15 s (native readText ≤10 s).
- files: extension/src/engine/hostEngine.ts
- review: open

### D-6a-12: `codeGty.programSettings`
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §9, D-5-14
- decision: Read at each use; invalid = `save`. `off` refuses §5.2 sequences (CursorShape, SetColors incl. `tab=`/`preset=`, HighlightCursorLine, ClearScrollback, SetProfile with and without `;`), every OSC 50 set (incl. Konsole), and Gty.Ctl set/unset/font (with a field)/profile (with a spec), with `denied` checked first. Queries still answer (OSC 50 `?`, §5.1, hello, get, field-less font/profile, challenge, malformed). SetUserVar, RemoteHost, SetMark, Notification, RequestAttention, clipboard and CurrentDir are not tab changes and are not gated. Refusals log once per kind per tab. `tab` acts like `save` until step 7.
- alternatives considered: —
- why: §9.
- files: extension/src/core/session.ts, extension/package.json
- review: open

### D-6a-13: Optional Platform additions
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §10.5
- decision: `ui` and `inspectSetting` are optional so fakes keep working; step 7 may extend `inspectSetting`.
- alternatives considered: —
- why: —
- files: extension/src/core/platform.ts, extension/src/session.ts, extension/native/platform.ts
- review: open

### D-6a-14: Internal errors reply `badValue`
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: D4
- decision: A handler that throws logs and replies `badValue` ("the request failed inside the terminal").
- alternatives considered: —
- why: Every request with an id gets a reply.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-15: Reply messages capped at 500 characters
- step / attempt / by: 6a / 1 / step agent (sonnet, high)
- plan reference: §7, §9
- decision: Replies are base64, so a hostile id or key cannot end the OSC early (tested).
- alternatives considered: —
- why: —
- files: extension/src/core/ctl.ts
- review: open

### D-6a-16: D-6a-4 accepted instead of BLOCKED (plan conflict between §4.2 and §9)
- step / attempt / by: 6a / 1 / orchestrator (opus, medium)
- plan reference: §4.2 ("`gty get` can read any key"), §9 ("`ReportVariable` gives no environment or files"; replies from any output only give §5.1 values), §14.6 (a choice that would change §4.2 is not made)
- decision: The narrower `get` of D-6a-4 is accepted, and the step is not BLOCKED. **Needs your decision.** §4.2 assumes only the CLI sends `get`, but any output can (D4: unsigned requests are answered), so "any key" lets a remote host or a `cat`ed file read `codeGty.env` and other settings back into the foreground program's input. Either reading changes something in §4.2 or §9, so blocking would stop the run on a conflict the plan already contains. The narrower choice is the safe one by §14.6 rule 1, and widening it later is a small change in `ctl.ts`. Options: keep it; widen `get` for signed requests only (after step 7); or widen it as written.
- alternatives considered: BLOCKED; implementing "any key" as written.
- why: §14.6 rule 1 (safer by §9); the conflict is in the plan, not introduced by the agent.
- files: extension/src/core/ctl.ts
- review: open

### D-6a-17: Known flaky waits in settingsProfile.test.ts
- step / attempt / by: 6a / 1 / orchestrator (opus, medium)
- plan reference: §14.4 (no test loosened), §14.6
- decision: The 6a agent found that step 5's file-reading tests (settingsProfile.test.ts) can fail under load (about 1 run in 6): its `until()` helper waits a fixed 400 `setImmediate` turns for a real file read. G-ts passed this time. Later step agents are told they may change only that helper to wait by real time (no expected value or assertion changes), which is not loosening a test; such a change is recorded as a decision. If G-ts fails only there, it is a gate failure like any other (§14.6).
- alternatives considered: rerunning G-ts until it passes.
- why: a flaky gate must be fixed, not retried around.
- files: extension/test/unit/settingsProfile.test.ts
- review: open

### D-6a-18: Profile file probing from any output (for the security review)
- step / attempt / by: 6a / 1 / orchestrator (opus, medium)
- plan reference: §9 ("read a profile file … contents never sent back"), §7
- decision: Recorded, not changed: a `Gty.Ctl` `profile` request from any output, with a file spec, learns whether a path exists and parses as JSON (`badSettingsFile` message), and up to 32 of a parsed file's top-level key names (`ignored`). Contents are never sent. This follows the plan as written (§7 replies, §6.1 ignored keys). `programSettings: off` closes it. Flagged for your security review.
- alternatives considered: shortening those messages now.
- why: §9 allows the read; changing it would change §9.
- files: extension/src/core/ctl.ts
- review: open

### D-6b-1: `ctl` is built in every sidecar build
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §7, §10.14
- decision: The VSIX sidecar is built without `native` but must run `gty-sidecar ctl`, so `pub mod native` is always declared and only `ctl` is ungated (path `native::ctl` kept).
- alternatives considered: Put ctl at the crate root; build the VSIX sidecar with `native` (adds tungstenite and arboard).
- why: Smaller; the plan's path is kept.
- files: sidecar/src/lib.rs, sidecar/src/native/mod.rs
- review: open

### D-6b-2: No fixes needed in app/src/main.rs (steps 4/5)
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: D-4-14
- decision: The step-4/5 changes compiled and passed clippy (both feature sets) in Docker as they were.
- alternatives considered: —
- why: No errors.
- files: app/src/main.rs
- review: open

### D-6b-3: `--persist` before step 7
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.2, D-6a-6
- decision: Sent with `persist: true|"user"|"workspace"`, no challenge or proof. The terminal's `notTrusted` gives exit 1 and prints the reply's message: "gty: applied to this tab; not saved: saving is not implemented (notTrusted)", not §8.2's fixed text.
- alternatives considered: Print §8.2's text.
- why: It would be false before step 7, which should switch to it.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-4: Request flow and timeouts
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §7, §8.2, D-6a-11
- decision: All requests, then one DA1, read until DA1's answer; once every reply is in, DA1 gets at most 500 ms more. Waits: 10 s for profile-with-spec and persist, 2 s otherwise. Foreign ids ignored. Ids `gty-<16 hex>` from getrandom.
- alternatives considered: —
- why: §7's wait times; no stray DA1 answer is left for the shell.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-5: `gty font --reset` is two `unset` requests
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.1, D-6a-9
- decision: Unsets `font` and `size` in one exchange.
- alternatives considered: A reset field on the `font` op.
- why: §7's ops unchanged.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-6: CLI output format
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.1
- decision: `get KEY` prints the value alone; `get` prints a table of short name, value, (layer); `font` two lines; `profile` `active:` and `defined:`. Changes print nothing on success; ignored profile keys go to stderr. Errors on stderr as `gty: <message> (<code>)`. `--json` on every command prints each reply without `v`/`id`.
- alternatives considered: —
- why: §14.6 rule 2; Unix convention.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-7: Family quoting
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.1
- decision: A bare family becomes `'X', monospace` with `\` and `'` escaped; a comma list, a quote-led name or a CSS generic family is sent as is.
- alternatives considered: —
- why: §8.1.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-8: Argument parsing details
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.1
- decision: Options anywhere; `--` ends them; `-1` is a value; `--opt=v` or `--opt v`; `--bigger`/`--smaller` take an optional count 1–66; FAMILY combines only with `--size`; `--persist` on a read-only form is a usage error; `--persist=` takes only user or workspace; `-h`/`--help` exits 0.
- alternatives considered: —
- why: —
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-9: Profile file or name
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §6.2, §8.1, D8
- decision: Pointer split at the last `#/`. A path if the file exists or the argument contains `/` (or `\` on Windows), else a name; a name with an `UPPER:` prefix is sent as `NAME:`. Without persist the CLI reads the file (≤1 MiB, UTF-8, BOM dropped, own JSONC stripper), applies the pointer with serde_json's RFC 6901 `pointer()`, requires an object, sends compact `SETTINGS_INLINE`. With `--persist`: an absolute path (`std::path::absolute`, symlinks not resolved) as `SETTINGS_PATH`/`SETTINGS_PTR` with `:`→`%3A`; the file must exist; a stderr note when `SSH_CONNECTION` is set.
- alternatives considered: —
- why: D8.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-10: Exit 3 and other exit cases
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.1, §8.2
- decision: Exit 3: no tty; DA1 without a reply; no answer at all; I/O errors; GNU screen (`$STY` without `$TMUX`), refused before sending. With no answer, the message names a detached session when `CODE_GTY` or `TERM_PROGRAM=code-gty` is set. Some replies but not all → 1. Ctrl+C → 130. Requests over 1,000,000 base64 chars → 1 (the terminal holds at most 1 MiB).
- alternatives considered: —
- why: —
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-11: tmux wraps the request and DA1
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.2
- decision: Both are wrapped; the test found an unwrapped DA1 is answered by tmux itself (`?1;2c`) before the outer reply arrives.
- alternatives considered: Wrap only the request.
- why: Tested.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-12: Unix raw mode
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.2
- decision: Clears ICANON, ECHO, ECHONL, ISIG, IEXTEN, IXON, ICRNL, INLCR, IGNCR, ISTRIP; OPOST kept. Restored with TCSANOW on drop (typeahead kept); SIGINT/TERM/HUP/QUIT handlers restore and `_exit(128+sig)`. Input not flushed before sending.
- alternatives considered: cfmakeraw.
- why: Output stays readable; typeahead kept.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-13: Windows console handling
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.2, §10.14
- decision: CONIN$/CONOUT$; console modes through `extern "system"` GetConsoleMode/SetConsoleMode (no windows-sys dependency); a reader thread for timeouts. Checked by cross clippy only.
- alternatives considered: windows-sys.
- why: No new dependency.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-14: No new dependency
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §14.4
- decision: Own base64 and JSONC stripper; ids from getrandom and libc (already dependencies).
- alternatives considered: —
- why: §14.4.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-15: gty.sh control words
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.3
- decision: Recognised from `$1` only; the viewer block is skipped; the arch check still runs; browser mode's program runs through memfd or the cache as today (no forced cache, given the measurement).
- alternatives considered: Always use the cache.
- why: Start-up measured at 44 ms from memory, under §8.3's 150 ms.
- files: app/gty.sh
- review: open

### D-6b-16: Dispatch in the three binaries
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.3, §8.4
- decision: App after `parent_console()`, browser mode before the assets load, sidecar on `ctl`. A non-control word through `gty-sidecar ctl` prints "the gty app is not installed here; this gty is the terminal control command…" and exits 2.
- alternatives considered: —
- why: §8.4.
- files: app/src/main.rs, app/browser/src/main.rs, sidecar/src/lib.rs
- review: open

### D-6b-17: VS Code shim
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §8.4, §10.9
- decision: Written when the sidecar is located, into `<sidecar dir>/cli/`, falling back to `globalStorage/cli/`, else logged. Atomic rename, only when changed. `gty` (sh) everywhere plus `gty.cmd` on Windows (`%` doubled). PATH appended after every env patch, without duplicates (case-insensitive on Windows). `codeGty.cli` read at each launch (new terminals only).
- alternatives considered: —
- why: —
- files: extension/src/sidecarBinary.ts, extension/src/env.ts, extension/src/manager.ts, extension/src/terminalConfig.ts
- review: open

### D-6b-18: settingsProfile.test.ts `until()` waits by real time
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: D-6a-17
- decision: Up to 5 s of real time instead of 400 turns; it flaked here under Docker load. No assertion changed.
- alternatives considered: —
- why: Pre-approved in D-6a-17.
- files: extension/test/unit/settingsProfile.test.ts
- review: open

### D-6b-19: New Docker check app/test/cli.sh in test-app-deps
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §14.4 G-docker-app, §8.3
- decision: Proves §8.3's "no ldd check" where WebKitGTK is missing; Debian only (Alpine's busybox `script` unknown). The Dockerfile change adds lines only.
- alternatives considered: —
- why: —
- files: app/test/cli.sh, Dockerfile
- review: open

### D-6b-20: Rust pty test runs in-process
- step / attempt / by: 6b / 1 / step agent (opus, high)
- plan reference: §11 Tests
- decision: openpty, with the CLI opening the slave path as if it were /dev/tty; the real binary's `/dev/tty` and dispatch are covered by cli.test.ts.
- alternatives considered: A spawned binary under a pty crate.
- why: No new dependency.
- files: sidecar/src/native/ctl.rs
- review: open

### D-6b-21: How G-cli was run
- step / attempt / by: 6b / 1 / orchestrator (opus, medium)
- plan reference: §14.4 (G-cli)
- decision: G-cli = the CLI's pty tests inside G-rs (`pty::answered_by_gty`, `pty::another_terminal_answers_only_da1`, both seen passing in the G-rs log) plus the harness test `node --import tsx --test test/conformance/cli.test.ts` after `cargo build`, which runs the real `gty-sidecar ctl get` and `ctl font X` in a harness shell.
- alternatives considered: running the whole conformance suite.
- why: §14.4 names exactly these two parts.
- files: —
- review: open

### D-6b-22: Protected files checked
- step / attempt / by: 6b / 1 / orchestrator (opus, medium)
- plan reference: §14.2.1, §14.8
- decision: The agent measured start-up on "the new Docker-built gty-linux-x64". The repo's `gty-linux-x64` is unchanged (mtime 2026-11-27) and `dist/` is untouched; the measured binary was a Docker build output, not the repo file.
- alternatives considered: —
- why: checked because the report's wording suggested otherwise.
- files: —
- review: open

### D-7-1: Refusal reply fields
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §4.3, §8.2, §9.1
- decision: `reason` is a short code: notSigned, unknownChallenge, usedChallenge, expiredChallenge, otherTab, wrongMac, noLocalSecret, noToken. `message` is "applied to this tab; not saved: <text>", with §8.2's text for notSigned; the CLI prints it unchanged. A save replies `{…op fields, saved:[keys], scope, shadowedBy?}`.
- alternatives considered: free-text reasons
- why: machine-readable codes, human message kept separate
- files: extension/src/core/ctl.ts, extension/src/core/sign.ts, sidecar/src/native/ctl.rs
- review: open

### D-7-2: Order of checks for a save
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9.1
- decision: Request errors first (change nothing); then programSettings "tab" → `denied` with applied:"tab"; then the proof; then the save. Every refused or failed save still applies to the tab. Unsigned requests are refused before noPersist is considered.
- alternatives considered: check noPersist first
- why: an unsigned writer learns nothing about whether the platform can save
- files: extension/src/core/ctl.ts
- review: open

### D-7-3: Challenge bookkeeping
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9.1
- decision: A challenge is consumed at the very start of handling, whatever the op and even if the request is invalid. At most 8 live per tab; the 9th evicts the oldest (then unknown). 32 used/expired values remembered only to name the refusal. otherTab is detectable only within one process (VS Code host); a native page reports unknownChallenge.
- alternatives considered: reject the 9th
- why: eviction keeps a retrying CLI working; consuming early prevents probing
- files: extension/src/core/sign.ts
- review: open

### D-7-4: `challenge` op under programSettings tab/off
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9.1, §6
- decision: Replies `denied`; there is nothing to sign.
- alternatives considered: noPersist
- why: matches every other change under those settings
- files: extension/src/core/ctl.ts
- review: open

### D-7-5: `unset all` with persist
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §4.1
- decision: A request error (`badValue`) that changes nothing; `unset all` is for the tab only. Supersedes 6a's notTrusted expectation.
- alternatives considered: remove every key from settings
- why: saving it would delete every gty setting
- files: extension/src/core/ctl.ts, extension/test/unit/ctl.test.ts
- review: open

### D-7-6: Session token
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9.1
- decision: GTY_CTL_TOKEN is 32 hex chars (128 bits) per shell; the HMAC key is its UTF-8 bytes. Set in env.ts after every env patch so no setting replaces it; an inherited GTY_CTL_TOKEN is removed first (Windows case included). Kept in the checkpoint and restored on claim.
- alternatives considered: raw bytes in base64
- why: printable, simple to pass with --token
- files: extension/src/env.ts, extension/src/core/session.ts, extension/native/host.ts
- review: open

### D-7-7: Local secret
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9.1
- decision: ctl-v1.key: 32 raw bytes used directly as the HMAC key; created create-or-keep (O_EXCL, 0600, dir 0700, owner and symlink checks) in defaultDaemonDir() by the extension host at sidecar start, as the daemon and the app do.
- alternatives considered: —
- why: —
- files: extension/src/ctlKey.ts, sidecar/src/native/settings.rs
- review: open

### D-7-8: CLI signing order
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §8, §9.1
- decision: Local secret first, then token; a local MAC refused as wrongMac or noLocalSecret is retried once with the token (a CLI on another machine with its own key). `--token` = token only. No challenge from the terminal → send unsigned and report its answer. Save notes on stderr unless --json.
- alternatives considered: token first
- why: local needs no env and works in a second shell
- files: sidecar/src/native/ctl.rs
- review: open

### D-7-9: VS Code save scope
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9
- decision: `auto` → workspace if a workspace or folder value is set, else user; folder values are saved at workspace level (no folder target). Workspace with none open → noPersist; `file` → noPersist. New value computed from the target's own value, so colour merges keep other colours.
- alternatives considered: —
- why: —
- files: extension/src/session.ts
- review: open

### D-7-10: Native saves
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9
- decision: ipc settingsUpdate replies with the whole file and the page replaces boot.settings. user/workspace scope → noPersist. settings.json written pretty (2 spaces) with a final newline, atomically; symlinks followed, mode kept; mtime poll (~1 s) pushes hand edits. Browser mode serves boot.json fresh and pushes settings on ipc connect.
- alternatives considered: —
- why: —
- files: sidecar/src/native/settings.rs, sidecar/src/native/browser.rs, app/src/main.rs, extension/native/*
- review: open

### D-7-11: Profile save
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.3, §9
- decision: Saving a profile writes codeGty.settingsProfile, switches the tab and makes it the profile the tab returns to on RIS.
- alternatives considered: —
- why: —
- files: extension/src/core/ctl.ts
- review: open

### D-7-12: Canonical JSON numbers
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §9.1
- decision: ECMAScript Number-to-String in both TS and Rust; serde integers converted to f64 first. A shared vector was changed to 1e20 (serde_json without float_roundtrip can be 1 ULP off); safe since the CLI signs the f64 it serialises.
- alternatives considered: enable float_roundtrip
- why: not needed for correctness; no extra feature
- files: extension/src/core/sign.ts, sidecar/src/native/ctl.rs
- review: open

### D-7-13: serde / serde_json patch updates
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §14.4 (dependency rule), G-audit
- decision: serde 1.0.229→1.0.230, serde_json 1.0.154→1.0.157 in all three Cargo.lock files. HEAD's lock already failed cargo deny (RUSTSEC-2026-0649, -0650, -0659; serde 1.0.229 yanked).
- alternatives considered: leave G-audit failing
- why: patch updates of existing dependencies are not new dependencies
- files: sidecar/Cargo.lock, app/Cargo.lock, app/browser/Cargo.lock
- review: open

### D-7-14: New dependencies
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §14.4
- decision: hmac 0.13, sha2 0.11 and serde_json preserve_order; transitive cmov, ctutils (MIT/Apache-2.0), foldhash (Zlib, allowed by deny.toml). No npm dependency. sha2 0.11.3 needs Rust 1.88 (crate says 1.86), but the lock already needed 1.88 via image 0.25.10.
- alternatives considered: —
- why: the plan allows exactly hmac and sha2
- files: sidecar/Cargo.toml
- review: open

### D-7-15: Superseded 6a/6b test expectations
- step / attempt / by: 7 / 1 / step agent (opus, high); transcribed from report-1.md by the orchestrator
- plan reference: §14.4 (no test loosened)
- decision: Changed only stub expectations that asserted "saving is not implemented"/noPersist: ctl.test.ts persist and challenge tests (rewritten, now also asserting tab state), programSettings off challenge, ctlChannel.test.ts n1/c1 (c1 is random; shape checked), cli.test.ts persist line plus TMPDIR isolation, ctl.rs reports_replies.
- alternatives considered: —
- why: the plan says step 7 replaces these stubs
- files: extension/test/unit/ctl.test.ts, extension/test/conformance/ctlChannel.test.ts, extension/test/conformance/cli.test.ts, sidecar/src/native/ctl.rs
- review: open

### D-7-16: Test-diff check accepted
- step / attempt / by: 7 / 1 / orchestrator (opus, medium)
- plan reference: §14.4
- decision: Compared every test file with its last snapshot in earlier step.patch files. Removed lines are only the stubs listed in the previous entry, Rust test-helper struct fields (`token: None`), comments and the planLaunch helper in ctl.test.ts. realSession.ts (not listed in the report) gains additive helpers only (sign options, outputs, token). host.test.ts: additions only. No new unconditional skip or #[ignore].
- alternatives considered: —
- why: —
- files: —
- review: open

### D-7-17: Lock-file updates accepted without re-checking HEAD
- step / attempt / by: 7 / 1 / orchestrator (opus, medium)
- plan reference: §14.4
- decision: Accepted the serde/serde_json patch bumps as updates to existing dependencies, not new ones. Did not reproduce the claim that HEAD fails cargo deny: that would need a checkout of HEAD, and §14 forbids git commands that change state. Flagged for review.
- alternatives considered: export HEAD with git archive and audit it
- why: not needed to decide; recorded so a reviewer can check
- files: —
- review: open

### D-7-18: Decisions transcribed
- step / attempt / by: 7 / 1 / orchestrator (opus, medium)
- plan reference: §14.7
- decision: Per §14.8 the step agent does not write under docs/plans/; it listed its decisions in report-1.md; the orchestrator copied them into D-7-1 … D-7-15.
- alternatives considered: —
- why: —
- files: —
- review: open

### D-8-1: Step 8 agent resumed after a usage-limit stop
- step / attempt / by: 8 / 1 / orchestrator (opus, medium)
- plan reference: §14.6
- decision: The step 8 agent (sonnet, medium) stopped mid-work on an account usage limit (HTTP 429), not a gate failure. After the user said "continue", the same agent was resumed with SendMessage and the attempt count stays at 1. The step 7 agent hit the same limit after delivering its report; its recorded results (step-7/) are unaffected.
- alternatives considered: counting it as a failed attempt; starting a fresh agent.
- why: §14.6 escalation is for gate failures. A fresh agent would redo the partial work already in the tree.
- files: —
- review: open

### D-8-2: programSettings does not gate downloads or OpenURL
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5, §9
- decision: They have their own settings (codeGty.downloads, codeGty.openUrl); programSettings: off still lets them ask. Pinned by a conformance test.
- alternatives considered: refuse them under programSettings off
- why: §9 says programSettings governs a program changing settings; these change none, need a click and have their own off switch
- files: extension/src/core/session.ts
- review: open

### D-8-3: Defaults and values
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5, §9
- decision: Both default to `ask`; any value other than `off` means ask; downloads treated as off when the platform has no saveFile.
- alternatives considered: —
- why: §5.5 table
- files: extension/package.json, extension/src/core/downloads.ts
- review: open

### D-8-4: One consent prompt at a time per tab
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5, §14.6 rule 1
- decision: A download or OpenURL arriving while a prompt is open is dropped with an info log line. Residual: after a dismissal, output can prompt again.
- alternatives considered: a queue
- why: a queue lets output pile up messages and 16 MB files in memory
- files: extension/src/core/session.ts
- review: open

### D-8-5: Browser mode downloads in the page
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5, §10.6, §10.11
- decision: Blob + a[download] in the page; no `download` HostToWebview message and no saveFile in browser.rs; ipc saveFile is native-window only. Deviates slightly from §10.6, which listed a `download` message.
- alternatives considered: server-side save
- why: the browser-mode server may be on another machine
- files: extension/native/platform.ts
- review: open

### D-8-6: Platform.saveFile
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5
- decision: Optional `saveFile?(name, bytes): Promise<string | undefined>`: where it went, undefined if cancelled, throws on failure; "Saved X to <where>" after. VS Code dialog starts in the first workspace folder or home on the extension host's machine (remote in Remote/code-server).
- alternatives considered: —
- why: —
- files: extension/src/core/platform.ts, extension/src/session.ts
- review: open

### D-8-7: 16 MB cap
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5
- decision: 16 MiB decoded (MAX_FILE_BYTES); over-long base64 refused before decoding; the 24 MB sequence cap still applies; Rust also refuses over 16 MiB.
- alternatives considered: 16,000,000 bytes
- why: reuses the image path's cap
- files: extension/src/engine/hostEngine.ts, sidecar/src/native/boot.rs
- review: open

### D-8-8: Collecting inline=0
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5
- decision: The engine collects File= and multipart when images or downloads are on (EngineHost.downloads()/download()); images off + downloads on: inline=1 collected and dropped; downloads off: inline=0 dropped as before.
- alternatives considered: —
- why: —
- files: extension/src/engine/hostEngine.ts, extension/src/engine/imageBridge.ts
- review: open

### D-8-9: Download file names
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5, §9
- decision: name= read as base64 UTF-8; directory part removed; controls, bidi and <>:"|?* → _; leading/trailing dots and spaces trimmed; ≤ 128 chars; Windows reserved names get a _ prefix; empty → download. Same rules in TS and Rust (boot::safe_file_name). size= ignored.
- alternatives considered: —
- why: no path traversal or spoofed names
- files: extension/src/core/downloads.ts, sidecar/src/native/boot.rs
- review: open

### D-8-10: Native save location
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5
- decision: boot::save_unique: $XDG_DOWNLOAD_DIR if absolute, else ~/Downloads (%USERPROFILE%\Downloads), created if its parent exists, else home, then temp; create_new, "name (1).ext" up to 1000; user-dirs.dirs not parsed; write on a thread; partial file removed on failure.
- alternatives considered: parse user-dirs.dirs
- why: —
- files: sidecar/src/native/boot.rs, app/src/main.rs
- review: open

### D-8-11: OpenURL rules
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5
- decision: Only `:<base64>`; http(s) with a host, ≤ 2000 chars, no whitespace/control/bidi; message shows the full URL with Open; opens via Platform.openLink('url'); rejected URLs logged and ignored.
- alternatives considered: —
- why: —
- files: extension/src/core/downloads.ts, extension/src/core/session.ts
- review: open

### D-8-12: Multipart padding
- step / attempt / by: 8 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator (agent's D-8-n is D-8-(n+1) here)
- plan reference: §5.5
- decision: FilePart base64 pieces joined as text, as the image path already did; mid-stream `=` padding ends the data (unchanged existing behaviour); tests use 3-byte parts.
- alternatives considered: decode each part
- why: existing behaviour; iTerm2 splits on 3-byte boundaries
- files: extension/src/engine/imageBridge.ts
- review: open

### D-8-13: Step 8 checks
- step / attempt / by: 8 / 1 / orchestrator (opus, medium)
- plan reference: §14.4
- decision: Test-diff: earlier tests unchanged; realSession.ts showMessage now returns the item titled o.press (undefined without it, as before) and records saved files: additive. No dependency change (lock diffs identical to end of step 7). gty-linux-x64, dist/, termseq.py untouched.
- alternatives considered: —
- why: —
- files: —
- review: open

### D-9-1: Shared tracked-ref wrapper
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.6, D-1-21
- decision: vt/tracked.ts (TrackedRef: track, alive, point, dispose; trackedRefsSupported) and vt/annotations.ts (AnnotationSet, geometry, placeFromBottom), used by host session and webview mirror. Only track/point/has_value/free wrapped. SetMark stays on the prompt-mark fallback (D-4-2).
- alternatives considered: call vt.ex inline in each place
- why: one testable wrapper, small bundle
- files: extension/vt/tracked.ts, extension/vt/annotations.ts
- review: open

### D-9-2: Host and mirror keep their own refs
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.6, §10 item 6
- decision: The host tracks a ref at the OSC; `annotations {add?: AnnotationItem[], remove?: number[]}` is posted at that point in the stream, after the forwarded bytes and the CAN. The mirror tracks its own refs, so scroll, resize and erase need no message.
- alternatives considered: host sends positions every frame
- why: plan says the mirror keeps its own; stream order keeps both engines in agreement
- files: extension/src/core/session.ts, extension/term/terminal.ts, extension/src/shared/messages.ts
- review: open

### D-9-3: Wire position is fromBottom
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §10 item 6
- decision: Rows above the last screen row; the mirror anchors a ref on its bottom row and resolves screenY = anchor.y − fromBottom. During a snapshot's history restore, batches wait in pendingAnnotations and are placed when it ends.
- alternatives considered: screen y
- why: screen y was wrong during a restore
- files: extension/term/terminal.ts
- review: open

### D-9-4: What annotations survive
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.6, §14.7
- decision: By experiment on the real wasm: scroll and resize reflow follow the text (current x used); scrollback trim, RIS and CSI 3 J empty refs, pruned lazily (not in the reset effect, which runs inside the engine write); ED 2 and EL leave refs. None made on the alt screen and none drawn while it shows (refs give stale/misattached coordinates there); a webview created during a full-screen program misses existing annotations (documented limitation). Lost on reload or claim (not in snapshot or checkpoint); re-sent to a recreated webview after attach.
- alternatives considered: —
- why: settled by measurement
- files: extension/src/core/session.ts, extension/term/terminal.ts
- review: open

### D-9-5: Annotation caps
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §9
- decision: ≤ 256 per tab in host and mirror, oldest dropped first with `remove` sent; text ≤ 1024 UTF-16 units, controls → spaces, zero-width and bidi removed, never cut inside a surrogate pair; run ≤ 4096 cells; ≤ 256 items per message and 256 pending in the mirror; mirror re-validates; tooltip uses textContent.
- alternatives considered: —
- why: output must not exhaust memory or inject markup
- files: extension/vt/annotations.ts, extension/src/engine/iterm.ts
- review: open

### D-9-6: Argument forms (to confirm)
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.6
- decision: `message`, `length|message`, `message|length|x|y`, written from memory of iTerm2's docs (not checkable offline). ≥ 4 fields with the last three numeric → form 3; else ≥ 2 fields with a numeric first → form 2; else the whole value is the message. x, y 1-based in the active area, 0 or off-screen → ignored; length clamped 1..4096; empty message ignored. If the order is wrong only parseAnnotation changes.
- alternatives considered: —
- why: —
- files: extension/src/engine/iterm.ts
- review: open

### D-9-7: Length when none is given
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.6
- decision: Form 1 runs from the cursor to the end of the line; the renderer trims each run to its last non-blank cell (trimToInk; wide chars count two). Explicit length 0 → 1.
- alternatives considered: 1 cell
- why: termseq prints the sequence before the text and expects "annotated text" marked
- files: extension/vt/annotations.ts, extension/term/renderer.ts
- review: open

### D-9-8: Rendering
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.6
- decision: FrameState.annotations; dotted underline per cell with phase aligned across cells; rows of previous and current marks redrawn. Hover tooltip is a DOM div.gty-tooltip (role=tooltip) styled with VS Code hover-widget variables, falling back to the native editorWidget variables; below the row, or above near the bottom; follows scroll. Hidden and visible annotations look the same.
- alternatives considered: canvas tooltip; title attribute
- why: simple, accessible, testable
- files: extension/term/renderer.ts, extension/webview/main.ts, extension/media/webview.css
- review: open

### D-9-9: AddAnnotation message
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §5.6, §9
- decision: Platform.showMessage('info', "<title>: <text>"), no buttons, shown even when focused; not shown when codeGty.notifications is off; at most once per 1000 ms per tab. AddHiddenAnnotation shows nothing. programSettings does not gate annotations (they change no setting, as D-8-2).
- alternatives considered: cap pending messages
- why: VS Code resolves only on dismissal, so a pending cap would silently stop later messages
- files: extension/src/core/session.ts
- review: open

### D-9-10: Test seams
- step / attempt / by: 9 / 1 / step agent (sonnet, high); transcribed from report-1.md by the orchestrator
- plan reference: §11
- decision: GtyTerminal.annotationAt(col,row) public; tests read term.annotations / pendingAnnotations through the existing __gty hook; selection.ts exports writePoint.
- alternatives considered: —
- why: —
- files: extension/term/terminal.ts, extension/vt/selection.ts
- review: open

### D-9-11: Step 9 checks
- step / attempt / by: 9 / 1 / orchestrator (opus, medium)
- plan reference: §14.4
- decision: Test-diff: no earlier test changed; webview.test.ts only gained 4 tests. No dependency change. dist/ (repo root) and gty-linux-x64 untouched; extension/dist and extension/media/webview.js are gitignored build output. webview.js 235,603 bytes, under the 250,000 budget.
- alternatives considered: —
- why: —
- files: —
- review: open

### D-10-1: Step 10 may edit §2 of the termseq plan only
- step / attempt / by: 10 / 1 / orchestrator (opus, medium)
- plan reference: §10 item 16, §14.3 row 10, §14.8
- decision: §10 item 16 lists "the termseq plan's §2", and that plan is docs/plans/PLAN-termseq-osc1337-osc50.md, inside docs/plans/, which the §14.8 template bars step agents from editing. The step 10 prompt grants one exception: §2 of PLAN-termseq-osc1337-osc50.md may be edited. Nothing else under docs/plans/, and not the termseq results block (§14.3 row 10). The orchestrator checks the diff touches only that section.
- alternatives considered: defer the §2 edit to a person.
- why: §14.3 row 10 excludes only the results block, so the plan intends the §2 edit; the bar exists to protect this run's records, which the exception does not touch.
- files: docs/plans/PLAN-termseq-osc1337-osc50.md
- review: open

### D-10-2: Step 10 docs follow the decision log
- step / attempt / by: 10 / 1 / step agent (sonnet, medium); transcribed from report-1.md by the orchestrator
- plan reference: §10 item 16
- decision: Docs describe what is built where it differs from the plan: narrower `get` (D-6a-16), browser-mode downloads with no `download` message (D-8-5), signing details (D-7-*), programSettings scope (D-6a-12, D-8-2), attention as a VS Code tab marker (D-4-8), title-suffix profile indicator (D-5-6), annotation limits (D-9-4, D-9-5), the D-6a-18 probing note, and `gty token`/`--token` (not in §8.1). The new protocol material is two sections at the end of docs/protocol.md.
- alternatives considered: copy the plan text.
- why: the decision log records the built behaviour.
- files: app/README.md, extension/README.md, docs/protocol.md
- review: open

### D-10-3: Old `codeGty.sendText` mention reworded
- step / attempt / by: 10 / 1 / step agent (sonnet, medium); transcribed by the orchestrator
- plan reference: §14.4 G-docs
- decision: HEAD's extension/README.md named `codeGty.sendText`, which is registered in extension.ts but not listed in package.json. The sentence now says "the unlisted `sendText` command, under the same `codeGty.` prefix".
- alternatives considered: add the command to package.json (a code change, out of scope); leave it (fails G-docs).
- why: G-docs requires named commands to exist in package.json. Whether sendText should be listed in package.json is for review.
- files: extension/README.md
- review: open

### D-10-4: G-docs implementation
- step / attempt / by: 10 / 1 / orchestrator (opus, medium)
- plan reference: §14.4 G-docs
- decision: A scratchpad script checks every Markdown link outside code fences that is not a URL or an anchor (resolved relative to the file), and every `codeGty.*` name against contributes.configuration properties and contributes.commands (a prefix of a real key counts). Run on the four changed files: PASS. The repo-root README.md, unchanged here, has pre-existing failures (PLAN.md, PLAN-redo.md, codeGty.engine), noted in gate.txt.
- alternatives considered: —
- why: §14.4 names the two checks; the root README is not a changed file.
- files: —
- review: open

### D-post-1: Version 0.4.0 and dist/ rebuilt, at the user's request
- step / attempt / by: after the final gate (2026-12-11) / — / orchestrator (opus) at the user's request ("bump the version to 0.4.0 and update dist/")
- plan reference: none (outside the plan; dist/ was protected during the run, §14.8)
- decision: Version set to 0.4.0 in the five places README.md's release steps name: extension/package.json (+ package-lock.json), app/Cargo.toml, app/browser/Cargo.toml, sidecar/Cargo.toml (+ the three Cargo.lock files via `cargo update -p … --offline`), and every `ARG BUILD_ID` in the Dockerfile. Then `docker build --target dist --output type=local,dest=dist .` (default SIDECAR_TARGETS, as for the 0.3.0 VSIXes) and `docker build --target app-out --output type=local,dest=dist/app .`. Older 0.1.0–0.3.0 VSIXes left in place; dist/SHA256SUMS and dist/app/* are replaced. Not committed.
- alternatives considered: SIDECAR_TARGETS=all (the 0.2.0 and 0.3.0 builds used the default).
- why: user request.
- files: extension/package.json, extension/package-lock.json, app/Cargo.toml, app/browser/Cargo.toml, sidecar/Cargo.toml, sidecar/Cargo.lock, app/Cargo.lock, app/browser/Cargo.lock, Dockerfile, dist/
- review: open
