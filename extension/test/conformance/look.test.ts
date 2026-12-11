// The effect of the observed termseq tests this step covers (PLAN-osc1337-osc50-control
// §5.2, §5.7, §11 step 3), on a real sidecar: a shell prints exactly what
// termseq.py prints, and the session's engine state, the config pushed to
// the page, the bytes injected into the stream and the tab colour are checked.
// The look itself (the cursor, the band, the font on screen, the dot on the
// tab) is for a person: the harness cannot judge observed tests.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { HostEngine } from '../../src/engine/hostEngine';
import type { HostToWebview, WebviewConfig } from '../../src/shared/messages';
import { RenderState } from '../../vt/render';
import { BIN, RealSession, startRealSession, until } from './realSession';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const skip = !BIN ? 'needs the sidecar' : false;

/** printf-escaped text: ESC, BEL, `\`. */
const pf = (s: string) => s.replaceAll('\\', '\\\\').replaceAll(ESC, '\\033').replaceAll('\x07', '\\007').replaceAll("'", `'\\''`);
const o1337 = (body: string) => `${ESC}]1337;${body}${ST}`;
const o50 = (body: string) => `${ESC}]50;${body}${ST}`;

async function run(sequences: string[], settings: Record<string, unknown> = {}): Promise<RealSession> {
  // `done` last, so what came before has been processed when it is on the screen.
  const script = `stty -echo; printf '${sequences.map(pf).join('')}'; printf 'done\\n'; sleep 10`;
  const s = await startRealSession({
    command: '/bin/sh',
    args: ['-c', script],
    cwd: tmpdir(),
    settings: { 'codeGty.fontFamily': 'Mono, monospace', 'codeGty.fontSize': 13, ...settings },
    metrics: { cellWidth: 9, cellHeight: 18, dpr: 1 },
  });
  await until(() => /done/.test(s.session.screenText()), 15000, 'the output after the sequences');
  return s;
}

const engine = (s: RealSession) => (s.session as unknown as { engine: HostEngine }).engine;
const cursor = (s: RealSession) => {
  const e = engine(s);
  const rs = new RenderState(e.vt);
  try {
    rs.update(e.term);
    const c = rs.cursor();
    return { style: c.style, blinking: c.blinking };
  } finally {
    rs.dispose();
  }
};
const configs = (s: RealSession) => s.posts.filter((p): p is Extract<HostToWebview, { type: 'config' }> => p.type === 'config').map((p) => p.config);
const lastConfig = (s: RealSession): WebviewConfig => configs(s).at(-1)!;
/** What the host injected into the stream (no flow-control credit), without the CANs that cancel consumed sequences. */
const injected = (s: RealSession) =>
  s.posts
    .filter((p): p is Extract<HostToWebview, { type: 'output' }> => p.type === 'output' && p.ack === false)
    .map((p) => Buffer.from(p.data).toString('latin1'))
    .join('')
    .replaceAll('\x18', '');

const clean = (s: RealSession) => {
  // Nothing of the consumed sequences is left on the screen.
  assert.equal(s.session.screenText().trim(), 'done');
  assert.deepEqual(s.errors, []);
};

test('osc1337_cursorshape: 0, 1, 2, then the cleanup CSI 0 SP q', { skip }, async () => {
  const s = await run([o1337('CursorShape=0'), o1337('CursorShape=1'), o1337('CursorShape=2')]);
  try {
    assert.equal(injected(s), `${ESC}[2 q${ESC}[6 q${ESC}[4 q`);
    assert.deepEqual(cursor(s), { style: 'underline', blinking: false });
    clean(s);
  } finally {
    s.dispose();
  }
  const t = await run([o1337('CursorShape=1'), `${ESC}[0 q`]);
  try {
    assert.deepEqual(cursor(t), { style: 'block', blinking: false });
  } finally {
    t.dispose();
  }
});

test('osc1337_cursorshape with cursorBlinking on gives the blinking forms', { skip }, async () => {
  const s = await run([o1337('CursorShape=0'), o1337('CursorShape=1'), o1337('CursorShape=2')], { 'terminal.integrated.cursorBlinking': true });
  try {
    assert.equal(injected(s), `${ESC}[1 q${ESC}[5 q${ESC}[3 q`);
    assert.deepEqual(cursor(s), { style: 'underline', blinking: true });
  } finally {
    s.dispose();
  }
});

