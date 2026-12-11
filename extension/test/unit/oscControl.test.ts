// OSC 1337 (other than images) and OSC 50 (PLAN-osc1337-osc50-control
// step 2): the classifiers (split across chunks, BEL and ST, held-back
// limits), the host engine hook, the §5.1 replies byte for byte, `dpr` in
// `resize`, and TERM_FEATURES.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWebviewConfig } from '../../src/core/config';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import { TerminalSession } from '../../src/core/session';
import type { SessionHost } from '../../src/core/session';
import type { SidecarClient } from '../../src/core/sidecarClient';
import { ControlCommand, EngineHost, EngineOptions, HostEngine } from '../../src/engine/hostEngine';
import { capabilitiesReply, cellSizeReply, classifyIterm, featureFlags, featureString, MAX_ITERM_COMMAND, oscTerminator, variableReply } from '../../src/engine/iterm';
import { classifyOsc50, fontReply, MAX_OSC50, parseOsc50 } from '../../src/engine/osc50';
import { buildEnvironment } from '../../src/env';
import { parseWebviewMessage } from '../../src/shared/messages';
import type { HostToWebview } from '../../src/shared/messages';
import { loadVtSync } from '../../vt/loader';
import { format } from '../../vt/selection';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const mod = new WebAssembly.Module(readFileSync(WASM));
const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const b = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const s = (d: Uint8Array) => Buffer.from(d).toString('latin1');
const b64 = (t: string) => Buffer.from(t, 'utf8').toString('base64');

const OPTS: EngineOptions = {
  cols: 40,
  rows: 10,
  scrollbackLines: 100,
  colors: {},
  cursorStyle: 'block',
  cursorBlink: false,
  xtversion: 'x',
  answerback: '',
  clipboard: 'write',
};

function engine(overrides: Partial<EngineHost> = {}, opts: Partial<EngineOptions> = {}) {
  const pty: string[] = [];
  const forwarded: string[] = [];
  const events: string[] = [];
  const controls: ControlCommand[] = [];
  let dropped = 0;
  const host: EngineHost = {
    writePty: (d) => pty.push(s(d)),
    forward: (d) => forwarded.push(s(d)),
    pwd: (p) => events.push(`pwd:${p}`),
    clipboardWrite: (t) => events.push(`copy:${t}`),
    unknownSequence: (q) => events.push(`unknown:${s(q.content)}`),
    dropped: (n) => (dropped += n),
    control: (c) => void controls.push(c),
    ...overrides,
  };
  const e = new HostEngine(loadVtSync(mod), { ...OPTS, ...opts }, host);
  return { e, pty, forwarded, events, controls, dropped: () => dropped };
}

// ---- classifiers ---------------------------------------------------------------

test('oscTerminator: BEL, ST, aborted, incomplete', () => {
  assert.deepEqual(oscTerminator(b('abc\x07z')), { contentEnd: 3, end: 4, terminator: 'bel' });
  assert.deepEqual(oscTerminator(b(`abc${ST}z`)), { contentEnd: 3, end: 5, terminator: 'st' });
  assert.equal(oscTerminator(b('abc\x18')), 'aborted');
  assert.equal(oscTerminator(b('abc\x1a')), 'aborted');
  assert.equal(oscTerminator(b(`abc${ESC}[`)), 'aborted');
  assert.equal(oscTerminator(b(`abc${ESC}`)), 'incomplete');
  assert.equal(oscTerminator(b('abc')), 'incomplete');
});

