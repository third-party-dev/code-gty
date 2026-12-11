// How a tab looks (PLAN-osc1337-osc50-control step 3, §5.2 and §5.7): the
// translations of D5 byte for byte and in place, the config overrides, OSC 50
// fonts (query -> set round trip), Konsole's cursor keys, the tab colour,
// and the overrides surviving a reload. The session tests run
// core/session.ts with the real libghostty-vt engine and a fake platform,
// view and sidecar.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWebviewConfig } from '../../src/core/config';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import { CreateOptions, SessionHost, TerminalSession } from '../../src/core/session';
import type { Claimed, SidecarClient } from '../../src/core/sidecarClient';
import type { HostEngine } from '../../src/engine/hostEngine';
import {
  CLEAR_SCROLLBACK,
  decscusr,
  dynamicColor,
  hexColor,
  paletteColor,
  paletteIndex,
  parseColorValue,
  parseCursorShape,
  parseSetColors,
  RESET_CURSOR_COLOR,
  resolveColor,
} from '../../src/engine/translate';
import type { HostToWebview, WebviewConfig } from '../../src/shared/messages';
import { RenderState } from '../../vt/render';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const vtModule = new WebAssembly.Module(readFileSync(WASM));
const tick = () => new Promise((r) => setImmediate(r));
const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const CAN = '\x18';
const latin1 = (d: Uint8Array) => Buffer.from(d).toString('latin1');
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));

// ---- pure translations (byte for byte) ----------------------------------------------

test('DECSCUSR for CursorShape: block, bar, underline, steady and blinking', () => {
  assert.equal(decscusr('block', false), `${ESC}[2 q`);
  assert.equal(decscusr('block', true), `${ESC}[1 q`);
  assert.equal(decscusr('underline', false), `${ESC}[4 q`);
  assert.equal(decscusr('underline', true), `${ESC}[3 q`);
  assert.equal(decscusr('bar', false), `${ESC}[6 q`);
  assert.equal(decscusr('bar', true), `${ESC}[5 q`);
  assert.equal(parseCursorShape('0'), 'block');
  assert.equal(parseCursorShape('1'), 'bar');
  assert.equal(parseCursorShape('2'), 'underline');
  for (const v of ['3', '', 'x', '01', undefined]) assert.equal(parseCursorShape(v), undefined, String(v));
});

test('colour translations: OSC 10/11/12, OSC 4, OSC 112, CSI 3 J', () => {
  assert.equal(dynamicColor(10, 0xff8000), `${ESC}]10;rgb:ff/80/00${ST}`);
  assert.equal(dynamicColor(11, 0x000102), `${ESC}]11;rgb:00/01/02${ST}`);
  assert.equal(dynamicColor(12, 0xabcdef), `${ESC}]12;rgb:ab/cd/ef${ST}`);
  assert.equal(paletteColor(1, 0x112233), `${ESC}]4;1;rgb:11/22/33${ST}`);
  assert.equal(paletteColor(15, 0xffffff), `${ESC}]4;15;rgb:ff/ff/ff${ST}`);
  assert.equal(RESET_CURSOR_COLOR, `${ESC}]112${ST}`);
  assert.equal(CLEAR_SCROLLBACK, `${ESC}[3J`);
  assert.equal(hexColor(0x0a0b0c), '#0a0b0c');
});

test('SetColors values: RGB, RRGGBB, colour spaces, i:N; refused forms', () => {
  assert.deepEqual(parseColorValue('f80'), { rgb: 0xff8800 });
  assert.deepEqual(parseColorValue('FF8000'), { rgb: 0xff8000 });
  assert.deepEqual(parseColorValue('srgb:ff8000'), { rgb: 0xff8000 });
  assert.deepEqual(parseColorValue('p3:ff8000'), { rgb: 0xff8000 });
  assert.deepEqual(parseColorValue('rgb:f80'), { rgb: 0xff8800 });
  assert.deepEqual(parseColorValue('cs:srgb:ff8000'), { rgb: 0xff8000 });
  assert.deepEqual(parseColorValue('#ff8000'), { rgb: 0xff8000 });
  assert.deepEqual(parseColorValue('i:3'), { index: 3 });
  assert.deepEqual(parseColorValue('i:255'), { index: 255 });
  for (const v of ['', 'i:256', 'i:', 'ff80', 'ff80000', 'gg0000', 'hsl:0', 'red', 'default']) assert.equal(parseColorValue(v), undefined, v);
  assert.equal(resolveColor({ index: 2 }, [1, 2, 3]), 3);
  assert.equal(resolveColor({ index: 9 }, [1, 2, 3]), undefined);
  assert.equal(resolveColor({ rgb: 5 }, []), 5);
});