test('osc1337_setcolors: tab=f00 then tab=default reach the platform; fg, bg and palette reach the engine', { skip }, async () => {
  const s = await run([o1337('SetColors=tab=f00'), o1337('SetColors=fg=00ff00'), o1337('SetColors=blue=010203'), o1337('SetColors=selbg=445566'), o1337('SetColors=tab=default')]);
  try {
    assert.deepEqual(s.tabColors, ['#ff0000', undefined]);
    assert.equal(injected(s), `${ESC}]10;rgb:00/ff/00${ST}${ESC}]4;4;rgb:01/02/03${ST}`);
    assert.equal(engine(s).term.foreground, 0x00ff00);
    assert.equal(engine(s).term.palette()[4], 0x010203);
    assert.deepEqual(lastConfig(s).colors, { selectionBackground: '#445566' });
    clean(s);
  } finally {
    s.dispose();
  }
});

test('osc1337_cursorline: yes, then the cleanup no', { skip }, async () => {
  const s = await run([o1337('HighlightCursorLine=yes')]);
  try {
    assert.equal(lastConfig(s).highlightCursorLine, true);
    clean(s);
  } finally {
    s.dispose();
  }
  const t = await run([o1337('HighlightCursorLine=yes'), o1337('HighlightCursorLine=no')]);
  try {
    assert.deepEqual(configs(t).map((c) => c.highlightCursorLine).slice(-2), [true, false]);
  } finally {
    t.dispose();
  }
});

test('osc50_font_set: the font is set, and the queried font puts it back', { skip }, async () => {
  const s = await run([o50('?'), o50('fixed'), o50('?')]);
  try {
    // `Mono, monospace:size=13`, then `fixed:size=13`.
    assert.deepEqual(s.inputs, [`${ESC}]50;Mono, monospace:size=13${ST}`, `${ESC}]50;fixed:size=13${ST}`]);
    assert.equal(lastConfig(s).fontFamily, 'fixed');
    assert.equal(lastConfig(s).fontSize, 13);
    clean(s);
  } finally {
    s.dispose();
  }
  const t = await run([o50('fixed:size=20'), o50('Mono, monospace:size=13')]);
  try {
    assert.equal(lastConfig(t).fontFamily, 'Mono, monospace');
    assert.equal(lastConfig(t).fontSize, 13);
  } finally {
    t.dispose();
  }
});

test('osc50_font_menu: #2, #+, #-', { skip }, async () => {
  const s = await run([o50('#2'), o50('#+'), o50('#-')]);
  try {
    const sizes = configs(s).map((c) => `${c.fontFamily}|${c.fontSize}`);
    assert.deepEqual(sizes.slice(-3), ["'JetBrainsMono Nerd Font Mono', monospace|13", "'JetBrainsMono Nerd Font Mono', monospace|14", "'JetBrainsMono Nerd Font Mono', monospace|13"]);
    clean(s);
  } finally {
    s.dispose();
  }
});

test('osc50_cursorshape: Konsole CursorShape 0, 1, 2, then the cleanup CSI 0 SP q', { skip }, async () => {
  const s = await run([o50('CursorShape=0'), o50('CursorShape=1'), o50('CursorShape=2')]);
  try {
    assert.equal(injected(s), `${ESC}[2 q${ESC}[6 q${ESC}[4 q`);
    assert.deepEqual(cursor(s), { style: 'underline', blinking: false });
    clean(s);
  } finally {
    s.dispose();
  }
});

test('osc50_cursorcolor: CustomCursorColor=#ff0000, then OSC 112', { skip }, async () => {
  const s = await run([o50('CustomCursorColor=#ff0000')]);
  try {
    assert.equal(injected(s), `${ESC}]12;rgb:ff/00/00${ST}`);
    assert.equal(engine(s).term.cursorColor, 0xff0000);
    clean(s);
  } finally {
    s.dispose();
  }
  const t = await run([o50('CustomCursorColor=#ff0000'), `${ESC}]112${ST}`]);
  try {
    assert.notEqual(engine(t).term.cursorColor, 0xff0000);
  } finally {
    t.dispose();
  }
});