test('classifyIterm: the commands it reads, with BEL and ST', () => {
  for (const [t, end] of [
    ['st', ST],
    ['bel', BEL],
  ] as const) {
    const c = (body: string) => classifyIterm(b(`1337;${body}${end}trailing`));
    assert.deepEqual(c('ReportCellSize'), { command: { kind: 'reportCellSize' }, terminator: t, length: 5 + 14 + end.length });
    assert.deepEqual(c('Capabilities'), { command: { kind: 'capabilities' }, terminator: t, length: 5 + 12 + end.length });
    assert.deepEqual(c(`ReportVariable=${b64('session.name')}`), { command: { kind: 'reportVariable', name: 'session.name' }, terminator: t, length: 5 + 15 + 16 + end.length });
    assert.deepEqual(c('ReportVariable='), { command: { kind: 'reportVariable', name: '' }, terminator: t, length: 5 + 15 + end.length });
    assert.deepEqual((c('UnicodeVersion=9') as { command: unknown }).command, { kind: 'ignored', key: 'UnicodeVersion', value: '9' });
    assert.deepEqual((c('ShellIntegrationVersion=13;shell=bash') as { command: unknown }).command, { kind: 'ignored', key: 'ShellIntegrationVersion', value: '13;shell=bash' });
    assert.deepEqual((c('SetColors=fg=f00') as { command: unknown }).command, { kind: 'control', key: 'SetColors', value: 'fg=f00' });
    assert.deepEqual((c('SetMark') as { command: unknown }).command, { kind: 'control', key: 'SetMark', value: undefined });
    assert.deepEqual((c('CopyToClipboard=') as { command: unknown }).command, { kind: 'control', key: 'CopyToClipboard', value: '' });
    assert.deepEqual((c('Gty.Ctl=e30=') as { command: unknown }).command, { kind: 'control', key: 'Gty.Ctl', value: 'e30=' });
    assert.deepEqual((c('SetUserVar=k=w6k=') as { command: unknown }).command, { kind: 'control', key: 'SetUserVar', value: 'k=w6k=' });
  }
  // UTF-8 values.
  assert.deepEqual((classifyIterm(b('1337;SetProfile=caf\xc3\xa9\x07')) as { command: unknown }).command, { kind: 'control', key: 'SetProfile', value: 'café' });
});

test('classifyIterm: what stays with libghostty-vt or the image path', () => {
  for (const body of ['CurrentDir=/tmp', 'Copy=:aGk=', 'File=inline=1:AAAA', 'MultipartFile=inline=1', 'FilePart=AA', 'FileEnd', 'Foo=bar', 'reportcellsize', 'ReportCellSizeX', 'Gty', 'Gty.Other=1', 'StealFocus', 'SetBadgeFormat=eA==']) {
    assert.equal(classifyIterm(b(`1337;${body}\x07`)), 'other', body);
  }
  for (const body of ['0;title\x07', '133;A\x07', '13370;x\x07', '1338;x\x07', '50;?\x07', '']) assert.equal(classifyIterm(b(body)), body === '' ? 'incomplete' : 'other', body);
  // Cancelled, or cut short by another sequence: nothing happens (as in libghostty-vt).
  assert.equal(classifyIterm(b('1337;ReportCellSize\x18')), 'other');
  assert.equal(classifyIterm(b(`1337;Capabilities${ESC}[c`)), 'other');
  assert.equal(classifyIterm(b('1337;SetMark=x\x1a')), 'other');
});

test('classifyIterm: incomplete while more bytes could make a command, and its held-back limits', () => {
  for (const part of ['1', '133', '1337', '1337;', '1337;R', '1337;ReportCellSize', '1337;Cur', '1337;Copy', '1337;ReportVariable=bmFt', `1337;Capabilities${ESC}`, '1337;Gty.']) {
    assert.equal(classifyIterm(b(part)), 'incomplete', part);
  }
  // Keys no command starts with are given up at once, so nothing is held for them.
  for (const part of ['1337;Curr', '1337;Fi', '1337;X', '1337;Copy=', '1337;ReportCellSizeAndMore']) assert.equal(classifyIterm(b(part)), 'other', part);
  // A known command is held until its terminator, up to MAX_ITERM_COMMAND bytes.
  const big = '1337;SetUserVar=k=' + 'A'.repeat(MAX_ITERM_COMMAND);
  assert.equal(classifyIterm(b(big.slice(0, MAX_ITERM_COMMAND))), 'incomplete');
  assert.equal(classifyIterm(b(big)), 'other');
  assert.equal(classifyIterm(b(`${big}\x07`)), 'other');
  const fits = `1337;SetUserVar=k=${'A'.repeat(MAX_ITERM_COMMAND - 19)}\x07`;
  assert.equal(fits.length, MAX_ITERM_COMMAND);
  assert.equal(typeof classifyIterm(b(fits)), 'object');
});

