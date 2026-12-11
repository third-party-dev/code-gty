// What libghostty-vt does with the sequences PLAN-osc1337-osc50-control acts
// on (step 1's checks, §2 fact 2, §4.1, §5.3, §5.6). Later steps rely on
// these; if a libghostty-vt update changes one, the plan's assumption must be
// revisited.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { E, OK, S, Vt } from '../../vt/core';
import { loadVtSync } from '../../vt/loader';
import { Terminal } from '../../vt/terminal';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const mod = new WebAssembly.Module(readFileSync(WASM));
const load = (): Vt => loadVtSync(mod, { trackLeaks: true });
const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';

function recorder() {
  const vt = load();
  const events: string[] = [];
  const t = Terminal.create(vt, {
    cols: 80,
    rows: 24,
    unknownMaxBytes: 4096,
    effects: {
      writePty: (d) => events.push(`reply:${Buffer.from(d).toString('latin1')}`),
      titleChanged: (s) => events.push(`title:${s}`),
      pwdChanged: (s) => events.push(`pwd:${s}`),
      bell: () => events.push('bell'),
      size: () => ({ rows: 24, cols: 80, cellWidth: 9, cellHeight: 18 }),
      clipboardWrite: (r) => (events.push(`clip:${r.location}:${Buffer.from(r.contents[0]?.data ?? []).toString()}`), { result: 'SUCCESS' }),
      desktopNotification: (a, b) => events.push(`notify:${a}|${b}`),
      unknownSequence: (s) => events.push(`unknown:${Buffer.from(s.content).toString()}:${s.kind === 'osc' ? s.terminator : ''}`),
      reset: () => events.push('reset'),
    },
  });
  const run = (text: string) => {
    events.length = 0;
    t.write(text);
    return [...events];
  };
  return { t, run };
}

test('fact 2: libghostty-vt leaves every OSC 50 form to unknownSequence', () => {
  const { t, run } = recorder();
  for (const body of ['?', 'Monospace:size=12', 'xft:Mono', '#+2', '#-', '#0', '#', '#3', 'CursorShape=1', 'BlinkingCursorEnabled=1', 'CustomCursorColor=#ff0000', 'UseCustomCursorColor=0']) {
    assert.deepEqual(run(`${ESC}]50;${body}${ST}`), [`unknown:50;${body}:st`], body);
  }
  assert.deepEqual(run(`${ESC}]50;?${BEL}`), ['unknown:50;?:bel']);
  t.dispose();
});

test('fact 2: libghostty-vt consumes OSC 1337 itself, so it never reaches unknownSequence', () => {
  // Not as the plan assumed: every `1337;…` body is swallowed. Only
  // CurrentDir (as OSC 7) and Copy (as OSC 52) have an effect. The host
  // engine has to classify OSC 1337 before libghostty-vt sees it (§14.6).
  const { t, run } = recorder();
  const silent = [
    'ReportCellSize',
    'Capabilities',
    'ReportVariable=bmFtZQ==',
    'UnicodeVersion=9',
    'ShellIntegrationVersion=1;shell=bash',
    'CursorShape=1',
    'SetColors=fg=ff0000',
    'HighlightCursorLine=yes',
    'ClearScrollback',
    'SetProfile=Presenter',
    'RemoteHost=u@h',
    'SetUserVar=a=Yg==',
    'SetMark',
    'CopyToClipboard=',
    'EndCopy',
    'Notification=message=hi',
    'RequestAttention=yes',
    'OpenURL=:aHR0cDovL3g=',
    'AddAnnotation=hi',
    'AddHiddenAnnotation=hi',
    'StealFocus',
    'Gty.Ctl=e30=',
    'NoSuchCommand',
  ];
  for (const body of silent) assert.deepEqual(run(`${ESC}]1337;${body}${ST}`), [], body);
  assert.deepEqual(run(`${ESC}]1337;CurrentDir=/tmp${ST}`), ['pwd:/tmp']);
  assert.deepEqual(run(`${ESC}]1337;Copy=:aGk=${ST}`), ['clip:standard:hi']);
  // iTerm2's documented SetProfile example omits the ';': that one is unknown.
  assert.deepEqual(run(`${ESC}]1337SetProfile=x${ST}`), ['unknown:1337SetProfile=x:st']);
  t.dispose();
});