test('SetColors keys: fg, bg, curbg, selbg, selfg, curfg, palette names, preset, tab, ignored', () => {
  assert.deepEqual(parseSetColors('fg=ff0000'), { kind: 'dynamic', code: 10, color: { rgb: 0xff0000 } });
  assert.deepEqual(parseSetColors('bg=00ff00'), { kind: 'dynamic', code: 11, color: { rgb: 0x00ff00 } });
  assert.deepEqual(parseSetColors('curbg=0000ff'), { kind: 'dynamic', code: 12, color: { rgb: 0x0000ff } });
  assert.deepEqual(parseSetColors('selbg=111111'), { kind: 'override', name: 'selectionBackground', color: { rgb: 0x111111 } });
  assert.deepEqual(parseSetColors('selfg=i:7'), { kind: 'override', name: 'selectionForeground', color: { index: 7 } });
  assert.deepEqual(parseSetColors('curfg=222222'), { kind: 'override', name: 'cursorAccent', color: { rgb: 0x222222 } });
  assert.deepEqual(parseSetColors('black=000000'), { kind: 'palette', index: 0, color: { rgb: 0 } });
  assert.deepEqual(parseSetColors('white=ffffff'), { kind: 'palette', index: 7, color: { rgb: 0xffffff } });
  assert.deepEqual(parseSetColors('br_black=010101'), { kind: 'palette', index: 8, color: { rgb: 0x010101 } });
  assert.deepEqual(parseSetColors('br_white=fff'), { kind: 'palette', index: 15, color: { rgb: 0xffffff } });
  assert.deepEqual(parseSetColors('preset=Light'), { kind: 'preset', name: 'Light' });
  assert.deepEqual(parseSetColors('tab=ff0000'), { kind: 'tab', color: { rgb: 0xff0000 } });
  assert.deepEqual(parseSetColors('tab=default'), { kind: 'tab', color: undefined });
  for (const k of ['bold', 'link', 'match', 'underline', 'badge']) assert.deepEqual(parseSetColors(`${k}=ff0000`), { kind: 'ignored' }, k);
  for (const v of [undefined, '', 'fg', 'fg=', 'fg=zz', 'preset=', 'nope=ff0000', 'br_nope=ff0000', 'tab=zz']) assert.equal(parseSetColors(v), undefined, String(v));
  assert.equal(paletteIndex('red'), 1);
  assert.equal(paletteIndex('br_red'), 9);
  assert.equal(paletteIndex('orange'), undefined);
});

// ---- a session ---------------------------------------------------------------------------

class FakeView implements TerminalView {
  active = true;
  visible = true;
  title = '';
  posts: HostToWebview[] = [];
  private onMsg: ((raw: unknown) => void) | undefined;
  private onDisp: (() => void) | undefined;
  post(msg: HostToWebview): void {
    this.posts.push(msg);
  }
  reveal(): void {}
  dispose(): void {
    this.onDisp?.();
  }
  onMessage(fn: (raw: unknown) => void): Disposable {
    this.onMsg = fn;
    return { dispose: () => undefined };
  }
  onViewState(): Disposable {
    return { dispose: () => undefined };
  }
  onDispose(fn: () => void): Disposable {
    this.onDisp = fn;
    return { dispose: () => undefined };
  }
  send(msg: unknown): void {
    this.onMsg?.(msg);
  }
  lastConfig(): WebviewConfig | undefined {
    for (let i = this.posts.length - 1; i >= 0; i--) {
      const p = this.posts[i];
      if (p.type === 'config' || p.type === 'init') return p.config;
    }
    return undefined;
  }
}