test('classifyOsc50: BEL and ST, incomplete, other, held-back limit', () => {
  assert.deepEqual(classifyOsc50(b(`50;?${ST}x`)), { command: { kind: 'query' }, terminator: 'st', length: 6 });
  assert.deepEqual(classifyOsc50(b('50;?\x07x')), { command: { kind: 'query' }, terminator: 'bel', length: 5 });
  for (const part of ['', '5', '50', '50;', '50;?', `50;?${ESC}`, '50;Mono:size']) assert.equal(classifyOsc50(b(part)), 'incomplete', part);
  for (const part of ['52;c;?\x07', '500;?\x07', '5;x\x07', '50\x07', '0;t\x07', '50;?\x18', `50;?${ESC}[c`]) assert.equal(classifyOsc50(b(part)), 'other', part);
  const long = `50;${'x'.repeat(MAX_OSC50)}`;
  assert.equal(classifyOsc50(b(long.slice(0, MAX_OSC50))), 'incomplete');
  assert.equal(classifyOsc50(b(long)), 'other');
  assert.equal(classifyOsc50(b(`${long}\x07`)), 'other');
});

test('parseOsc50: every form of §5.7', () => {
  assert.deepEqual(parseOsc50('?'), { kind: 'query' });
  assert.deepEqual(parseOsc50('Fira Code'), { kind: 'font', family: 'Fira Code' });
  assert.deepEqual(parseOsc50("'Fira Code', monospace:size=13"), { kind: 'font', family: "'Fira Code', monospace", size: 13 });
  assert.deepEqual(parseOsc50('xft:Mono:size=10.5'), { kind: 'font', family: 'Mono', size: 10.5 });
  assert.deepEqual(parseOsc50('XFT:Mono'), { kind: 'font', family: 'Mono' });
  assert.deepEqual(parseOsc50('#+'), { kind: 'step', delta: 1 });
  assert.deepEqual(parseOsc50('#+3'), { kind: 'step', delta: 3 });
  assert.deepEqual(parseOsc50('#-'), { kind: 'step', delta: -1 });
  assert.deepEqual(parseOsc50('#-2'), { kind: 'step', delta: -2 });
  assert.deepEqual(parseOsc50('#0'), { kind: 'default' });
  assert.deepEqual(parseOsc50('#'), { kind: 'default' });
  assert.deepEqual(parseOsc50('#2'), { kind: 'entry', index: 2 });
  assert.deepEqual(parseOsc50('#x'), { kind: 'invalid' });
  assert.deepEqual(parseOsc50('CursorShape=1'), { kind: 'konsole', settings: [{ key: 'CursorShape', value: '1' }] });
  assert.deepEqual(parseOsc50('BlinkingCursorEnabled=1;Bogus=2;CustomCursorColor=#ff0000'), {
    kind: 'konsole',
    settings: [
      { key: 'BlinkingCursorEnabled', value: '1' },
      { key: 'CustomCursorColor', value: '#ff0000' },
    ],
  });
  assert.deepEqual(parseOsc50('UseCustomCursorColor=0'), { kind: 'konsole', settings: [{ key: 'UseCustomCursorColor', value: '0' }] });
  assert.deepEqual(parseOsc50('AnimatingCursorEnabled=1'), { kind: 'konsole', settings: [{ key: 'AnimatingCursorEnabled', value: '1' }] });
});

