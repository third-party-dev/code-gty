# termseq: OSC 1337, OSC 50 and reset tests: Plan

Dec 10, 2026. Status: **steps 1–7 built and checked against a fake terminal; step 8 (real terminals) not done**. §3 holds the decisions; §6 is the order of work.

Add 31 tests to [`termseq.py`](../../termseq.py): 24 for OSC 1337, 5 for OSC 50 and 2 for terminal reset (RIS, DECSTR), plus a way to restore the terminal's state and to log a run to a file. Today the script has one OSC 1337 test (`iterm_image`) and none for OSC 50.

## 1. Scope

**In:** the tests in §4, with the same `info` and `exec` behaviour as existing tests, an opt-in mechanism for tests with lasting side effects, standard library only, Python 3.8+.

**Out**

- `ClearScrollback` and `StealFocus`: disruptive.
- Key labels, blocks and buttons, window and screen frames, background image, upload, and other rarer iTerm2 commands.
- Anything specific to one terminal in the script's logic. `termseq.py` is a general tester: it sends sequences and judges what comes back.
- tmux passthrough wrapping. The script already warns under tmux and screen.

## 2. Facts this plan rests on

Checked against the [iTerm2 escape codes](https://iterm2.com/documentation-escape-codes.html), [iTerm2 images](https://iterm2.com/documentation-images.html), [iTerm2 feature reporting](https://iterm2.com/feature-reporting/), [xterm control sequences](https://invisible-island.net/xterm/ctlseqs/ctlseqs.html), [Konsole's `Vt102Emulation.cpp`](https://raw.githubusercontent.com/KDE/konsole/master/src/Vt102Emulation.cpp) (first part of the file only). Items marked **(to confirm)** are not checked.

1. `Notification=` takes `key=value` pairs separated by `;`. `title`, `subtitle` and `message` are base64; `image` is a path.
2. `ReportCellSize` replies `ReportCellSize=<height>;<width>[;<scale>]` with decimal numbers, height first.
3. `ReportVariable=<b64 name>` replies `ReportVariable=<b64 value>`.
4. `Capabilities` replies `Capabilities=<features>`, a run of codes such as `T3CwLrM`. The spec gives `F` to both focus reporting and file transfer, so `F` is ambiguous.
5. `ShellIntegrationVersion` with a version lower than iTerm2's own prompts the user to upgrade.
6. `MultipartFile=` / `FilePart=` / `FileEnd` need iTerm2 3.5 or later.
7. `SetColors=tab=default` restores the system tab colour.
8. In Konsole, OSC 50 changes cursor settings only: `CursorShape`, `BlinkingCursorEnabled`, `AnimatingCursorEnabled`, `CustomCursorColor`.
9. In xterm, OSC 50 sets the font. `#<n>`, `#+<n>` and `#-<n>` index the font menu, and `?` queries. `allowFontOps` can disable all of it.
10. Konsole also handles `File=`, the multipart form and `ReportCellSize`.
11. **(to confirm)** WezTerm supports `SetUserVar` and the multipart form; VS Code's terminal handles some of `SetMark` and `CurrentDir`.
12. code-gty (the VS Code extension and the gty app) implements these sequences: the replies (`ReportCellSize`, `Capabilities`, `ReportVariable`, OSC 50 `?`), the tab-look commands (`CursorShape`, `SetColors`, `HighlightCursorLine`, `SetProfile`, OSC 50 sets, Konsole's cursor forms), `SetMark`, `CurrentDir`, `RemoteHost`, `SetUserVar`, the clipboard and notification commands, `RequestAttention`, `File=` with `inline=0` and the multipart form (a download, after the user agrees), `AddAnnotation`/`AddHiddenAnnotation`, and `OpenURL`. `UnicodeVersion` is accepted and ignored (one width table), and `ShellIntegrationVersion` is accepted with no effect. gty also has its own `Gty.Ctl=` key, which other terminals ignore. See [PLAN-osc1337-osc50-control.md](PLAN-osc1337-osc50-control.md); what it does in a real run is for step 8 here to record.

## 3. Decisions

- **D1. Groups are named after the sequence: `osc1337` and `osc50`.** All new OSC 1337 tests go in `osc1337`, including the image and notification ones. The existing `iterm_image` keeps its id and stays in `graphics`. A comment above each `reg()` names the terminals that implement it, for example `# iTerm2; also Konsole`.
- **D2. The default run avoids lasting side effects.** Temporary effects are fine: anything the script restores, anything that ends with the terminal session (marks, annotations, images), notifications, and clipboard writes (as the existing `osc52` does).
- **D3. Two kinds of opt-in tests: `perf` and `persistent`.** `perf` floods the terminal. `persistent` tests can leave something behind that the script cannot undo. Neither runs by default (§4.4).
- **D4. The profile switch is opt-in and takes the profile name from the user**, who verifies the result by eye (§4.5).
- **D5. Queried values are not printed** for `ReportVariable`, only their length (as `osc52_query` does).
- **D6. `visual()` runs `cleanup` in a `finally` block**, so state is restored even on Ctrl+C.
- **D7. `decstr` and `ris` are default tests**, in a new group `reset`, registered after every other default test. `ris` is the one exception to D2: it usually clears the screen and may clear scrollback.
- **D8. Every run can get back.** `exec` mode restores the initial state when it ends, and `--reset` returns a terminal to its default state at any time (§4.6).
- **D9. `--log FILE` keeps a copy of the run that is safe to `cat`; `--raw-log FILE` keeps every byte sent** (§4.7).

## 4. The tests

All OSC 1337 rows are sent as `OSC 1337 ; <body> ST`. Rows marked † are `persistent`.

### 4.1 Automated (5)

| id | group | sends | judgement |
|---|---|---|---|
| `osc1337_cellsize` | osc1337 | `ReportCellSize` | PASS with width, height and scale |
| `osc1337_capabilities` | osc1337 | `Capabilities` | PASS listing the codes; note that `F` is ambiguous |
| `osc1337_variable` | osc1337 | `ReportVariable=<b64 "session.name">` | PASS with the value's length, including 0 |
| `osc1337_unicode_version` | osc1337 | `UnicodeVersion=8`, then `9` | see below |
| `osc50_font_query` | osc50 | `OSC 50 ; ? ST` | PASS with the font name |

`osc1337_unicode_version` needs its own run function. It sends `UnicodeVersion=push`, then for each version prints `👍` at column 1 and asks the cursor position, and sends `UnicodeVersion=pop` in a `finally` block. One cell under 8 and two under 9 is PASS. The same width under both is UNSUPPORTED. Anything else is FAIL.

### 4.2 Observed: group `osc1337` (20)

| id | body | expected | cleanup |
|---|---|---|---|
| `osc1337_cursorshape` | `CursorShape=0`, `1`, `2`, with pauses | block, bar, underline | `CSI 0 SP q` |
| `osc1337_setmark` | `SetMark`, then a screenful of lines | "jump to mark" returns to the labelled line | none |
| `osc1337_currentdir` | `CurrentDir=<temp dir>` | a new tab opens in the temp dir | `CurrentDir=<cwd>` |
| `osc1337_remotehost` | `RemoteHost=<user>@<host>`, real values | title or status bar shows them | none |
| `osc1337_shellintegration` | `ShellIntegrationVersion=9999;bash` | no upgrade prompt, no stray text | none |
| `osc1337_uservar` | `SetUserVar=termseq=<b64>` | `\(user.termseq)` in a badge shows the value | set to empty |
| `osc1337_notify` | `Notification=title=<b64>;message=<b64>` | desktop notification | none |
| `osc1337_attention` | `RequestAttention=yes` | Dock or taskbar keeps asking | `RequestAttention=no` |
| `osc1337_attention_once` | `RequestAttention=once` | one bounce | none |
| `osc1337_fireworks` | `RequestAttention=fireworks` | fireworks at the cursor | none |
| `osc1337_copy` | `Copy=:<b64>` | paste gives `termseq-copy` | none |
| `osc1337_copyto` | `CopyToClipboard=`, text, `EndCopy` | paste gives the text | `EndCopy`, sent before the prompt |
| `osc1337_download` † | `File=inline=0;name=<b64>;size=<n>:<b64 PNG>` | `termseq-test.png` in Downloads | tell the user to delete it |
| `osc1337_multipart` | `MultipartFile=inline=1;…`, `FilePart=` in 200-character chunks, `FileEnd` | the same gradient as `iterm_image` | none |
| `osc1337_annotation` | `AddAnnotation=termseq note` | annotation window opens | none |
| `osc1337_annotation_hidden` | `AddHiddenAnnotation=termseq note` | text is marked, no window opens | none |
| `osc1337_cursorline` † | `HighlightCursorLine=yes` | cursor line is highlighted | `HighlightCursorLine=no` |
| `osc1337_setcolors` | `SetColors=tab=f00` | tab turns red | `SetColors=tab=default` |
| `osc1337_setprofile` † | `SetProfile=<name>` (§4.5) | the named profile applies | none |
| `osc1337_openurl` † | `OpenURL=:<b64 https://example.com>` | permission prompt, then the page | none |

`osc1337_notify` reuses `_notify()`. The two `attention` tests need the same "switch to another window" countdown.

### 4.3 Observed: group `osc50` (4)

| id | sends | expected | cleanup |
|---|---|---|---|
| `osc50_font_set` | `OSC 50 ; fixed ST` | font changes | restore the queried font |
| `osc50_font_menu` | `#2`, `#+`, `#-`, with pauses | font size steps | restore the queried font |
| `osc50_cursorshape` | `CursorShape=0`, `1`, `2` | block, bar, underline | `CSI 0 SP q` |
| `osc50_cursorcolor` | `CustomCursorColor=#ff0000` | red cursor | `OSC 112 ST` |

The two font tests query the font first. If there is no reply they return SKIP and change nothing, because the script could not restore it.

On xterm the two cursor tests are read as font names, and on Konsole the two font tests are ignored. Each `behavior` text and code comment says which terminals the test is meant for.

### 4.4 The `persistent` tests (4)

| id | what can be left behind |
|---|---|
| `osc1337_download` | a file in Downloads |
| `osc1337_cursorline` | the highlight stays off for the session, even if your profile had it on |
| `osc1337_openurl` | a browser tab and history entry; possibly a saved permission |
| `osc1337_setprofile` | the switched profile |

How they are selected:

| command | runs persistent tests? |
|---|---|
| `termseq.py` (default) | no |
| `termseq.py osc1337` (any ordinary group) | no; prints which ids it left out |
| `termseq.py osc1337_download` (by id) | that one |
| `termseq.py persistent` | all four |
| `termseq.py all` | yes, and `perf` too, as `all` does today |

### 4.5 `osc1337_setprofile`

The user gives only the profile name:

```sh
termseq.py -m exec osc1337_setprofile --profile Name
```

The script sends `OSC 1337 ; SetProfile=Name ST`. Without `--profile` the test returns SKIP and says to pass it. The end-of-run restore (§4.6) switches back if the terminal reported the old profile's name; otherwise the script says to switch back by hand.

### 4.6 Reset tests and restoring state

| id | kind | does | PASS when |
|---|---|---|---|
| `decstr` | automated | turns on application cursor keys (`?1h`), hides the cursor (`?25l`), sends `CSI ! p`, queries both with DECRQM | `?1` is off and `?25` is on |
| `ris` | automated | turns on `?1h` and bracketed paste (`?2004h`), sends `ESC c`, queries both | both are off |

Without DECRQM replies a test returns UNSUPPORTED. What each reset covers varies by terminal **(to confirm)**. Being automated, both also run with `-u`. The end-of-run summary is printed after `ris`, so results survive it, but the per-test output above may not.

**Initial state** (as it was before the run). At the start of `exec`, save what can be queried; at the end, in a `finally` block, put it back:

| state | saved with |
|---|---|
| DEC modes the script touches | DECRQM |
| cursor style | DECRQSS |
| foreground, background, cursor colours | `OSC 10/11/12 ; ?` |
| font | `OSC 50 ; ?` |
| window title | `CSI 22 ; 0 t` (push) |
| profile name | `ReportVariable` of `profileName` **(to confirm)** |

The restore sends DECSTR first and then the saved values. It does not send RIS, which would wipe the results. It replaces the fixed string in the current Ctrl+C handler.

**Default state** (the terminal's own defaults), usable even after a crashed or killed run:

- `termseq.py --reset`: DECSTR, then turns off the modes the script uses and resets cursor style and colours.
- `termseq.py --reset hard`: the same, then RIS.

**What cannot be reverted:** a downloaded file, an opened browser tab and clipboard contents. The cursor line highlight cannot be queried, and a profile can only be restored if the terminal reports its name; the script says so when it cannot.

### 4.7 Logging

```sh
termseq.py -m exec --log termseq.log
cat termseq.log
```

The log holds everything the script prints: descriptions, test text, prompts, the user's answers, results and the summary. It works in both modes.

Control sequences are **not** copied, or `cat` would run them again (RIS would clear the screen, queries would type replies into the shell). Only colour and text style (SGR) is kept, and `--no-color` drops that too. What each test sent stays readable in its `sends:` line. Images and `perf` payloads are not logged.

The file is appended to, with a dated header for each run, and flushed on every write so it survives a crash or Ctrl+C.

**`--raw-log FILE`** records everything the script writes to the terminal, unfiltered: all control sequences, image data, `perf` payloads and the restore sequences. Terminal replies and typed input are not added. It can be used with or without `--log`, and also appends.

```sh
termseq.py -m exec --raw-log termseq.raw
less termseq.raw      # or cat -v: shows the sequences without running them
cat termseq.raw       # replays them, including resets, font and profile changes
```

The `--help` text for the option warns that `cat` replays the file. With `perf` tests the file grows by `--perf-mib` for every run of every workload (60 MiB with the defaults). The two options must name different files.

## 5. Code changes

1. Helpers, beside `png()`:

   ```python
   def b64(data) -> str:
       return base64.b64encode(data.encode() if isinstance(data, str) else data).decode()

   def o1337(body: str) -> str:
       return f"{OSC}1337;{body}{ST}"

   _END = r"(?:\x07|\x1b\\)"   # a reply may end in BEL or ST
   ```

2. `visual()`: wrap `ask()` in `try` / `finally: cleanup()` (D6). This also covers existing tests.
3. `T` gets a field `opt_in: str = ""` (`""`, `"perf"` or `"persistent"`) and, for persistent tests, `leaves: str = ""` (the text in §4.4). The six `perf` tests get `opt_in="perf"`, replacing the `t.group != "perf"` check in `main()`.
4. `select_tests()`: an ordinary group name skips opt-in tests and reports them; `persistent` selects by `opt_in`. Ids and `all` behave as today.
5. `--help`: add a section, built from `REGISTRY` so it cannot go out of date:

   ```
   opt-in tests (not run by default):
     perf         floods the terminal with output to time it
       perf_latency perf_ascii perf_unicode perf_sgr perf_cursor perf_sync
     persistent   can leave something behind
       osc1337_download      a file in Downloads
       ...
   ```

   Name `persistent` and `perf` in the help text of the `tests` argument too.
6. `--list`: mark opt-in tests with `(perf)` or `(persistent)`.
7. `--profile NAME` in `main()`, stored in a module global as the `--perf-*` options are.
8. New `# ---- osc1337` and `# ---- osc50` sections after `graphics`. Placeholders in `seq` use `<…>`, so `show()` omits the hex dump.
9. Module docstring: describe the opt-in kinds and the new options, and correct "termseq.py … all tests".
10. `save_state()` and `restore_state()` around the test loop in `main()`, the `--reset` option, and a `# ---- reset` section registered last before `perf` (§4.6).
11. `--log FILE`: wrap `sys.stdout` in a tee that filters what goes to the file and passes `fileno()` and `isatty()` through. `ask()` and `offer_retry()` write the typed answer to the log. `_perf_write()` uses `os.write`, so its payloads bypass the tee.
12. `--raw-log FILE`: the same tee writes the unfiltered text to a second file. `_perf_write()` adds its payload there after the timed section, so logging does not change the timings.

## 6. Order of work

| step | work | done when |
|---|---|---|
| 1 | Opt-in mechanism, `--help`, `--list`, `visual()` change | the default run is the same set of tests as before |
| 2 | Helpers and the 5 automated tests | they pass the fake-terminal check below |
| 3 | Observed tests that restore nothing | described correctly in info mode |
| 4 | Observed tests with cleanup | Ctrl+C at the prompt still restores |
| 5 | `osc1337_setprofile` and `--profile` | the named profile is sent |
| 6 | `decstr`, `ris`, save and restore, `--reset` | a run ended by Ctrl+C leaves the saved state in place |
| 7 | `--log`, `--raw-log` | `cat` of a `--log` file leaves the screen and settings alone; a `--raw-log` file holds the sequences byte for byte |
| 8 | Run in real terminals and fix what differs | results recorded |

**Checks**

- After `-m exec --log`, the log contains no escape sequence other than SGR.
- A `--raw-log` file from the fake terminal check equals, byte for byte, what the pseudo-terminal received (allowing for LF to CR LF).
- `python3 termseq.py --list` shows 31 more tests than before.
- The default run gains 27 tests and includes no `perf` or `persistent` test.
- `python3 termseq.py --help` names all opt-in tests.
- `python3 termseq.py osc1337 osc50` (info mode) prints every description and sends nothing.
- **Fake terminal:** a throwaway script runs `termseq.py -m exec -u` on a pseudo-terminal (`pty.fork`), answers each query with a canned reply and DA1, and checks PASS. Run it again answering only DA1, and check UNSUPPORTED.
- **Real terminals:** iTerm2 (needs a Mac), WezTerm, Konsole and xterm for support; and any other terminal to hand to check that unsupported sequences leave no stray text or changed state. Append the summaries to the results block at the end of the script.

## 7. Risks

- **Some cleanups are unproven (to confirm):** `CSI 0 SP q` after the two `CursorShape` tests, `OSC 112` after `osc50_cursorcolor`, and `tab=default` where a profile sets its own tab colour. If one does not restore, that test becomes `persistent`.
- **`ShellIntegrationVersion=9999`** may be remembered by iTerm2 **(to confirm)**. If so, it becomes `persistent`.
- **A passing "observed" test can be weak.** `osc1337_shellintegration` and `osc1337_remotehost` have little visible effect. Expect SKIP outside iTerm2.
- **`ReportVariable` may be refused or answered late** by iTerm2 if it asks the user first **(to confirm)**; a late reply after DA1 would read as UNSUPPORTED.
- **The `SetProfile` syntax** is printed without a `;` after 1337 on the iTerm2 page. This plan assumes that is a typo **(to confirm)**.
- **Without a Mac**, most OSC 1337 tests can be checked for syntax and for harmlessness, not for correct behaviour.