class FakeSidecar {
  readonly persistent = true;
  spawned = 0;
  inputs: string[] = [];
  checkpoints: { id: number; meta: Record<string, unknown> }[] = [];
  claimed: Claimed | undefined;
  allocateId(): number {
    return 7;
  }
  spawnSession(): void {
    this.spawned++;
  }
  input(_id: number, d: Uint8Array | string): void {
    this.inputs.push(typeof d === 'string' ? d : latin1(d));
  }
  resize(): void {}
  ack(): void {}
  kill(): void {}
  forget(): void {}
  queryProcess(): void {}
  decode(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  checkpoint(id: number, _position: number, meta: object): void {
    this.checkpoints.push({ id, meta: JSON.parse(JSON.stringify(meta)) });
  }
  claim(): Promise<Claimed | undefined> {
    return Promise.resolve(this.claimed);
  }
}

function makeSession(settings: Record<string, unknown>, sidecar: FakeSidecar, tabColors: (string | undefined)[], options: CreateOptions = {}) {
  const read = (section: string, key: string) => settings[`${section}.${key}`];
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const platform: Platform = {
    os: 'linux',
    setting: <T>(key: string, fallback: T) => (read('codeGty', key) ?? fallback) as T,
    terminalSetting: <T>(key: string, fallback: T) => (read('terminal.integrated', key) ?? fallback) as T,
    webviewConfig: (layers) => buildWebviewConfig(read, 'linux', layers),
    workspaceName: 'ws',
    log,
    clipboard: { readText: async () => '', writeText: async () => undefined },
    windowFocused: () => true,
    colorScheme: () => 'dark',
    showMessage: <T extends MessageItem>() => Promise.resolve<T | undefined>(undefined),
    progress: () => ({ report: () => undefined, done: () => undefined }),
    openLink: async () => undefined,
    setTabColor: (_view, color) => void tabColors.push(color),
  };
  const host: SessionHost = {
    platform,
    extensionVersion: 'test',
    log,
    sidecar: async () => sidecar as unknown as SidecarClient,
    vtModule: () => vtModule,
    planLaunch: () => ({ shell: { command: '/bin/sh', args: [] }, env: {}, cwd: '/', shellIntegration: false }),
    onSessionFocused: () => undefined,
    onSessionClosed: () => undefined,
    onSequence: () => undefined,
    onStatusChanged: () => undefined,
    reopen: () => undefined,
    shuttingDown: false,
  };
  const view = new FakeView();
  const session = new TerminalSession(host, view, 1, options, !!options.claim);
  return { session, view };
}

async function start(settings: Record<string, unknown> = {}, sidecar = new FakeSidecar(), options: CreateOptions = {}) {
  const tabColors: (string | undefined)[] = [];
  const s = makeSession(settings, sidecar, tabColors, options);
  s.view.send({ type: 'ready' });
  s.view.send({ type: 'resize', cols: 80, rows: 24, cellWidth: 9, cellHeight: 18 });
  for (let i = 0; i < 200 && !(s.session.id !== 0 && (sidecar.spawned > 0 || sidecar.claimed)); i++) await tick();
  await tick();
  const engine = () => (s.session as unknown as { engine: HostEngine }).engine;
  let seen = s.view.posts.length;
  return {
    ...s,
    sidecar,
    tabColors,
    engine,
    /** Program output into the tab. */
    feed: (text: string) => s.session.onOutput(bytes(text)),
    /** The bytes the page was sent since the last call, and those of them the host injected (no flow-control credit; the CAN that cancels the consumed sequence left out). */
    forwarded: () => {
      const outs = s.view.posts.slice(seen).filter((p): p is Extract<HostToWebview, { type: 'output' }> => p.type === 'output');
      seen = s.view.posts.length;
      return { text: outs.map((o) => latin1(o.data)).join(''), injectedOnly: outs.filter((o) => o.ack === false).map((o) => latin1(o.data)).join('').replaceAll(CAN, '') };
    },
    /** Replies to the program since the last call. */
    replies: () => sidecar.inputs.splice(0),
    cursor: () => {
      const e = engine();
      const rs = new RenderState(e.vt);
      try {
        rs.update(e.term);
        const c = rs.cursor();
        return { style: c.style, blinking: c.blinking };
      } finally {
        rs.dispose();
      }
    },
    close: () => {
      s.session.kill();
      s.view.dispose();
    },
  };
}

test('CursorShape becomes DECSCUSR in place of the original, honouring cursorBlinking', async () => {
  for (const [blink, table] of [
    [false, { '0': ['block', 2], '1': ['bar', 6], '2': ['underline', 4] }],
    [true, { '0': ['block', 1], '1': ['bar', 5], '2': ['underline', 3] }],
  ] as const) {
    const s = await start({ 'terminal.integrated.cursorBlinking': blink });
    for (const [n, [style, code]] of Object.entries(table)) {
      s.forwarded();
      // BEL and ST: both consumed; text around it keeps its place.
      s.feed(`A${ESC}]1337;CursorShape=${n}${n === '1' ? BEL : ST}B`);
      const f = s.forwarded();
      assert.equal(f.text, `A${ESC}]${CAN}${ESC}[${code} qB`, `CursorShape=${n} blink=${blink}`);
      assert.equal(f.injectedOnly, `${ESC}[${code} q`);
      assert.deepEqual(s.cursor(), { style, blinking: blink }, `CursorShape=${n} blink=${blink}`);
    }
    s.close();
  }
});

test('CursorShape with a value it does not know changes nothing; DECSTR and CSI 0 SP q reset it', async () => {
  const s = await start();
  s.feed(`${ESC}]1337;CursorShape=1${ST}`);
  assert.equal(s.cursor().style, 'bar');
  s.forwarded();
  s.feed(`${ESC}]1337;CursorShape=7${ST}${ESC}]1337;CursorShape${ST}`);
  assert.equal(s.forwarded().injectedOnly, '');
  assert.equal(s.cursor().style, 'bar');
  s.feed(`${ESC}[!p`);
  assert.equal(s.cursor().style, 'block');
  s.feed(`${ESC}]1337;CursorShape=2${ST}${ESC}[0 q`);
  assert.equal(s.cursor().style, 'block');
  s.close();
});

test('SetColors fg, bg and curbg become OSC 10, 11 and 12', async () => {
  const s = await start();
  const term = () => s.engine().term;
  s.forwarded();
  s.feed(`${ESC}]1337;SetColors=fg=ff0000${ST}x${ESC}]1337;SetColors=bg=0f0${BEL}${ESC}]1337;SetColors=curbg=cs:srgb:0000ff${ST}`);
  const f = s.forwarded();
  assert.equal(
    f.text,
    `${ESC}]${CAN}${ESC}]10;rgb:ff/00/00${ST}x${ESC}]${CAN}${ESC}]11;rgb:00/ff/00${ST}${ESC}]${CAN}${ESC}]12;rgb:00/00/ff${ST}`,
  );
  assert.equal(f.injectedOnly, `${ESC}]10;rgb:ff/00/00${ST}${ESC}]11;rgb:00/ff/00${ST}${ESC}]12;rgb:00/00/ff${ST}`);
  assert.equal(term().foreground, 0xff0000);
  assert.equal(term().background, 0x00ff00);
  assert.equal(term().cursorColor, 0x0000ff);
  // Reset with OSC 110/111/112, as the plan says.
  s.feed(`${ESC}]110${ST}${ESC}]111${ST}${ESC}]112${ST}`);
  assert.notEqual(term().foreground, 0xff0000);
  assert.notEqual(term().background, 0x00ff00);
  assert.notEqual(term().cursorColor, 0x0000ff);
  s.close();
});

test('SetColors palette names become OSC 4; i:N reads the current palette', async () => {
  const s = await start();
  const palette = () => s.engine().term.palette();
  s.forwarded();
  s.feed(`${ESC}]1337;SetColors=red=ff8000${ST}${ESC}]1337;SetColors=br_white=010203${BEL}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}]4;1;rgb:ff/80/00${ST}${ESC}]4;15;rgb:01/02/03${ST}`);
  assert.equal(palette()[1], 0xff8000);
  assert.equal(palette()[15], 0x010203);
  // i:1 is the palette entry just set.
  s.feed(`${ESC}]1337;SetColors=fg=i:1${ST}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}]10;rgb:ff/80/00${ST}`);
  assert.equal(s.engine().term.foreground, 0xff8000);
  s.feed(`${ESC}]1337;SetColors=blue=i:15${ST}`);
  assert.equal(palette()[4], 0x010203);
  // Reset with OSC 104.
  s.feed(`${ESC}]104${ST}`);
  assert.notEqual(palette()[1], 0xff8000);
  s.close();
});

test('SetColors with a value it cannot read, an unknown key or a missing value changes nothing', async () => {
  const s = await start();
  s.forwarded();
  const before = s.session.settingsOverrides;
  s.feed(
    [
      'fg=zz',
      'fg=',
      'fg',
      'bg=ff00',
      'nope=ff0000',
      'selbg=ff00',
      'bold=ff0000',
      'link=ff0000',
      'match=ff0000',
      'underline=ff0000',
      'badge=ff0000',
      'preset=Nope',
      'tab=zz',
    ]
      .map((b) => `${ESC}]1337;SetColors=${b}${ST}`)
      .join('') + `${ESC}]1337;SetColors${ST}`,
  );
  assert.equal(s.forwarded().injectedOnly, '');
  assert.deepEqual(s.session.settingsOverrides, before);
  assert.deepEqual(s.tabColors, []);
  s.close();
});

test('SetColors selbg, selfg and curfg override the selection and cursor-text colours, per colour', async () => {
  const s = await start({ 'codeGty.colors': { background: '#101010', selectionBackground: '#303030' } });
  s.feed(`${ESC}]1337;SetColors=selbg=112233${ST}${ESC}]1337;SetColors=selfg=fff${ST}${ESC}]1337;SetColors=curfg=i:1${ST}`);
  const red = s.engine().term.palette()[1];
  assert.deepEqual(s.session.settingsOverrides, {
    'codeGty.colors': { selectionBackground: '#112233', selectionForeground: '#ffffff', cursorAccent: hexColor(red) },
  });
  // The page got them, merged with the settings' other colours.
  assert.deepEqual(s.view.lastConfig()?.colors, {
    background: '#101010',
    selectionBackground: '#112233',
    selectionForeground: '#ffffff',
    cursorAccent: hexColor(red),
  });
  // `gty unset colors` removes them all again.
  assert.ok(s.session.unsetOverride('colors').ok);
  assert.deepEqual(s.view.lastConfig()?.colors, { background: '#101010', selectionBackground: '#303030' });
  s.close();
});

test('SetColors preset applies only the colours of a named settings profile', async () => {
  const s = await start({
    'codeGty.settingsProfiles': {
      Light: { 'codeGty.colors': { background: '#fdfdfd', foreground: '#222222', red: 'not a colour' }, 'codeGty.fontSize': 30, 'codeGty.osc52': 'readWrite' },
      NoColors: { 'codeGty.fontSize': 30 },
      'SETTINGS_PATH:/etc/passwd': { 'codeGty.colors': { background: '#000001' } },
    },
  });
  s.feed(`${ESC}]1337;SetColors=preset=Nope${ST}${ESC}]1337;SetColors=preset=NoColors${ST}${ESC}]1337;SetColors=preset=__proto__${ST}`);
  assert.deepEqual(s.session.settingsOverrides, {});
  s.feed(`${ESC}]1337;SetColors=preset=Light${ST}`);
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.colors': { background: '#fdfdfd', foreground: '#222222' } });
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  assert.equal(s.session.settingsProfile, undefined);
  s.close();
});

test('SetColors tab asks the platform for a coloured dot, and default for the usual icon', async () => {
  const s = await start();
  s.feed(`${ESC}]1337;SetColors=tab=ff0000${ST}${ESC}]1337;SetColors=tab=0f0${ST}${ESC}]1337;SetColors=tab=i:1${ST}${ESC}]1337;SetColors=tab=default${ST}`);
  assert.deepEqual(s.tabColors, ['#ff0000', '#00ff00', hexColor(s.engine().term.palette()[1]), undefined]);
  s.close();
});

test('HighlightCursorLine overrides highlightCursorLine; other values are ignored', async () => {
  const s = await start();
  assert.equal(s.view.lastConfig()?.highlightCursorLine, false);
  s.feed(`${ESC}]1337;HighlightCursorLine=yes${ST}`);
  assert.equal(s.view.lastConfig()?.highlightCursorLine, true);
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.highlightCursorLine': true });
  s.feed(`${ESC}]1337;HighlightCursorLine=maybe${ST}${ESC}]1337;HighlightCursorLine${ST}`);
  assert.equal(s.view.lastConfig()?.highlightCursorLine, true);
  s.feed(`${ESC}]1337;HighlightCursorLine=no${BEL}`);
  assert.equal(s.view.lastConfig()?.highlightCursorLine, false);
  // The setting is the default; the tab follows it again after `unset`.
  s.session.unsetOverride('highlightCursorLine');
  const t = await start({ 'codeGty.highlightCursorLine': true });
  assert.equal(t.view.lastConfig()?.highlightCursorLine, true);
  t.feed(`${ESC}]1337;HighlightCursorLine=no${ST}`);
  assert.equal(t.view.lastConfig()?.highlightCursorLine, false);
  s.close();
  t.close();
});

test('ClearScrollback becomes CSI 3 J: scrollback goes, the screen stays', async () => {
  const s = await start();
  s.feed(Array.from({ length: 60 }, (_, i) => `line ${i}\r\n`).join(''));
  assert.ok(s.engine().term.scrollbackRows > 0);
  s.forwarded();
  s.feed(`${ESC}]1337;ClearScrollback${ST}after`);
  assert.equal(s.forwarded().text, `${ESC}]${CAN}${ESC}[3Jafter`);
  assert.equal(s.engine().term.scrollbackRows, 0);
  assert.ok(s.engine().term.totalRows > 0);
  s.close();
});

// ---- OSC 50 --------------------------------------------------------------------------------

const DEFAULT_FONT = "'IosevkaTerm Nerd Font Mono', monospace";

test('OSC 50 query then set is an exact round trip', async () => {
  for (const settings of [
    {},
    { 'codeGty.fontFamily': "'Fira Code', 'Noto Sans Mono', monospace", 'codeGty.fontSize': 13.5 },
    { 'codeGty.fontFamily': '"Cascadia Code", monospace', 'codeGty.fontSize': 9 },
    { 'codeGty.fontFamily': null, 'terminal.integrated.fontFamily': 'Menlo, Monaco, monospace', 'terminal.integrated.fontSize': 16 },
  ]) {
    const s = await start(settings);
    s.feed(`${ESC}]50;?${ST}`);
    const [reply] = s.replies();
    const m = /^\x1b\]50;(.*)\x1b\\$/s.exec(reply);
    assert.ok(m, reply);
    const before = { family: s.session.config().fontFamily, size: s.session.config().fontSize };
    assert.equal(reply, `${ESC}]50;${before.family}:size=${before.size}${ST}`);
    // Something else first, then the string the query gave.
    s.feed(`${ESC}]50;Hack:size=20${ST}`);
    assert.equal(s.session.config().fontFamily, 'Hack');
    assert.equal(s.session.config().fontSize, 20);
    s.feed(`${ESC}]50;${m[1]}${ST}`);
    assert.equal(s.session.config().fontFamily, before.family, JSON.stringify(settings));
    assert.equal(s.session.config().fontSize, before.size, JSON.stringify(settings));
    s.feed(`${ESC}]50;?${BEL}`);
    assert.deepEqual(s.replies(), [`${ESC}]50;${m[1]}${BEL}`]);
    // Through the page config, too.
    assert.equal(s.view.lastConfig()?.fontFamily, before.family);
    assert.equal(s.view.lastConfig()?.fontSize, before.size);
    s.close();
  }
});