// ---- replies, byte for byte -------------------------------------------------------

test('reply bodies', () => {
  assert.equal(cellSizeReply({ cellWidth: 9, cellHeight: 18, dpr: 2 }), '1337;ReportCellSize=9.00;4.50;2.0');
  assert.equal(cellSizeReply({ cellWidth: 9, cellHeight: 18, dpr: 1 }), '1337;ReportCellSize=18.00;9.00;1.0');
  assert.equal(cellSizeReply({ cellWidth: 10, cellHeight: 20, dpr: 1.25 }), '1337;ReportCellSize=16.00;8.00;1.25');
  assert.equal(cellSizeReply({ cellWidth: 9, cellHeight: 18, dpr: 0 }), '1337;ReportCellSize=18.00;9.00;1.0');
  const all = { clipboard: true, notifications: true, images: true, progress: true };
  assert.equal(featureString(all), 'T3CwLrMSc7UBFGsGoSyHNoSxP');
  assert.equal(featureString({ clipboard: false, notifications: false, images: false, progress: false }), 'T3LrMSc7UBFGsGoSyH');
  assert.equal(capabilitiesReply({ ...all, notifications: false }), '1337;Capabilities=T3CwLrMSc7UBFGsGoSyHSxP');
  assert.equal(variableReply(''), '1337;ReportVariable=');
  assert.equal(variableReply('café'), `1337;ReportVariable=${b64('café')}`);
  assert.equal(fontReply({ family: "'IosevkaTerm Nerd Font Mono', monospace", size: 14 }), "50;'IosevkaTerm Nerd Font Mono', monospace:size=14");
  assert.equal(fontReply({ family: 'A\x07B\x1b\\C', size: 12.5 }), '50;AB\\C:size=12.5');
  // The feature string matches the termseq judge's grammar (iTerm2's spec).
  assert.deepEqual(featureString(all).match(/[A-Z][a-z]*\d*/g), ['T3', 'Cw', 'Lr', 'M', 'Sc7', 'U', 'B', 'F', 'Gs', 'Go', 'Sy', 'H', 'No', 'Sx', 'P']);
});

test('featureFlags reads the settings, with their defaults', () => {
  const from = (settings: Record<string, unknown>) => featureFlags(<T>(k: string, d: T) => (settings[k] as T | undefined) ?? d);
  assert.deepEqual(from({}), { clipboard: true, notifications: true, images: true, progress: true });
  assert.deepEqual(from({ osc52: 'off', notifications: 'off', images: false, progress: false }), { clipboard: false, notifications: false, images: false, progress: false });
  assert.deepEqual(from({ osc52: 'readWrite', notifications: 'always' }), { clipboard: true, notifications: true, images: true, progress: true });
});

test('host engine: ReportCellSize, Capabilities and ReportVariable replies, ending as the request did', () => {
  const { e, pty, events, controls } = engine({
    features: () => ({ notifications: true, progress: false }),
    variable: (n) => (n === 'name' ? 'my tab' : undefined),
  });
  e.resize(40, 10, { cellWidth: 18, cellHeight: 36, dpr: 2 });
  e.push(b(`${ESC}]1337;ReportCellSize${ST}${ESC}]1337;ReportCellSize${BEL}`));
  e.push(b(`${ESC}]1337;Capabilities${BEL}`));
  e.push(b(`${ESC}]1337;ReportVariable=${b64('session.name')}${ST}${ESC}]1337;ReportVariable=${b64('name')}${BEL}`));
  e.push(b(`${ESC}]1337;ReportVariable=${b64('columns')}${ST}${ESC}]1337;ReportVariable=${b64('session.rows')}${ST}`));
  e.push(b(`${ESC}]1337;ReportVariable=${b64('nope')}${ST}${ESC}]1337;ReportVariable=${ST}${ESC}]1337;ReportVariable=${b64('a\nb')}${ST}`));
  assert.deepEqual(pty, [
    `${ESC}]1337;ReportCellSize=18.00;9.00;2.0${ST}`,
    `${ESC}]1337;ReportCellSize=18.00;9.00;2.0${BEL}`,
    // No `Sx`: this engine has no image decoder, so sixel is not drawn.
    `${ESC}]1337;Capabilities=T3CwLrMSc7UBFGsGoSyHNo${BEL}`,
    `${ESC}]1337;ReportVariable=${b64('my tab')}${ST}`,
    `${ESC}]1337;ReportVariable=${b64('my tab')}${BEL}`,
    `${ESC}]1337;ReportVariable=${b64('40')}${ST}`,
    `${ESC}]1337;ReportVariable=${b64('10')}${ST}`,
    `${ESC}]1337;ReportVariable=${ST}`,
    `${ESC}]1337;ReportVariable=${ST}`,
    `${ESC}]1337;ReportVariable=${ST}`,
  ]);
  assert.deepEqual(events, []);
  assert.deepEqual(controls, []);
  e.dispose();
});