test('§4.1: the reset effect fires on RIS, not on DECSTR', () => {
  const { t, run } = recorder();
  assert.deepEqual(run(`${ESC}[!p`), []);
  assert.deepEqual(run(`${ESC}c`), ['reset']);
  assert.deepEqual(run(`${ESC}[?1049h${ESC}c`), ['reset']);
  t.dispose();
});

test('§5.3/§5.6: libghostty-vt has tracked grid references that follow text into scrollback', () => {
  // Not wrapped in vt/*.ts yet. Signatures (from the module and this test):
  //   ghostty_terminal_grid_ref_track(terminal, const GhosttyPoint*, GhosttyTrackedGridRef* out) -> result
  //   ghostty_tracked_grid_ref_point(tracked, GhosttyPointTag, GhosttyPointCoordinate* out) -> result
  //   ghostty_tracked_grid_ref_has_value(tracked) -> bool; ghostty_tracked_grid_ref_free(tracked)
  const vt = load();
  const ex = vt.ex as unknown as Record<string, (...a: number[]) => number>;
  const t = Terminal.create(vt, { cols: 20, rows: 5, scrollbackLines: 100 });
  t.write('l0\r\nl1\r\nMARK\r\nl3');
  const tracked = vt.withScratch((take) => {
    const p = take(S.GhosttyPoint.size);
    vt.u8.fill(0, p, p + S.GhosttyPoint.size);
    vt.dv.setInt32(p + S.GhosttyPoint.f.tag, E.GhosttyPointTag.ACTIVE, true);
    const c = p + S.GhosttyPoint.f.value + S.GhosttyPointValue.f.coordinate;
    vt.dv.setUint16(c + S.GhosttyPointCoordinate.f.x, 1, true);
    vt.dv.setUint32(c + S.GhosttyPointCoordinate.f.y, 2, true);
    const out = take(4);
    assert.equal(ex.ghostty_terminal_grid_ref_track(t.handle, p, out), OK);
    return vt.dv.getUint32(out, true);
  });
  const at = (tag: number) =>
    vt.withScratch((take) => {
      const out = take(S.GhosttyPointCoordinate.size);
      if (ex.ghostty_tracked_grid_ref_point(tracked, tag, out) !== OK) return undefined;
      return `${vt.dv.getUint16(out + S.GhosttyPointCoordinate.f.x, true)},${vt.dv.getUint32(out + S.GhosttyPointCoordinate.f.y, true)}`;
    });
  assert.equal(at(E.GhosttyPointTag.ACTIVE), '1,2');
  assert.equal(at(E.GhosttyPointTag.SCREEN), '1,2');
  for (let i = 0; i < 10; i++) t.write(`\r\nmore${i}`);
  // Scrolled off the active area: still the same row of the screen, now in history.
  assert.equal(at(E.GhosttyPointTag.ACTIVE), undefined);
  assert.equal(at(E.GhosttyPointTag.SCREEN), '1,2');
  assert.equal(at(E.GhosttyPointTag.HISTORY), '1,2');
  assert.equal(ex.ghostty_tracked_grid_ref_has_value(tracked), 1);
  // Erased with the scrollback (RIS here): the reference goes empty.
  t.write(`${ESC}c`);
  assert.equal(ex.ghostty_tracked_grid_ref_has_value(tracked), 0);
  assert.equal(at(E.GhosttyPointTag.SCREEN), undefined);
  ex.ghostty_tracked_grid_ref_free(tracked);
  t.dispose();
});