test('OSC 50 set: family, family:size, xft: prefix; a size out of range changes nothing', async () => {
  const s = await start();
  s.feed(`${ESC}]50;Fira Code${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, 'Fira Code');
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.fontFamily': 'Fira Code' });
  s.feed(`${ESC}]50;xft:Hack:size=18${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, 'Hack');
  assert.equal(s.view.lastConfig()?.fontSize, 18);
  s.feed(`${ESC}]50;XFT:Iosevka, monospace${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, 'Iosevka, monospace');
  // A size only (empty family) sets the size alone.
  s.feed(`${ESC}]50;:size=11${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, 'Iosevka, monospace');
  assert.equal(s.view.lastConfig()?.fontSize, 11);
  // Out of range: neither the family nor the size changes.
  s.feed(`${ESC}]50;Courier:size=100${ST}${ESC}]50;Courier:size=5${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, 'Iosevka, monospace');
  assert.equal(s.view.lastConfig()?.fontSize, 11);
  // Control characters in a family are refused.
  s.feed(`${ESC}]50;Bad\x01Font${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, 'Iosevka, monospace');
  s.close();
});

test('OSC 50 menu: #+n and #-n step the size within 6..72; #0 and # go back to settings', async () => {
  const s = await start({ 'codeGty.fontSize': 14 });
  const size = () => s.view.lastConfig()?.fontSize;
  s.feed(`${ESC}]50;#+${ST}`);
  assert.equal(size(), 15);
  s.feed(`${ESC}]50;#+3${ST}`);
  assert.equal(size(), 18);
  s.feed(`${ESC}]50;#-${ST}`);
  assert.equal(size(), 17);
  s.feed(`${ESC}]50;#-10${ST}`);
  assert.equal(size(), 7);
  s.feed(`${ESC}]50;#-5${ST}`);
  assert.equal(size(), 6);
  s.feed(`${ESC}]50;#+100${ST}`);
  assert.equal(size(), 72);
  s.feed(`${ESC}]50;Hack:size=20${ST}`);
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.fontFamily': 'Hack', 'codeGty.fontSize': 20 });
  s.feed(`${ESC}]50;#0${ST}`);
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.equal(s.view.lastConfig()?.fontFamily, DEFAULT_FONT);
  assert.equal(size(), 14);
  s.feed(`${ESC}]50;Hack${ST}${ESC}]50;#${ST}`);
  assert.deepEqual(s.session.settingsOverrides, {});
  // Other overrides stay.
  s.session.setOverride('letterSpacing', 2);
  s.feed(`${ESC}]50;Hack:size=9${ST}${ESC}]50;#${BEL}`);
  assert.deepEqual(s.session.settingsOverrides, { 'terminal.integrated.letterSpacing': 2 });
  s.close();
});