test('host engine: Capabilities follows the clipboard policy and image decoding; replies come before a later DA1', () => {
  const { e, pty } = engine({ decodeImage: async () => undefined }, { clipboard: 'off' });
  e.push(b(`${ESC}]1337;Capabilities${ST}${ESC}[c`));
  assert.equal(pty.length, 2);
  // Without a `features` host: notifications and progress are not claimed.
  assert.equal(pty[0], `${ESC}]1337;Capabilities=T3LrMSc7UBFGsGoSyHSx${ST}`);
  assert.match(pty[1], /^\x1b\[\?62;4;22c$/);
  e.dispose();
});

test('host engine: every split of the stream gives the same replies, consumed and acknowledged', () => {
  const input = `a${ESC}]1337;ReportCellSize${ST}b${ESC}]50;?${BEL}c${ESC}]1337;UnicodeVersion=9${ST}d${ESC}]50;#+2${ST}e${ESC}[c`;
  let reference: { pty: string[]; forwarded: string; dropped: number; controls: ControlCommand[] } | undefined;
  for (let cut = 1; cut < input.length; cut++) {
    for (const second of [cut, Math.min(input.length - 1, cut + 3)]) {
      const r = engine({ font: () => ({ family: 'Mono', size: 13 }) });
      r.e.push(b(input.slice(0, cut)));
      if (second > cut) r.e.push(b(input.slice(cut, second)));
      r.e.push(b(input.slice(Math.max(cut, second))));
      const got = { pty: r.pty, forwarded: r.forwarded.join(''), dropped: r.dropped(), controls: r.controls };
      assert.match(format(r.e.term), /^abcde/, `split at ${cut}`);
      if (!reference) reference = got;
      else assert.deepEqual(got, reference, `split at ${cut}/${second}`);
      r.e.dispose();
    }
  }
  assert.deepEqual(reference!.pty.slice(0, 2), [`${ESC}]1337;ReportCellSize=18.00;9.00;1.0${ST}`, `${ESC}]50;Mono:size=13${BEL}`]);
  assert.match(reference!.pty[2], /^\x1b\[\?/);
  // The mirror sees the introducer and CAN in place of each consumed command.
  assert.equal(reference!.forwarded, `a${ESC}]\x18b${ESC}]\x18c${ESC}]\x18d${ESC}]\x18e${ESC}[c`);
  const consumed = ['1337;ReportCellSize' + ST, '50;?' + BEL, '1337;UnicodeVersion=9' + ST, '50;#+2' + ST].reduce((n, x) => n + x.length, 0);
  assert.equal(reference!.dropped, consumed);
  assert.deepEqual(reference!.controls, [{ kind: 'osc50', command: { kind: 'step', delta: 2 }, terminator: 'st' }]);
});

test('host engine: OSC 50 is consumed, never reported as unknown; the query needs a font', () => {
  const { e, pty, events, controls } = engine();
  e.push(b(`${ESC}]50;?${ST}${ESC}]50;xft:Mono:size=12${BEL}${ESC}]50;CursorShape=2${ST}${ESC}]50;#0${ST}`));
  assert.deepEqual(pty, []);
  assert.deepEqual(events, []);
  assert.deepEqual(controls, [
    { kind: 'osc50', command: { kind: 'font', family: 'Mono', size: 12 }, terminator: 'bel' },
    { kind: 'osc50', command: { kind: 'konsole', settings: [{ key: 'CursorShape', value: '2' }] }, terminator: 'st' },
    { kind: 'osc50', command: { kind: 'default' }, terminator: 'st' },
  ]);
  e.dispose();
});

test('host engine: OSC 1337 commands go to control; CurrentDir, Copy and unknown keys behave as before', () => {
  const { e, pty, events, controls, forwarded } = engine();
  const copy = b64('hello');
  e.push(b(`${ESC}]1337;SetMark${BEL}${ESC}]1337;CurrentDir=/srv${ST}${ESC}]1337;Copy=:${copy}${BEL}${ESC}]1337;Foo=bar${ST}${ESC}]1337;SetColors=bg=000${ST}x`));
  assert.deepEqual(pty, []);
  assert.deepEqual(events, ['pwd:/srv', 'copy:hello']);
  assert.deepEqual(controls, [
    { kind: 'osc1337', key: 'SetMark', value: undefined, terminator: 'bel' },
    { kind: 'osc1337', key: 'SetColors', value: 'bg=000', terminator: 'st' },
  ]);
  // Those left to libghostty-vt reach the mirror unchanged.
  assert.equal(forwarded.join(''), `${ESC}]\x18${ESC}]1337;CurrentDir=/srv${ST}${ESC}]1337;Copy=:${copy}${BEL}${ESC}]1337;Foo=bar${ST}${ESC}]\x18x`);
  e.dispose();
});

test('host engine: a control that throws or rejects is reported, and the stream goes on', async () => {
  const errors: unknown[] = [];
  const thrower = engine({ control: () => Promise.reject(new Error('later')), error: (x) => errors.push(x) });
  thrower.e.push(b(`${ESC}]1337;SetMark${ST}${ESC}]1337;ReportCellSize${ST}`));
  await new Promise((r) => setImmediate(r));
  assert.equal(thrower.pty.length, 1);
  assert.equal((errors[0] as Error).message, 'later');
  thrower.e.dispose();
  const sync = engine({ control: () => { throw new Error('now'); }, error: (x) => errors.push(x) });
  sync.e.push(b(`${ESC}]1337;SetMark${ST}ok`));
  assert.equal((errors[1] as Error).message, 'now');
  assert.match(format(sync.e.term), /^ok/);
  sync.e.dispose();
});

test('host engine: an unterminated command is held back only up to the limit, then left to libghostty-vt', () => {
  const { e, pty, controls, forwarded } = engine();
  e.push(b(`${ESC}]1337;SetUserVar=k=`));
  e.push(b('x'.repeat(1000)));
  assert.equal(forwarded.join(''), `${ESC}]`); // held: it may still end
  e.push(b('x'.repeat(1024 * 1024)));
  // Past the engine's hold limit: the bytes go on to both engines, which drop the OSC.
  assert.ok(forwarded.join('').length > 1024 * 1024);
  e.push(b(`${BEL}after`));
  assert.deepEqual(controls, []);
  assert.deepEqual(pty, []);
  assert.match(format(e.term), /^after/);
  e.dispose();
});

// ---- the session ------------------------------------------------------------------

class View implements TerminalView {
  active = true;
  visible = true;
  title = '';
  private onMsg: ((raw: unknown) => void) | undefined;
  post(_msg: HostToWebview): void {}
  reveal(): void {}
  dispose(): void {}
  onMessage(fn: (raw: unknown) => void): Disposable {
    this.onMsg = fn;
    return { dispose: () => undefined };
  }
  onViewState(): Disposable {
    return { dispose: () => undefined };
  }
  onDispose(): Disposable {
    return { dispose: () => undefined };
  }
  send(msg: unknown): void {
    this.onMsg?.(msg);
  }
}

class Sidecar {
  readonly persistent = false;
  inputs: string[] = [];
  spawned = 0;
  allocateId(): number {
    return 42;
  }
  spawnSession(): void {
    this.spawned++;
  }
  input(_id: number, d: Uint8Array | string): void {
    this.inputs.push(typeof d === 'string' ? d : s(d));
  }
  resize(): void {}
  ack(): void {}
  kill(): void {}
  queryProcess(): void {}
  decode(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}

async function session(settings: Record<string, unknown>) {
  const read = (section: string, key: string) => settings[`${section}.${key}`];
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const platform: Platform = {
    os: 'linux',
    setting: <T>(key: string, fallback: T) => (read('codeGty', key) ?? fallback) as T,
    terminalSetting: <T>(key: string, fallback: T) => (read('terminal.integrated', key) ?? fallback) as T,
    webviewConfig: (layers) => buildWebviewConfig(read, 'linux', layers),
    workspaceName: undefined,
    log,
    clipboard: { readText: async () => '', writeText: async () => undefined },
    windowFocused: () => true,
    colorScheme: () => 'dark',
    showMessage: <T extends MessageItem>() => Promise.resolve<T | undefined>(undefined),
    progress: () => ({ report: () => undefined, done: () => undefined }),
    openLink: async () => undefined,
    setTabColor: () => undefined,
  };
  const sidecar = new Sidecar();
  const host: SessionHost = {
    platform,
    extensionVersion: 'test',
    log,
    sidecar: async () => sidecar as unknown as SidecarClient,
    vtModule: () => mod,
    planLaunch: () => ({ shell: { command: '/bin/sh', args: [] }, env: {}, cwd: '/work', shellIntegration: false }),
    onSessionFocused: () => undefined,
    onSessionClosed: () => undefined,
    onSequence: () => undefined,
    onStatusChanged: () => undefined,
    reopen: () => undefined,
    shuttingDown: false,
  };
  const view = new View();
  const sess = new TerminalSession(host, view, 3, {}, false);
  view.send({ type: 'ready' });
  view.send({ type: 'resize', cols: 80, rows: 24, cellWidth: 18, cellHeight: 36, dpr: 2 });
  for (let i = 0; i < 200 && !sidecar.spawned; i++) await new Promise((r) => setImmediate(r));
  assert.equal(sidecar.spawned, 1);
  const ask = (seq: string) => {
    sidecar.inputs.length = 0;
    sess.onOutput(b(seq));
    return [...sidecar.inputs];
  };
  return { sess, view, ask };
}

test('session: the replies come from the tab (page metrics and dpr, title, cwd, profile, font, settings)', async () => {
  const { sess, view, ask } = await session({ 'codeGty.osc52': 'off', 'codeGty.notifications': 'off', 'codeGty.settingsProfiles': { P: { 'codeGty.fontSize': 20 } } });
  assert.deepEqual(ask(`${ESC}]1337;ReportCellSize${ST}`), [`${ESC}]1337;ReportCellSize=18.00;9.00;2.0${ST}`]);
  // A page that does not send dpr (an older one) means 1.
  view.send({ type: 'resize', cols: 80, rows: 24, cellWidth: 9, cellHeight: 18 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ask(`${ESC}]1337;ReportCellSize${BEL}`), [`${ESC}]1337;ReportCellSize=18.00;9.00;1.0${BEL}`]);
  // Images on, with the sidecar's decoder: Sx. Progress on by default: P.
  assert.deepEqual(ask(`${ESC}]1337;Capabilities${ST}`), [`${ESC}]1337;Capabilities=T3LrMSc7UBFGsGoSyHSxP${ST}`]);
  const variable = (name: string) => {
    const r = ask(`${ESC}]1337;ReportVariable=${b64(name)}${ST}`);
    assert.equal(r.length, 1);
    return Buffer.from(/ReportVariable=([^\x1b]*)/.exec(r[0])![1], 'base64').toString('utf8');
  };
  assert.equal(variable('session.name'), 'Ghostty 3');
  sess.onOutput(b(`${ESC}]2;build${ST}`));
  assert.equal(variable('session.name'), 'build');
  assert.equal(variable('name'), 'build');
  assert.equal(variable('session.path'), '/work');
  assert.equal(variable('columns'), '80');
  assert.equal(variable('session.rows'), '24');
  assert.equal(variable('termid'), '42');
  assert.equal(variable('profileName'), '');
  assert.equal(variable('hostname'), '');
  assert.equal(variable('user.x'), '');
  assert.equal(variable('session.environment'), '');
  // The effective font: settings, then profile, then the tab's own override.
  assert.deepEqual(ask(`${ESC}]50;?${ST}`), [`${ESC}]50;'IosevkaTerm Nerd Font Mono', monospace:size=14${ST}`]);
  await sess.switchProfile('P');
  assert.equal(variable('profileName'), 'P');
  assert.deepEqual(ask(`${ESC}]50;?${BEL}`), [`${ESC}]50;'IosevkaTerm Nerd Font Mono', monospace:size=20${BEL}`]);
  sess.setOverride('font', "'Fira Code', monospace");
  assert.deepEqual(ask(`${ESC}]50;?${BEL}`), [`${ESC}]50;'Fira Code', monospace:size=20${BEL}`]);
  // Set forms and other commands: consumed, no reply (later steps act on them).
  assert.deepEqual(ask(`${ESC}]50;Mono${ST}${ESC}]1337;SetMark${ST}${ESC}]1337;UnicodeVersion=8${ST}`), []);
  sess.kill();
});

// ---- dpr in `resize`, TERM_FEATURES ---------------------------------------------------

test('resize carries the page pixel ratio', () => {
  const base = { type: 'resize', cols: 80, rows: 24, cellWidth: 18, cellHeight: 36 };
  assert.deepEqual(parseWebviewMessage({ ...base, dpr: 2 }), { ...base, dpr: 2 });
  assert.deepEqual(parseWebviewMessage({ ...base, dpr: 1.25 }), { ...base, dpr: 1.25 });
  assert.deepEqual(parseWebviewMessage(base), base);
  for (const dpr of [0, -1, 17, Number.NaN, Infinity, '2', null]) assert.equal(parseWebviewMessage({ ...base, dpr }), undefined, String(dpr));
});

test('TERM_FEATURES is set in new shells, replacing an inherited one; settings may still override it', () => {
  const input = {
    hostEnv: { PATH: '/bin', TERM_FEATURES: 'T2' },
    platform: 'linux',
    inheritEnv: true,
    term: 'xterm-256color',
    vscodeVersion: '1',
    detectLocale: 'off',
    uiLanguage: 'en',
    patches: [] as Record<string, string | null>[],
    vars: { userHome: '/h', pathSeparator: '/' },
  };
  const features = featureString(featureFlags(<T>(_k: string, d: T) => d));
  assert.equal(buildEnvironment({ ...input, termFeatures: features }).TERM_FEATURES, 'T3CwLrMSc7UBFGsGoSyHNoSxP');
  assert.equal(buildEnvironment({ ...input, termFeatures: features, patches: [{ TERM_FEATURES: 'X' }] }).TERM_FEATURES, 'X');
  assert.equal(buildEnvironment({ ...input, termFeatures: features, patches: [{ TERM_FEATURES: null }] }).TERM_FEATURES, undefined);
  // Without the input (older callers), nothing changes.
  assert.equal(buildEnvironment(input).TERM_FEATURES, 'T2');
});