test('OSC 50 menu entries #1, #2 are the bundled families; past the end, ignored', async () => {
  const { BUNDLED_FAMILIES } = await import('../../src/core/config');
  assert.equal(BUNDLED_FAMILIES.length, 2);
  const s = await start({ 'codeGty.fontSize': 14 });
  s.feed(`${ESC}]50;#2${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, `'${BUNDLED_FAMILIES[1]}', monospace`);
  s.feed(`${ESC}]50;#1${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, `'${BUNDLED_FAMILIES[0]}', monospace`);
  s.feed(`${ESC}]50;#3${ST}${ESC}]50;#99${ST}${ESC}]50;#x${ST}`);
  assert.equal(s.view.lastConfig()?.fontFamily, `'${BUNDLED_FAMILIES[0]}', monospace`);
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  // The query shows the entry, and sets it back.
  s.feed(`${ESC}]50;?${ST}`);
  assert.deepEqual(s.replies(), [`${ESC}]50;'${BUNDLED_FAMILIES[0]}', monospace:size=14${ST}`]);
  s.close();
});

// ---- Konsole ---------------------------------------------------------------------------------

test('Konsole CursorShape, BlinkingCursorEnabled, CustomCursorColor and UseCustomCursorColor are translated', async () => {
  const s = await start();
  const term = () => s.engine().term;
  s.forwarded();
  s.feed(`${ESC}]50;CursorShape=1${ST}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}[6 q`);
  assert.deepEqual(s.cursor(), { style: 'bar', blinking: false });
  // The blinking or steady form of the current shape.
  s.feed(`${ESC}]50;BlinkingCursorEnabled=1${ST}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}[5 q`);
  assert.deepEqual(s.cursor(), { style: 'bar', blinking: true });
  s.feed(`${ESC}]50;BlinkingCursorEnabled=0${BEL}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}[6 q`);
  // The shape the program set itself counts.
  s.feed(`${ESC}[4 q${ESC}]50;BlinkingCursorEnabled=1${ST}`);
  assert.equal(s.forwarded().injectedOnly.endsWith(`${ESC}[3 q`), true);
  assert.deepEqual(s.cursor(), { style: 'underline', blinking: true });
  s.feed(`${ESC}]50;BlinkingCursorEnabled=2${ST}`);
  assert.equal(s.forwarded().injectedOnly, '');
  // Colours.
  s.feed(`${ESC}]50;CustomCursorColor=#00ff80${ST}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}]12;rgb:00/ff/80${ST}`);
  assert.equal(term().cursorColor, 0x00ff80);
  s.feed(`${ESC}]50;UseCustomCursorColor=0${ST}`);
  assert.equal(s.forwarded().injectedOnly, RESET_CURSOR_COLOR);
  assert.notEqual(term().cursorColor, 0x00ff80);
  s.feed(`${ESC}]50;UseCustomCursorColor=1${ST}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}]12;rgb:00/ff/80${ST}`);
  assert.equal(term().cursorColor, 0x00ff80);
  // Several settings in one sequence, in order; animation is ignored.
  s.feed(`${ESC}]50;CursorShape=2;BlinkingCursorEnabled=1;AnimatingCursorEnabled=1${ST}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}[4 q${ESC}[3 q`);
  s.feed(`${ESC}]50;AnimatingCursorEnabled=1${ST}${ESC}]50;CustomCursorColor=zzz${ST}`);
  assert.equal(s.forwarded().injectedOnly, '');
  s.close();
});

test('Konsole CursorShape honours cursorBlinking, like the iTerm2 form', async () => {
  const s = await start({ 'terminal.integrated.cursorBlinking': true });
  s.forwarded();
  s.feed(`${ESC}]50;CursorShape=2${ST}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}[3 q`);
  s.close();
});

// ---- a reload keeps the overrides -----------------------------------------------------------

test('overrides set by sequences are in the checkpoint, and a claimed tab has them again', async () => {
  const a = await start({ 'codeGty.fontSize': 14 });
  a.feed(`${ESC}]50;Hack:size=21${ST}${ESC}]1337;SetColors=selbg=112233${ST}${ESC}]1337;HighlightCursorLine=yes${ST}${ESC}]1337;SetColors=bg=ff0000${ST}`);
  a.session.checkpointNow();
  const meta = a.sidecar.checkpoints.at(-1)!.meta;
  assert.deepEqual(meta.overrides, {
    'codeGty.fontFamily': 'Hack',
    'codeGty.fontSize': 21,
    'codeGty.colors': { selectionBackground: '#112233' },
    'codeGty.highlightCursorLine': true,
  });
  a.close();

  const sidecar = new FakeSidecar();
  sidecar.claimed = { cols: 80, rows: 24, pid: 1, exact: false, exited: false, meta: meta as Claimed['meta'], data: new Uint8Array() };
  const b = await start({ 'codeGty.fontSize': 14 }, sidecar, { claim: 7 });
  assert.equal(sidecar.spawned, 0);
  const cfg = b.view.lastConfig()!;
  assert.equal(cfg.fontFamily, 'Hack');
  assert.equal(cfg.fontSize, 21);
  assert.equal(cfg.highlightCursorLine, true);
  assert.deepEqual(cfg.colors, { selectionBackground: '#112233' });
  b.feed(`${ESC}]50;?${ST}`);
  assert.deepEqual(b.replies(), [`${ESC}]50;Hack:size=21${ST}`]);
  // And the app can still undo them.
  b.feed(`${ESC}]50;#0${ST}`);
  assert.equal(b.view.lastConfig()?.fontSize, 14);
  b.close();
});

test('RIS removes the overrides sequences made', async () => {
  const s = await start();
  s.feed(`${ESC}]50;Hack:size=21${ST}${ESC}]1337;HighlightCursorLine=yes${ST}`);
  assert.equal(s.view.lastConfig()?.fontSize, 21);
  s.feed(`${ESC}c`);
  await tick();
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  assert.equal(s.view.lastConfig()?.highlightCursorLine, false);
  s.close();
});
