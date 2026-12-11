// The control channel `OSC 1337 ; Gty.Ctl=` (PLAN-osc1337-osc50-control step 6a,
// §7) and `codeGty.programSettings` (§9): the request and reply shapes byte for
// byte with ST and BEL, every op, every error code that can occur before
// saving exists, malformed requests, the stream waiting for a reply that has
// to wait, and `off`, `tab` and `save` for sequences and for Gty.Ctl. Runs
// core/session.ts with the real libghostty-vt engine and a fake platform, view
// and sidecar.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWebviewConfig, BUNDLED_FONT } from '../../src/core/config';
import { CONTROL_KEYS } from '../../src/core/control';
import { CtlRequest, decodeCtlRequest, encodeCtlReply, errorReply, MAX_CTL_ID, okReply } from '../../src/core/ctl';
import type { CtlUi, SaveResult } from '../../src/core/ctl';
import { macMessage } from '../../src/core/sign';
import { ensureLocalKey, readLocalKey, verifyLocalMac } from '../../src/ctlKey';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import { SessionHost, TerminalSession } from '../../src/core/session';
import type { Claimed, SidecarClient } from '../../src/core/sidecarClient';
import { HostEngine, MAX_CONTROL_WAIT_MS } from '../../src/engine/hostEngine';
import { readTextFile } from '../../src/readText';
import { encodeBase64 } from '../../src/shared/base64';
import type { HostToWebview, WebviewConfig } from '../../src/shared/messages';
import { loadVtSync } from '../../vt/loader';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const vtModule = new WebAssembly.Module(readFileSync(WASM));
const tick = () => new Promise((r) => setImmediate(r));
const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const CAN = '\x18';
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const latin1 = (d: Uint8Array) => Buffer.from(d).toString('latin1');
const b64 = (s: string) => encodeBase64(new TextEncoder().encode(s));

/** Waits for real time, not for a number of turns: file reads go through the thread pool. */
async function until(cond: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!cond() && Date.now() < end) await tick();
  assert.ok(cond(), `timed out waiting for ${what}`);
}

const dir = mkdtempSync(join(tmpdir(), 'gty-ctl-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string): string => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};

// ---- the wire: requests and replies -------------------------------------------------------

/** A request as the CLI writes it, ended with ST or BEL. */
const request = (o: unknown, term: 'st' | 'bel' = 'st') => `${ESC}]1337;Gty.Ctl=${b64(typeof o === 'string' ? o : JSON.stringify(o))}${term === 'st' ? ST : BEL}`;
/** A reply as the terminal must write it, from the exact JSON text. */
const wire = (json: string, term: 'st' | 'bel' = 'st') => `${ESC}]1337;Gty.Ctl=${b64(json)}${term === 'st' ? ST : BEL}`;
/** The JSON of a reply written to the PTY. */
function json(raw: string): Record<string, any> {
  const m = /^\x1b\]1337;Gty\.Ctl=([A-Za-z0-9+/=]*)(\x07|\x1b\\)$/.exec(raw);
  assert.ok(m, `not a Gty.Ctl reply: ${JSON.stringify(raw)}`);
  return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
}

test('decodeCtlRequest: the envelope, and when an id can be read for the refusal', () => {
  const dec = (o: unknown) => decodeCtlRequest(b64(typeof o === 'string' ? o : JSON.stringify(o)));
  const ok = dec({ v: 1, id: 'abc', op: 'hello', extra: [1] });
  assert.ok(ok.ok);
  assert.deepEqual(ok.request, { id: 'abc', op: 'hello', fields: { v: 1, id: 'abc', op: 'hello', extra: [1] } } satisfies CtlRequest);
  // Refused with an id to answer to.
  for (const [o, why] of [
    [{ v: 2, id: 'a', op: 'hello' }, /protocol version 2/],
    [{ id: 'a', op: 'hello' }, /protocol version undefined/],
    [{ v: '1', id: 'a', op: 'hello' }, /protocol version "1"/],
    [{ v: 1, id: 'a' }, /no op/],
    [{ v: 1, id: 'a', op: '' }, /no op/],
    [{ v: 1, id: 'a', op: 3 }, /no op/],
  ] as const) {
    const r = dec(o);
    assert.ok(!r.ok);
    assert.equal(r.id, 'a');
    assert.match(r.message, why);
  }
  // Refused with nobody to answer.
  for (const o of [{ v: 1, op: 'hello' }, { v: 1, id: '', op: 'hello' }, { v: 1, id: 7, op: 'hello' }, { v: 1, id: 'x'.repeat(MAX_CTL_ID + 1), op: 'hello' }, [1], 'null', '"s"', '{', '']) {
    const r = dec(o);
    assert.ok(!r.ok, JSON.stringify(o));
    assert.equal(r.id, undefined, JSON.stringify(o));
  }
  assert.ok(dec({ v: 1, id: 'x'.repeat(MAX_CTL_ID), op: 'hello' }).ok);
  assert.ok(!decodeCtlRequest(undefined).ok && !decodeCtlRequest('').ok);
  assert.ok(!decodeCtlRequest(Buffer.from([0xff, 0xfe, 0x7b]).toString('base64')).ok);
});

test('replies: the envelope first, then the fields; an ok reply cannot be spoofed by a field', () => {
  assert.equal(JSON.stringify(okReply('a', { n: 1 })), '{"v":1,"id":"a","ok":true,"n":1}');
  assert.equal(JSON.stringify(okReply('a', { ok: false, id: 'b', v: 9, n: 1 })), '{"v":1,"id":"a","ok":true,"n":1}');
  assert.equal(JSON.stringify(errorReply('a', 'denied', 'no')), '{"v":1,"id":"a","ok":false,"error":"denied","message":"no"}');
  assert.equal(JSON.stringify(errorReply('a', 'notTrusted', 'm', { reason: 'r', applied: 'tab' })), '{"v":1,"id":"a","ok":false,"error":"notTrusted","message":"m","reason":"r","applied":"tab"}');
  // A long message is cut.
  const long = errorReply('a', 'badValue', 'x'.repeat(2000));
  assert.ok(!long.ok);
  assert.equal(long.message.length, 501);
  assert.equal(encodeCtlReply(okReply('a')), b64('{"v":1,"id":"a","ok":true}'));
});

// ---- a session -----------------------------------------------------------------------------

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
  checkpoint(): void {}
  claim(): Promise<Claimed | undefined> {
    return Promise.resolve(undefined);
  }
}

interface Options {
  ui?: CtlUi;
  /** Read a profile file this way (default: the real reader). */
  readText?: Platform['readText'];
  inspect?: boolean;
  /** Saving (§9.1); none: this terminal cannot save. */
  updateSetting?: Platform['updateSetting'];
  verifyLocalMac?: Platform['verifyLocalMac'];
}

async function start(settings: Record<string, unknown>, o: Options = {}) {
  const sidecar = new FakeSidecar();
  const logs: string[] = [];
  const read = (section: string, key: string) => settings[`${section}.${key}`];
  const log = { info: (m: string) => void logs.push(m), warn: (m: string) => void logs.push(m), error: (m: string) => void logs.push(m) };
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
    setTabColor: () => undefined,
    readText: o.readText ?? readTextFile,
    ui: o.ui,
    inspectSetting: o.inspect === false ? undefined : (key) => (key in settings ? 'user' : undefined),
    updateSetting: o.updateSetting,
    verifyLocalMac: o.verifyLocalMac,
  };
  let token: string | undefined;
  const host: SessionHost = {
    platform,
    extensionVersion: '1.2.3',
    log,
    sidecar: async () => sidecar as unknown as SidecarClient,
    vtModule: () => vtModule,
    planLaunch: (_cwd, _opts, ctl) => {
      token = ctl?.token;
      return { shell: { command: '/bin/sh', args: [] }, env: {}, cwd: '/', shellIntegration: false };
    },
    onSessionFocused: () => undefined,
    onSessionClosed: () => undefined,
    onSequence: () => undefined,
    onStatusChanged: () => undefined,
    reopen: () => undefined,
    shuttingDown: false,
  };
  const view = new FakeView();
  const session = new TerminalSession(host, view, 1, {}, false);
  view.send({ type: 'ready' });
  view.send({ type: 'resize', cols: 80, rows: 24, cellWidth: 9, cellHeight: 18 });
  await until(() => session.id !== 0 && sidecar.spawned > 0, 'the session to start');
  await tick();
  let seen = view.posts.length;
  return {
    session,
    view,
    sidecar,
    logs,
    /** The GTY_CTL_TOKEN the shell was given. */
    token: () => token,
    feed: (text: string) => session.onOutput(bytes(text)),
    /** Everything written to the PTY since the last call. */
    replies: () => sidecar.inputs.splice(0),
    /** Sends one request and returns the one reply, raw (waits for it when it has to wait). */
    ask: async (req: unknown, term: 'st' | 'bel' = 'st') => {
      session.onOutput(bytes(request(req, term)));
      await until(() => sidecar.inputs.length > 0, 'the reply');
      await tick();
      const got = sidecar.inputs.splice(0);
      assert.equal(got.length, 1, `one reply expected, got ${JSON.stringify(got)}`);
      return got[0];
    },
    /** The bytes the host injected into the page's stream since the last call (the CAN that cancels a consumed sequence left out). */
    injected: () => {
      const outs = view.posts.slice(seen).filter((p): p is Extract<HostToWebview, { type: 'output' }> => p.type === 'output');
      seen = view.posts.length;
      return outs.filter((p) => p.ack === false).map((p) => latin1(p.data)).join('').replaceAll(CAN, '');
    },
    close: () => {
      session.kill();
      view.dispose();
    },
  };
}

const BASE = {
  'codeGty.fontSize': 14,
  'terminal.integrated.lineHeight': 1.2,
  'codeGty.colors': { foreground: '#222222' },
  'codeGty.settingsProfiles': {
    Presenter: { 'codeGty.fontSize': 22, 'terminal.integrated.scrollback': 5000, 'codeGty.osc52': 'readWrite', 'gty.viewer': 'browser' },
    Light: { 'codeGty.colors': { background: '#fdfdfd' } },
    Broken: 3,
  } as Record<string, unknown>,
};
const ID = 'req-1';

test('hello: version, ui, os, where a save can go, and the keys; in ST and BEL', async () => {
  const s = await start({ ...BASE });
  const keys = CONTROL_KEYS.map((k) => ({ short: k.short, key: k.key }));
  const expected = (ui: string, persist: string[]) => JSON.stringify({ v: 1, id: ID, ok: true, version: '1.2.3', ui, os: 'linux', persist, keys });
  assert.equal(await s.ask({ v: 1, id: ID, op: 'hello' }), wire(expected('vscode', ['user', 'workspace'])));
  assert.equal(await s.ask({ v: 1, id: ID, op: 'hello' }, 'bel'), wire(expected('vscode', ['user', 'workspace']), 'bel'));
  assert.equal(keys.length, 16);
  assert.deepEqual(keys.slice(0, 3), [
    { short: 'font', key: 'codeGty.fontFamily' },
    { short: 'size', key: 'codeGty.fontSize' },
    { short: 'lineHeight', key: 'terminal.integrated.lineHeight' },
  ]);
  s.close();
  for (const [ui, persist] of [
    ['code-server', ['user', 'workspace']],
    ['app', ['file']],
    ['browser', ['file']],
  ] as const) {
    const t = await start({ ...BASE }, { ui });
    assert.equal(await t.ask({ v: 1, id: ID, op: 'hello' }), wire(expected(ui, [...persist])), ui);
    t.close();
  }
});

test('the request consumes the sequence: nothing on the screen, one reply, ids echoed as sent', async () => {
  const s = await start({ ...BASE });
  s.feed(`A${request({ v: 1, id: 'one', op: 'hello' })}B${request({ v: 1, id: 'two', op: 'hello' }, 'bel')}C`);
  const got = s.replies();
  assert.deepEqual(got.map((r) => json(r).id), ['one', 'two']);
  assert.ok(got[0].endsWith(ST) && got[1].endsWith(BEL));
  assert.equal(s.session.screenText().trim(), 'ABC');
  // A request split across chunks is held until it is complete.
  const r = request({ v: 1, id: 'split', op: 'hello' });
  s.feed(r.slice(0, 20));
  assert.deepEqual(s.replies(), []);
  s.feed(r.slice(20));
  assert.equal(json(s.replies()[0]).id, 'split');
  s.close();
});

test('get: one key by short or full name, with the layer it comes from', async () => {
  const s = await start({ ...BASE });
  const get = async (key?: string) => json(await s.ask(key === undefined ? { v: 1, id: ID, op: 'get' } : { v: 1, id: ID, op: 'get', key }));
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'get', key: 'size' }),
    wire('{"v":1,"id":"req-1","ok":true,"key":"codeGty.fontSize","short":"size","value":14,"layer":"settings"}'),
  );
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'get', key: 'codeGty.cursorWidth'.replace('codeGty', 'terminal.integrated') }, 'bel'),
    wire('{"v":1,"id":"req-1","ok":true,"key":"terminal.integrated.cursorWidth","short":"cursorWidth","value":1,"layer":"default"}', 'bel'),
  );
  const font = await get('font');
  assert.deepEqual([font.value, font.layer], [BUNDLED_FONT, 'default']);
  assert.equal((await get('lineHeight')).value, 1.2);
  // The setting's own terms: `line` for a bar cursor, the blinking and bell keys by their setting names.
  assert.deepEqual(await get('cursorStyle'), { v: 1, id: ID, ok: true, key: 'terminal.integrated.cursorStyle', short: 'cursorStyle', value: 'block', layer: 'default' });
  // Colours: all of them, or one.
  assert.deepEqual((await get('colors')).value, { foreground: '#222222' });
  assert.equal((await get('colors')).layer, 'settings');
  assert.deepEqual(await get('colors.foreground'), { v: 1, id: ID, ok: true, key: 'codeGty.colors.foreground', short: 'colors.foreground', value: '#222222', layer: 'settings' });
  assert.deepEqual(await get('codeGty.colors.background'), { v: 1, id: ID, ok: true, key: 'codeGty.colors.background', short: 'colors.background', value: null, layer: 'default' });
  // The layers: an override, then a profile under it.
  json(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 20 }));
  assert.deepEqual([(await get('size')).value, (await get('size')).layer], [20, 'override']);
  // The profile sets the size, so it takes the tab's own override away (§4.1); the tab's change after it wins again.
  json(await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Presenter' }));
  assert.deepEqual([(await get('size')).value, (await get('size')).layer], [22, 'profile']);
  assert.deepEqual([(await get('scrollback')).value, (await get('scrollback')).layer], [5000, 'profile']);
  json(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 20 }));
  assert.deepEqual([(await get('size')).value, (await get('size')).layer], [20, 'override']);
  json(await s.ask({ v: 1, id: ID, op: 'unset', key: 'size' }));
  assert.deepEqual([(await get('size')).value, (await get('size')).layer], [22, 'profile']);
  // A colour set by the tab, one by the profile, one by the settings.
  json(await s.ask({ v: 1, id: ID, op: 'set', key: 'colors.cursor', value: '#112233' }));
  json(await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Light' }));
  assert.equal((await get('colors.cursor')).layer, 'override');
  assert.equal((await get('colors.background')).layer, 'profile');
  assert.equal((await get('colors.foreground')).layer, 'settings');
  assert.equal((await get('colors')).layer, 'override');
  s.close();
});

test('get without a key lists every §4.2 key; the keys beyond them that can be read; what cannot', async () => {
  const s = await start({ ...BASE, 'codeGty.osc52': 'readWrite' });
  const all = json(await s.ask({ v: 1, id: ID, op: 'get' }));
  assert.equal(all.ok, true);
  assert.deepEqual(
    all.values.map((v: { short: string }) => v.short),
    CONTROL_KEYS.map((k) => k.short),
  );
  assert.deepEqual(all.values.find((v: { short: string }) => v.short === 'size'), { key: 'codeGty.fontSize', short: 'size', value: 14, layer: 'settings' });
  // Policy settings that hold no secret can be read, not changed.
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'get', key: 'osc52' })), { v: 1, id: ID, ok: true, key: 'codeGty.osc52', short: 'osc52', value: 'readWrite', layer: 'settings' });
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'get', key: 'codeGty.programSettings' })), { v: 1, id: ID, ok: true, key: 'codeGty.programSettings', short: 'programSettings', value: 'save', layer: 'default' });
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'get', key: 'images' })).value, true);
  // Everything else: the environment, the command lines, the answerback, the rest of the settings.
  for (const [key, error] of [
    ['codeGty.env', 'notAllowed'],
    ['codeGty.sidecarPath', 'notAllowed'],
    ['gty.viewer', 'notAllowed'],
    ['gty.browser', 'notAllowed'],
    ['codeGty.answerback', 'notAllowed'],
    ['terminal.integrated.env.linux', 'notAllowed'],
    ['terminal.integrated.profiles.linux', 'notAllowed'],
    ['env', 'unknownKey'],
    ['colors.nope', 'unknownKey'],
    ['nonsense', 'unknownKey'],
  ] as const) {
    const r = json(await s.ask({ v: 1, id: ID, op: 'get', key }));
    assert.deepEqual([r.ok, r.error], [false, error], key);
  }
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'get', key: 7 })), { v: 1, id: ID, ok: false, error: 'badValue', message: 'key must be a string' });
  s.close();
});

test('get: a host with no way to tell what the user set counts every value as set', async () => {
  const s = await start({ ...BASE }, { inspect: false });
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'get', key: 'cursorWidth' })).layer, 'settings');
  s.close();
});

test('set: the tab changes, the page gets the config, the reply tells the new value and layer', async () => {
  const s = await start({ ...BASE });
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 18 }),
    wire('{"v":1,"id":"req-1","ok":true,"key":"codeGty.fontSize","short":"size","value":18,"layer":"override"}'),
  );
  assert.equal(s.view.lastConfig()?.fontSize, 18);
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.fontSize': 18 });
  // A full key, BEL, a colour, a family.
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'set', key: 'terminal.integrated.lineHeight', value: 1.5 }, 'bel'),
    wire('{"v":1,"id":"req-1","ok":true,"key":"terminal.integrated.lineHeight","short":"lineHeight","value":1.5,"layer":"override"}', 'bel'),
  );
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'set', key: 'colors.background', value: '#102030' })), {
    v: 1, id: ID, ok: true, key: 'codeGty.colors.background', short: 'colors.background', value: '#102030', layer: 'override',
  });
  assert.equal(s.view.lastConfig()?.colors.background, '#102030');
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'set', key: 'font', value: "'Fira Code', monospace" })).value, "'Fira Code', monospace");
  assert.equal(s.view.lastConfig()?.fontFamily, "'Fira Code', monospace");
  // The program gets nothing but the replies, and the screen nothing.
  assert.equal(s.session.screenText().trim(), '');
  s.close();
});

test('set refuses with the code that says why, and changes nothing', async () => {
  const s = await start({ ...BASE });
  const configs = () => s.view.posts.filter((p) => p.type === 'config').length;
  const before = configs();
  const refuse = async (req: Record<string, unknown>, error: string, message: RegExp) => {
    const r = json(await s.ask({ v: 1, id: ID, op: 'set', ...req }));
    assert.equal(r.ok, false, JSON.stringify(req));
    assert.equal(r.error, error, JSON.stringify(req));
    assert.match(r.message, message, JSON.stringify(req));
    assert.deepEqual(Object.keys(r), ['v', 'id', 'ok', 'error', 'message']);
  };
  await refuse({ key: 'nonsense', value: 1 }, 'unknownKey', /unknown key "nonsense"/);
  await refuse({ key: 'colors.nope', value: '#000000' }, 'unknownKey', /unknown colour "nope"/);
  await refuse({ key: 'codeGty.env', value: {} }, 'notAllowed', /cannot be changed/);
  await refuse({ key: 'codeGty.sidecarPath', value: '/bin/x' }, 'notAllowed', /cannot be changed/);
  await refuse({ key: 'gty.browser', value: 'rm' }, 'notAllowed', /cannot be changed/);
  await refuse({ key: 'osc52', value: 'readWrite' }, 'notAllowed', /can be read but not changed/);
  await refuse({ key: 'codeGty.programSettings', value: 'save' }, 'notAllowed', /can be read but not changed/);
  await refuse({ key: 'size', value: 3 }, 'badValue', /size must be a number from 6 to 72/);
  await refuse({ key: 'size', value: '12' }, 'badValue', /size must be/);
  await refuse({ key: 'cursorStyle', value: 'bar' }, 'badValue', /one of block, line, underline/);
  await refuse({ key: 'colors', value: { nope: '#000000' } }, 'badValue', /unknown colour/);
  await refuse({ key: 'colors.background', value: 'red' }, 'badValue', /colour/);
  await refuse({ key: 'font', value: 'a\u0007b' }, 'badValue', /font family/);
  await refuse({ key: 'size' }, 'badValue', /needs a value/);
  await refuse({ key: 5, value: 1 }, 'badValue', /key must be a string/);
  await refuse({ value: 1 }, 'badValue', /key must be a string/);
  await refuse({ key: 'size', value: 12, persist: 'elsewhere' }, 'badValue', /persist must be/);
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.equal(configs(), before);
  s.close();
});

test('unset: removes one override, one colour, or (all) every override; the profile stays', async () => {
  const s = await start({ ...BASE });
  await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 18 });
  await s.ask({ v: 1, id: ID, op: 'set', key: 'colors.background', value: '#102030' });
  await s.ask({ v: 1, id: ID, op: 'set', key: 'colors.cursor', value: '#405060' });
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'unset', key: 'size' }),
    wire('{"v":1,"id":"req-1","ok":true,"key":"codeGty.fontSize","short":"size","value":14,"layer":"settings"}'),
  );
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'unset', key: 'colors.background' })).value, null);
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.colors': { cursor: '#405060' } });
  // Nothing to remove is not an error.
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'unset', key: 'size' }, 'bel')).ok, true);
  await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Presenter' });
  await s.ask({ v: 1, id: ID, op: 'set', key: 'lineHeight', value: 2 });
  assert.equal(await s.ask({ v: 1, id: ID, op: 'unset', all: true }), wire('{"v":1,"id":"req-1","ok":true,"all":true,"removed":2}'));
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.equal(s.session.settingsProfile, 'Presenter');
  assert.equal(s.view.lastConfig()?.fontSize, 22);
  // The errors.
  for (const [req, error, message] of [
    [{ key: 'nonsense' }, 'unknownKey', /unknown key/],
    [{ key: 'codeGty.env' }, 'notAllowed', /cannot be changed/],
    [{ key: 'osc52' }, 'notAllowed', /can be read but not changed/],
    [{ key: 'size', all: true }, 'badValue', /not both/],
    [{ all: 'yes' }, 'badValue', /all must be true or false/],
    [{}, 'badValue', /key must be a string/],
    [{ key: 'size', persist: 7 }, 'badValue', /persist must be/],
  ] as const) {
    const r = json(await s.ask({ v: 1, id: ID, op: 'unset', ...req }));
    assert.deepEqual([r.ok, r.error], [false, error], JSON.stringify(req));
    assert.match(r.message, message);
  }
  // `all: false` with a key is an ordinary unset.
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'unset', key: 'size', all: false })).ok, true);
  s.close();
});

test('font: family and size, a step, and the rules of OSC 50 set (all or nothing, 6 to 72)', async () => {
  const s = await start({ ...BASE });
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'font', family: "'Fira Code', monospace", size: 16 }),
    wire(`{"v":1,"id":"req-1","ok":true,"family":${JSON.stringify("'Fira Code', monospace")},"size":16,"familyLayer":"override","sizeLayer":"override"}`),
  );
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.fontFamily': "'Fira Code', monospace", 'codeGty.fontSize': 16 });
  // Steps from the size in use, in both directions, kept between 6 and 72.
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font', step: 2 })).size, 18);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font', step: -3 })).size, 15);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font', step: 66 })).size, 72);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font', step: -66 })).size, 6);
  // No fields: a query, which changes nothing.
  const q = json(await s.ask({ v: 1, id: ID, op: 'font' }));
  assert.deepEqual([q.ok, q.family, q.size], [true, "'Fira Code', monospace", 6]);
  // A size alone, a family alone; an empty family beside a size sets only the size.
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font', size: 12 })).size, 12);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font', family: '', size: 13 })).family, "'Fira Code', monospace");
  assert.equal(s.session.config().fontSize, 13);
  // The rules: nothing changes when any part is refused.
  const was = s.session.settingsOverrides;
  for (const [req, message] of [
    [{ family: 'Mono', size: 100 }, /size must be a number from 6 to 72/],
    [{ family: 'Mono', size: 5 }, /size must be/],
    [{ family: 'a\u0007b', size: 12 }, /font family/],
    [{ family: 'M'.repeat(1025) }, /font family/],
    [{ size: 12, step: 1 }, /a size or a step, not both/],
    [{ family: '' }, /family is empty/],
    [{ family: 3 }, /family must be a string/],
    [{ size: '12' }, /size must be a number/],
    [{ size: null }, /size must be a number/],
    [{ step: 1.5 }, /step must be an integer/],
    [{ step: 67 }, /step must be an integer/],
    [{ step: '1' }, /step must be an integer/],
    [{ family: 'Mono', persist: 'x' }, /persist must be/],
  ] as const) {
    const r = json(await s.ask({ v: 1, id: ID, op: 'font', ...req }));
    assert.deepEqual([r.ok, r.error], [false, 'badValue'], JSON.stringify(req));
    assert.match(r.message, message, JSON.stringify(req));
  }
  assert.deepEqual(s.session.settingsOverrides, was);
  // A step of 0 changes nothing.
  json(await s.ask({ v: 1, id: ID, op: 'font', step: 0 }));
  assert.deepEqual(s.session.settingsOverrides, was);
  s.close();
});

test('font after OSC 50: the same overrides, both ways', async () => {
  const s = await start({ ...BASE });
  s.feed(`${ESC}]50;Mono, monospace:size=17${ST}`);
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'font' })), { v: 1, id: ID, ok: true, family: 'Mono, monospace', size: 17, familyLayer: 'override', sizeLayer: 'override' });
  json(await s.ask({ v: 1, id: ID, op: 'font', size: 20 }));
  s.feed(`${ESC}]50;?${BEL}`);
  assert.equal(s.replies().at(-1), `${ESC}]50;Mono, monospace:size=20${BEL}`);
  s.close();
});

test('profile: no spec lists the active spec and the names; a name or none switches; the reply names ignored keys', async () => {
  const s = await start({ ...BASE });
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'profile' }),
    wire('{"v":1,"id":"req-1","ok":true,"spec":"","names":["Presenter","Light"]}'),
  );
  assert.equal(
    await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Presenter' }),
    wire('{"v":1,"id":"req-1","ok":true,"spec":"Presenter","ignored":["codeGty.osc52","gty.viewer"]}'),
  );
  assert.equal(s.session.settingsProfile, 'Presenter');
  assert.equal(s.view.lastConfig()?.fontSize, 22);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'profile' })).spec, 'Presenter');
  // A tab's own override for a key the profile sets goes, as for SetProfile.
  await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 30 });
  await s.ask({ v: 1, id: ID, op: 'set', key: 'lineHeight', value: 2 });
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Presenter' }, 'bel')).ok, true);
  assert.deepEqual(s.session.settingsOverrides, { 'terminal.integrated.lineHeight': 2 });
  // NAME:, and the empty spec back to the settings.
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'profile', spec: 'NAME:Light' })).ok, true);
  assert.equal(await s.ask({ v: 1, id: ID, op: 'profile', spec: '' }), wire('{"v":1,"id":"req-1","ok":true,"spec":"","ignored":[]}'));
  assert.equal(s.session.settingsProfile, undefined);
  s.close();
});

test('profile from a JSONC file: the path, a pointer, inline; and the errors profileNotFound, badSettingsFile, unsupportedSpec, badValue', async () => {
  const p = file('team.json', '// team\n{ "gty": { "p": { "codeGty.fontSize": 24, }, "n": 7 }, "secret-key-name": 1, }');
  const s = await start({ ...BASE });
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'profile', spec: `SETTINGS_PTR:${p}:/gty/p` })).ok, true);
  assert.equal(s.view.lastConfig()?.fontSize, 24);
  // The whole file as the profile: its other keys are named as ignored, never their values.
  const all = json(await s.ask({ v: 1, id: ID, op: 'profile', spec: `SETTINGS_PATH:${p}` }));
  assert.deepEqual(all, { v: 1, id: ID, ok: true, spec: `SETTINGS_PATH:${p}`, ignored: ['gty', 'secret-key-name'] });
  const inline = json(await s.ask({ v: 1, id: ID, op: 'profile', spec: `SETTINGS_INLINE:${b64('{"codeGty.fontSize": 9}')}` }));
  assert.equal(inline.ok, true);
  assert.equal(s.view.lastConfig()?.fontSize, 9);
  const before = s.session.settingsProfile;
  const refuse = async (spec: string, error: string, message: RegExp) => {
    const raw = await s.ask({ v: 1, id: ID, op: 'profile', spec });
    const r = json(raw);
    assert.deepEqual([r.ok, r.error], [false, error], spec);
    assert.match(r.message, message, spec);
    assert.deepEqual(Object.keys(r), ['v', 'id', 'ok', 'error', 'message']);
    return raw;
  };
  await refuse('Nope', 'profileNotFound', /no settings profile named "Nope"/);
  await refuse('Broken', 'profileNotFound', /no settings profile named "Broken"/);
  await refuse('toString', 'profileNotFound', /no settings profile/);
  await refuse(`SETTINGS_PATH:${join(dir, 'missing.json')}`, 'badSettingsFile', /cannot read/);
  await refuse(`SETTINGS_PATH:${file('bad.json', '{ "codeGty.fontSize": hunter2 }')}`, 'badSettingsFile', /is not JSON/);
  await refuse(`SETTINGS_PTR:${p}:/gty/nothing`, 'badSettingsFile', /nothing at that pointer/);
  await refuse(`SETTINGS_PTR:${p}:/gty/n`, 'badSettingsFile', /not a JSON object/);
  await refuse(`SETTINGS_PATH:${dir}`, 'badSettingsFile', /cannot read/);
  await refuse('FOO:bar', 'unsupportedSpec', /prefix FOO: is not supported/);
  await refuse('SETTINGS_JQ:.a', 'unsupportedSpec', /prefix SETTINGS_JQ:/);
  await refuse('SETTINGS_PATH:relative.json', 'badValue', /absolute path/);
  await refuse('SETTINGS_PATH:~/x.json', 'badValue', /absolute path/);
  await refuse(`SETTINGS_INLINE:${b64('[1]')}`, 'badValue', /not a JSON object/);
  // A file's contents are never in the reply; the profile did not change.
  const bad = await refuse(`SETTINGS_PATH:${file('bad2.json', '{ "x": hunter2 }')}`, 'badSettingsFile', /is not JSON/);
  assert.ok(!Buffer.from(bad.split('=')[1], 'base64').toString().includes('hunter2'));
  assert.equal(s.session.settingsProfile, before);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'profile', spec: 5 })).message, 'spec must be a string');
  s.close();
});

test('profile: more ignored keys than fit are counted, and long names cut', async () => {
  const many: Record<string, number> = {};
  for (let i = 0; i < 40; i++) many[`k${i}`] = i;
  many['x'.repeat(100)] = 1;
  const s = await start({ ...BASE });
  const r = json(await s.ask({ v: 1, id: ID, op: 'profile', spec: `SETTINGS_INLINE:${b64(JSON.stringify(many))}` }));
  assert.equal(r.ignored.length, 32);
  assert.equal(r.ignoredMore, 9);
  const long = json(await s.ask({ v: 1, id: ID, op: 'profile', spec: `SETTINGS_INLINE:${b64(JSON.stringify({ ['x'.repeat(100)]: 1 }))}` }));
  assert.deepEqual(long.ignored, [`${'x'.repeat(64)}…`]);
  s.close();
});

test('a reply that has to wait still comes before the DA1 that follows the request', async () => {
  let release!: (text: string) => void;
  const slow = new Promise<string>((r) => (release = r));
  const p = file('slow.json', '{}');
  const s = await start({ ...BASE }, { readText: (path) => (path === p ? slow : readTextFile(path)) });
  s.feed(`${request({ v: 1, id: 'w', op: 'profile', spec: `SETTINGS_PATH:${p}` })}${ESC}[c`);
  await tick();
  // The stream is held: neither the reply nor the DA1 answer yet, and output after them waits too.
  s.feed('later');
  await tick();
  assert.deepEqual(s.replies(), []);
  assert.equal(s.session.screenText().trim(), '');
  release('{"codeGty.fontSize": 31}');
  await until(() => s.sidecar.inputs.length >= 2, 'the reply and the DA1 answer');
  const got = s.replies();
  assert.equal(json(got[0]).id, 'w');
  assert.equal(json(got[0]).ok, true);
  assert.match(got[1], /^\x1b\[\?62;/);
  await until(() => /later/.test(s.session.screenText()), 'the output after it');
  assert.equal(s.view.lastConfig()?.fontSize, 31);
  s.close();
});

test('a request that waits and never finishes is given up after MAX_CONTROL_WAIT_MS, with the log saying so', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logs: string[] = [];
  const pty: string[] = [];
  const engine = new HostEngine(
    loadVtSync(vtModule),
    { cols: 20, rows: 5, scrollbackLines: 10, colors: {}, cursorStyle: 'block', cursorBlink: false, xtversion: 'x', answerback: '', clipboard: 'write' },
    {
      writePty: (d) => pty.push(latin1(d)),
      forward: () => undefined,
      control: () => new Promise<void>(() => undefined),
      log: (m) => void logs.push(m),
    },
  );
  engine.push(bytes(`${request({ v: 1, id: 'w', op: 'hello' })}${ESC}[c`));
  assert.deepEqual(pty, []);
  t.mock.timers.tick(MAX_CONTROL_WAIT_MS - 1);
  assert.deepEqual(pty, []);
  t.mock.timers.tick(1);
  assert.equal(pty.length, 1);
  assert.match(pty[0], /^\x1b\[\?62;/);
  assert.match(logs[0], /Gty\.Ctl: no answer after 15000 ms/);
  engine.dispose();
});

// ---- saving: unsigned, and programSettings "tab" -------------------------------------------------

test('persist or proof: unsigned (or under programSettings "tab"), the change is applied to the tab only, and the reply says why', async () => {
  const notSaved = (extra = '') =>
    wire(`{"v":1,"id":"req-1","ok":false,"error":"notTrusted","message":"applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN","reason":"notSigned","applied":"tab"${extra}}`);
  const tabOnly = () => wire('{"v":1,"id":"req-1","ok":false,"error":"denied","message":"applied to this tab; not saved: codeGty.programSettings is \\"tab\\", so nothing is saved","applied":"tab"}');
  for (const programSettings of ['save', 'tab', undefined]) {
    const s = await start({ ...BASE, ...(programSettings ? { 'codeGty.programSettings': programSettings } : {}) });
    const tab = programSettings === 'tab';
    const refused = tab ? tabOnly : notSaved;
    const code = tab ? 'denied' : 'notTrusted';
    assert.equal(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true }), refused(), String(programSettings));
    assert.equal(s.session.config().fontSize, 18);
    assert.equal(await s.ask({ v: 1, id: ID, op: 'set', key: 'lineHeight', value: 1.4, persist: 'user' }, 'bel'), refused().replace(/\x1b\\$/, BEL));
    assert.equal(s.session.config().lineHeight, 1.4);
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'set', key: 'scrollback', value: 500, persist: 'workspace' })).error, code);
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'set', key: 'bell', value: true, persist: 'file' })).error, code);
    assert.equal(s.session.config().enableBell, true);
    // A proof alone counts as asking to save; this one names a challenge the tab never gave.
    const proof = { kind: 'local', challenge: 'AAAA', mac: 'BBBB' };
    const r = json(await s.ask({ v: 1, id: ID, op: 'set', key: 'cursorWidth', value: 3, proof }));
    assert.deepEqual([r.error, r.reason, r.applied], tab ? ['denied', undefined, 'tab'] : ['notTrusted', 'unknownChallenge', 'tab']);
    assert.equal(s.session.config().cursorWidth, 3);
    // Every op that changes the tab.
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'unset', key: 'size', persist: true })).error, code);
    assert.equal(s.session.config().fontSize, 14);
    // unset all is for the tab only: asking to save it is a request error, and nothing changes.
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'unset', all: true, persist: true })).error, 'badValue');
    assert.notDeepEqual(s.session.settingsOverrides, {});
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'unset', all: true })).ok, true);
    assert.deepEqual(s.session.settingsOverrides, {});
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font', family: 'Mono', size: 20, persist: true })).error, code);
    assert.deepEqual(s.session.config().fontSize, 20);
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Presenter', persist: true })).error, code);
    assert.equal(s.session.settingsProfile, 'Presenter');
    // Nothing else is written: no checkpointed setting, no log of a save.
    assert.ok(!s.logs.some((l) => /save/i.test(l)));
    // An error in the request wins over the save.
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 1, persist: true })).error, 'badValue');
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Nope', persist: true })).error, 'profileNotFound');
    s.close();
  }
});

test('challenge: 16 random bytes, a new one each time, good for 10 s; none under programSettings "tab"', async () => {
  const s = await start({ ...BASE });
  const a = json(await s.ask({ v: 1, id: ID, op: 'challenge' }));
  assert.deepEqual(Object.keys(a), ['v', 'id', 'ok', 'challenge', 'ttlMs']);
  assert.equal(a.ok, true);
  assert.equal(a.ttlMs, 10000);
  assert.match(a.challenge, /^[A-Za-z0-9+/]{22}==$/);
  assert.equal(Buffer.from(a.challenge, 'base64').length, 16);
  const b = json(await s.ask({ v: 1, id: ID, op: 'challenge' }, 'bel'));
  assert.notEqual(b.challenge, a.challenge);
  s.close();
  const t = await start({ ...BASE, 'codeGty.programSettings': 'tab' });
  assert.equal(
    await t.ask({ v: 1, id: ID, op: 'challenge' }),
    wire('{"v":1,"id":"req-1","ok":false,"error":"denied","message":"codeGty.programSettings is \\"tab\\": nothing is saved, so there is no challenge to sign"}'),
  );
  t.close();
});

// ---- signed saves (§9.1) -----------------------------------------------------------------------

/** Settings that can be saved to: what each update was asked, and the values after it. */
function savable(settings: Record<string, unknown>, where: 'user' | 'workspace' | 'file' = 'user') {
  const calls: { key: string; value: unknown; scope: string }[] = [];
  const updateSetting = async (key: string, change: (current: unknown) => unknown, scope: string): Promise<SaveResult> => {
    const value = change(settings[key]);
    calls.push({ key, value, scope });
    if (value === undefined) delete settings[key];
    else settings[key] = value;
    return { ok: true, scope: scope === 'auto' ? where : (scope as 'user' | 'workspace' | 'file') };
  };
  return { calls, updateSetting };
}

const hmac = (key: string | Buffer, message: string) => createHmac('sha256', key).update(message, 'utf8').digest('base64');

type Started = Awaited<ReturnType<typeof start>>;

/** What the CLI does: a challenge from the tab, then the request with a proof over it. */
async function sign(s: Started, req: Record<string, unknown>, kind: 'local' | 'token', key: string | Buffer, challenge?: string): Promise<Record<string, unknown>> {
  const c = challenge ?? json(await s.ask({ v: 1, id: 'c', op: 'challenge' })).challenge;
  return { ...req, proof: { kind, challenge: c, mac: hmac(key, macMessage(kind, c, req)) } };
}

test('a token-signed save: saved where the key is set, the tab follows the setting again, the reply says where', async () => {
  const settings: Record<string, unknown> = { ...BASE };
  const store = savable(settings);
  const s = await start(settings, { updateSetting: store.updateSetting });
  const token = s.token()!;
  assert.match(token, /^[0-9a-f]{32}$/);
  s.session.setOverride('size', 30);

  const req = { v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true };
  const r = json(await s.ask(await sign(s, req, 'token', token)));
  assert.deepEqual(r, { v: 1, id: ID, ok: true, key: 'codeGty.fontSize', short: 'size', value: 18, layer: 'settings', saved: ['codeGty.fontSize'], scope: 'user' });
  assert.deepEqual(store.calls, [{ key: 'codeGty.fontSize', value: 18, scope: 'auto' }]);
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.ok(s.logs.some((l) => /saved codeGty\.fontSize to the user settings/.test(l)));
  assert.equal(s.logs.filter((l) => /token MACs are checked with Web Crypto/.test(l)).length, 1);

  // The scope asked for is passed on.
  await s.ask(await sign(s, { v: 1, id: ID, op: 'set', key: 'lineHeight', value: 1.5, persist: 'workspace' }, 'token', token));
  assert.deepEqual(store.calls.at(-1), { key: 'terminal.integrated.lineHeight', value: 1.5, scope: 'workspace' });

  // Colours merge into codeGty.colors, one at a time; the last one removes the key.
  const red = json(await s.ask(await sign(s, { v: 1, id: ID, op: 'set', key: 'colors.red', value: '#aa0000', persist: true }, 'token', token)));
  assert.deepEqual(red.saved, ['codeGty.colors']);
  assert.deepEqual(store.calls.at(-1)!.value, { foreground: '#222222', red: '#aa0000' });
  await s.ask(await sign(s, { v: 1, id: ID, op: 'unset', key: 'colors.red', persist: true }, 'token', token));
  assert.deepEqual(store.calls.at(-1)!.value, { foreground: '#222222' });
  await s.ask(await sign(s, { v: 1, id: ID, op: 'unset', key: 'colors.foreground', persist: true }, 'token', token));
  assert.equal(store.calls.at(-1)!.value, undefined);
  assert.equal('codeGty.colors' in settings, false);

  // font saves both keys.
  const f = json(await s.ask(await sign(s, { v: 1, id: ID, op: 'font', family: 'Mono', size: 16, persist: true }, 'token', token)));
  assert.deepEqual(f.saved, ['codeGty.fontFamily', 'codeGty.fontSize']);
  assert.deepEqual(store.calls.slice(-2).map((c) => [c.key, c.value]), [['codeGty.fontFamily', 'Mono'], ['codeGty.fontSize', 16]]);

  // profile saves codeGty.settingsProfile, and the tab follows it (RIS comes back to it).
  const p = json(await s.ask(await sign(s, { v: 1, id: ID, op: 'profile', spec: 'Presenter', persist: true }, 'token', token)));
  assert.deepEqual([p.ok, p.saved, p.scope], [true, ['codeGty.settingsProfile'], 'user']);
  assert.deepEqual(store.calls.at(-1), { key: 'codeGty.settingsProfile', value: 'Presenter', scope: 'auto' });
  assert.equal(s.session.settingsProfile, 'Presenter');
  s.feed(`${ESC}c`);
  await tick();
  assert.equal(s.session.settingsProfile, 'Presenter');

  // The profile sets the font size: saved, but the profile still wins in this tab.
  const shadowed = json(await s.ask(await sign(s, { v: 1, id: ID, op: 'set', key: 'size', value: 17, persist: true }, 'token', token)));
  assert.equal(shadowed.shadowedBy, 'profile');
  assert.equal(s.session.config().fontSize, 22);
  const plain = json(await s.ask(await sign(s, { v: 1, id: ID, op: 'set', key: 'cursorWidth', value: 2, persist: true }, 'token', token)));
  assert.equal(plain.shadowedBy, undefined);
  s.close();
});

test('refused signatures: used, altered, wrong key, unknown; each changes the tab only and names the reason', async () => {
  const settings: Record<string, unknown> = { ...BASE };
  const store = savable(settings);
  const s = await start(settings, { updateSetting: store.updateSetting });
  const token = s.token()!;
  const reason = async (req: Record<string, unknown>) => {
    const r = json(await s.ask(req));
    assert.equal(r.error, 'notTrusted', JSON.stringify(r));
    assert.equal(r.applied, 'tab');
    assert.match(r.message, /^applied to this tab; not saved: /);
    return r.reason;
  };
  const req = { v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true };
  const good = await sign(s, req, 'token', token);
  assert.equal(json(await s.ask(good)).ok, true);
  // Replayed in the same tab.
  assert.equal(await reason(good), 'usedChallenge');
  assert.equal(s.session.config().fontSize, 18);
  // Signed for 18, sent with 19.
  assert.equal(await reason({ ...(await sign(s, req, 'token', token)), value: 19 }), 'wrongMac');
  assert.equal(s.session.config().fontSize, 19);
  assert.deepEqual(s.session.settingsOverrides, { 'codeGty.fontSize': 19 });
  // Another key, or a mangled MAC.
  assert.equal(await reason(await sign(s, req, 'token', 'ffffffffffffffffffffffffffffffff')), 'wrongMac');
  const mangled = await sign(s, req, 'token', token);
  assert.equal(await reason({ ...mangled, proof: { ...(mangled.proof as object), mac: 'not base64 at all' } }), 'wrongMac');
  // A token MAC signed as local (the host has no secret in this test).
  assert.equal(await reason(await sign(s, req, 'local', token)), 'noLocalSecret');
  // A challenge nobody gave.
  assert.equal(await reason(await sign(s, req, 'token', token, 'AAAAAAAAAAAAAAAAAAAAAA==')), 'unknownChallenge');
  assert.equal(store.calls.length, 1);
  // A request error still wins, and the challenge it named is used up all the same.
  const c = json(await s.ask({ v: 1, id: 'c', op: 'challenge' })).challenge;
  assert.equal(json(await s.ask(await sign(s, { ...req, value: 1 }, 'token', token, c))).error, 'badValue');
  assert.equal(await reason(await sign(s, req, 'token', token, c)), 'usedChallenge');
  // A malformed proof is a request error.
  assert.equal(json(await s.ask({ ...req, proof: { kind: 'ssh', challenge: c, mac: 'x' } })).error, 'badValue');
  assert.equal(store.calls.length, 1);
  s.close();
});

test('challenges are per tab, at most 8 at once', async () => {
  const settings: Record<string, unknown> = { ...BASE };
  const store = savable(settings);
  const a = await start(settings, { updateSetting: store.updateSetting });
  const b = await start(settings, { updateSetting: store.updateSetting });
  const req = { v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true };
  // a's challenge, signed with b's own token, sent to b: refused, and gone from a too.
  const fromA = json(await a.ask({ v: 1, id: 'c', op: 'challenge' })).challenge;
  const r = json(await b.ask(await sign(b, req, 'token', b.token()!, fromA)));
  assert.deepEqual([r.error, r.reason], ['notTrusted', 'otherTab']);
  assert.equal(json(await a.ask(await sign(a, req, 'token', a.token()!, fromA))).reason, 'usedChallenge');
  // The two tabs have their own tokens.
  assert.notEqual(a.token(), b.token());
  assert.equal(json(await b.ask(await sign(b, req, 'token', a.token()!))).reason, 'wrongMac');
  // Nine challenges: the first is pushed out.
  const nine: string[] = [];
  for (let i = 0; i < 9; i++) nine.push(json(await a.ask({ v: 1, id: 'c', op: 'challenge' })).challenge);
  assert.equal(json(await a.ask(await sign(a, req, 'token', a.token()!, nine[0]))).reason, 'unknownChallenge');
  assert.equal(json(await a.ask(await sign(a, req, 'token', a.token()!, nine[8]))).ok, true);
  assert.equal(json(await a.ask(await sign(a, req, 'token', a.token()!, nine[1]))).ok, true);
  assert.equal(store.calls.length, 2);
  a.close();
  b.close();
});

test('a local-signed save is checked on the host\'s machine, with its secret', async (t) => {
  const keys = mkdtempSync(join(tmpdir(), 'gty-key-'));
  t.after(() => rmSync(keys, { recursive: true, force: true }));
  ensureLocalKey(keys);
  const secret = readLocalKey(keys)!;
  const settings: Record<string, unknown> = { ...BASE };
  const store = savable(settings);
  const s = await start(settings, { updateSetting: store.updateSetting, verifyLocalMac: async (m, mac) => verifyLocalMac(keys, m, mac) });
  const req = { v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true };
  assert.equal(json(await s.ask(await sign(s, req, 'local', secret))).ok, true);
  assert.equal(json(await s.ask(await sign(s, req, 'local', Buffer.alloc(32, 1)))).reason, 'wrongMac');
  rmSync(keys, { recursive: true, force: true });
  assert.equal(json(await s.ask(await sign(s, req, 'local', secret))).reason, 'noLocalSecret');
  assert.equal(store.calls.length, 1);
  s.close();
});

test('the wall clock does not matter: a save signed with the clock years off still verifies', async (t) => {
  const settings: Record<string, unknown> = { ...BASE };
  const store = savable(settings);
  const s = await start(settings, { updateSetting: store.updateSetting });
  t.mock.timers.enable({ apis: ['Date'], now: new Date('1999-12-31T23:59:59Z').getTime() });
  try {
    const signed = await sign(s, { v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true }, 'token', s.token()!);
    t.mock.timers.setTime(new Date('2041-01-01T00:00:00Z').getTime());
    assert.equal(json(await s.ask(signed)).ok, true);
  } finally {
    t.mock.timers.reset();
  }
  s.close();
});

test('signed, but saving is refused or fails: the tab changes, the reply says why (noPersist, badSettingsFile, programSettings)', async () => {
  const req = { v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true };
  // A host that cannot save.
  const none = await start({ ...BASE });
  assert.equal(
    await none.ask(await sign(none, req, 'token', none.token()!)),
    wire('{"v":1,"id":"req-1","ok":false,"error":"noPersist","message":"applied to this tab; not saved: this terminal cannot save settings","applied":"tab"}'),
  );
  assert.equal(none.session.config().fontSize, 18);
  none.close();
  // A settings file that is not an object; a host that throws.
  for (const fail of [async () => ({ ok: false, error: 'badSettingsFile', message: 'settings.json is not a JSON object, so it was not changed' }) as SaveResult, async (): Promise<SaveResult> => { throw new Error('disk full'); }]) {
    const s = await start({ ...BASE }, { updateSetting: fail });
    const r = json(await s.ask(await sign(s, req, 'token', s.token()!)));
    assert.deepEqual([r.error, r.applied], ['badSettingsFile', 'tab']);
    assert.match(r.message, /^applied to this tab; not saved: (settings\.json is not a JSON object|disk full)/);
    assert.equal(s.session.config().fontSize, 18);
    s.close();
  }
  // programSettings turned to "tab" after the challenge: signed or not, nothing is saved.
  const settings: Record<string, unknown> = { ...BASE };
  const store = savable(settings);
  const s = await start(settings, { updateSetting: store.updateSetting });
  const signed = await sign(s, req, 'token', s.token()!);
  settings['codeGty.programSettings'] = 'tab';
  const r = json(await s.ask(signed));
  assert.deepEqual([r.error, r.applied], ['denied', 'tab']);
  assert.equal(s.session.config().fontSize, 18);
  // ... and "off": nothing changes at all.
  settings['codeGty.programSettings'] = 'save';
  const again = await sign(s, { ...req, value: 20 }, 'token', s.token()!);
  settings['codeGty.programSettings'] = 'off';
  assert.equal(await s.ask(again), denied());
  assert.equal(s.session.config().fontSize, 18);
  assert.deepEqual(store.calls, []);
  s.close();
});

// ---- malformed requests ------------------------------------------------------------------------

test('malformed requests: a reply when an id can be read, none when not; ids echoed', async () => {
  const s = await start({ ...BASE });
  assert.equal(await s.ask({ v: 2, id: 'old', op: 'hello' }), wire('{"v":1,"id":"old","ok":false,"error":"badValue","message":"unsupported protocol version 2; this terminal speaks 1"}'));
  assert.equal(
    await s.ask({ v: 1, id: 'no-op' }, 'bel'),
    wire('{"v":1,"id":"no-op","ok":false,"error":"badValue","message":"the request has no op"}', 'bel'),
  );
  assert.equal(await s.ask({ v: 1, id: 'x', op: 'reboot' }), wire('{"v":1,"id":"x","ok":false,"error":"badValue","message":"unknown op \\"reboot\\""}'));
  assert.equal(json(await s.ask({ v: 1, id: 'ünï ✓ "q" \\', op: 'nope' })).id, 'ünï ✓ "q" \\');
  // The id is only echoed: a hostile one cannot end the reply early.
  const evil = `a${ESC}\\${BEL}b`;
  const raw = await s.ask({ v: 1, id: evil, op: 'hello' });
  const payload = raw.slice(`${ESC}]1337;Gty.Ctl=`.length, -2);
  assert.ok(raw.endsWith(ST) && /^[A-Za-z0-9+/=]+$/.test(payload));
  assert.equal(json(raw).id, evil);
  // No id to answer to: nothing is written, nothing shown, and the log says why.
  s.replies();
  for (const body of ['', 'not base64 json!', b64('{'), b64('[1,2]'), b64('"s"'), b64('{"v":1,"op":"hello"}'), b64('{"v":1,"id":5,"op":"hello"}'), b64(`{"v":1,"id":"${'x'.repeat(MAX_CTL_ID + 1)}","op":"hello"}`), Buffer.from([0xff, 0xfe]).toString('base64')]) {
    s.feed(`${ESC}]1337;Gty.Ctl=${body}${ST}`);
    s.feed(`${ESC}]1337;Gty.Ctl=${body}${BEL}`);
  }
  s.feed(`${ESC}]1337;Gty.Ctl${ST}`);
  assert.deepEqual(s.replies(), []);
  assert.equal(s.session.screenText().trim(), '');
  assert.equal(s.logs.filter((l) => /Gty\.Ctl ignored/.test(l)).length, 19);
  // The terminal still answers afterwards.
  assert.equal(json(await s.ask({ v: 1, id: 'still', op: 'hello' })).id, 'still');
  s.close();
});

test('a request is not changed by what the sender puts in unknown fields', async () => {
  const s = await start({ ...BASE });
  const r = json(await s.ask({ v: 1, id: ID, op: 'get', key: 'size', extra: { a: 1 }, ok: false, error: 'x', value: 1 }));
  assert.deepEqual(r, { v: 1, id: ID, ok: true, key: 'codeGty.fontSize', short: 'size', value: 14, layer: 'settings' });
  s.close();
});

// ---- codeGty.programSettings -----------------------------------------------------------------

const denied = (id = ID) => wire(`{"v":1,"id":"${id}","ok":false,"error":"denied","message":"codeGty.programSettings is \\"off\\": programs cannot change this terminal"}`);

test('programSettings off: set, unset, font and profile are denied before anything is read; queries still answer', async () => {
  const s = await start({ ...BASE, 'codeGty.programSettings': 'off' });
  assert.equal(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 18 }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'set', key: 'nonsense', value: 1 }, 'bel'), denied().replace(/\x1b\\$/, BEL));
  assert.equal(await s.ask({ v: 1, id: ID, op: 'unset', key: 'size' }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'unset', all: true }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'font', size: 20 }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'font', step: 1 }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'font', family: 'Mono', persist: true }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'profile', spec: 'Presenter' }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'profile', spec: '' }), denied());
  assert.equal(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 18, persist: true }), denied());
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.equal(s.session.settingsProfile, undefined);
  // Queries.
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'hello' })).ok, true);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'get', key: 'size' })).value, 14);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'get' })).values.length, 16);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'font' })).size, 14);
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'profile' })).names, ['Presenter', 'Light']);
  assert.deepEqual(json(await s.ask({ v: 1, id: ID, op: 'get', key: 'programSettings' })).value, 'off');
  // Nothing can be saved, so there is no challenge either.
  assert.equal(await s.ask({ v: 1, id: ID, op: 'challenge' }), denied());
  // A malformed request is still told so.
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'nope' })).error, 'badValue');
  s.close();
});

/** Sequences that change how the tab looks: each with a way to see its effect. */
const SEQUENCES: { name: string; send: string; effect: (s: Awaited<ReturnType<typeof start>>) => boolean }[] = [
  { name: 'SetColors fg (OSC 10)', send: `${ESC}]1337;SetColors=fg=ff0000${ST}`, effect: (s) => s.injected() === `${ESC}]10;rgb:ff/00/00${ST}` },
  { name: 'SetColors selbg (an override)', send: `${ESC}]1337;SetColors=selbg=112233${ST}`, effect: (s) => s.session.settingsOverrides['codeGty.colors'] !== undefined },
  { name: 'SetColors preset', send: `${ESC}]1337;SetColors=preset=Light${ST}`, effect: (s) => s.session.settingsOverrides['codeGty.colors'] !== undefined },
  { name: 'CursorShape', send: `${ESC}]1337;CursorShape=1${ST}`, effect: (s) => s.injected() === `${ESC}[6 q` },
  { name: 'HighlightCursorLine', send: `${ESC}]1337;HighlightCursorLine=yes${BEL}`, effect: (s) => s.session.settingsOverrides['codeGty.highlightCursorLine'] === true },
  { name: 'ClearScrollback', send: `${ESC}]1337;ClearScrollback${ST}`, effect: (s) => s.injected() === `${ESC}[3J` },
  { name: 'SetProfile', send: `${ESC}]1337;SetProfile=Presenter${ST}`, effect: (s) => s.session.settingsProfile === 'Presenter' },
  { name: 'SetProfile (no semicolon)', send: `${ESC}]1337SetProfile=Presenter${BEL}`, effect: (s) => s.session.settingsProfile === 'Presenter' },
  { name: 'OSC 50 font', send: `${ESC}]50;Mono, monospace:size=17${ST}`, effect: (s) => s.session.config().fontSize === 17 },
  { name: 'OSC 50 size step', send: `${ESC}]50;#+3${BEL}`, effect: (s) => s.session.config().fontSize === 20 },
  { name: 'OSC 50 menu entry', send: `${ESC}]50;#2${ST}`, effect: (s) => s.session.config().fontFamily.includes('JetBrains') },
  { name: 'OSC 50 Konsole CursorShape', send: `${ESC}]50;CursorShape=2${ST}`, effect: (s) => s.injected() === `${ESC}[4 q` },
  { name: 'OSC 50 Konsole CustomCursorColor', send: `${ESC}]50;CustomCursorColor=#102030${ST}`, effect: (s) => s.injected() === `${ESC}]12;rgb:10/20/30${ST}` },
];

test('programSettings off: every sequence that changes the tab is refused; the queries answer; the log says so once per kind', async () => {
  const s = await start({ ...BASE, 'codeGty.programSettings': 'off' });
  for (const q of SEQUENCES) {
    s.injected();
    s.feed(q.send);
    await tick();
    assert.equal(q.effect(s), false, q.name);
  }
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.equal(s.session.settingsProfile, undefined);
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  assert.deepEqual(s.replies(), []);
  // Each kind once, however often it comes.
  s.feed(`${ESC}]1337;SetColors=fg=ff0000${ST}`.repeat(5));
  const refusals = s.logs.filter((l) => /ignored: codeGty\.programSettings is "off"/.test(l));
  assert.deepEqual(refusals.map((l) => /\d+: (.+?) ignored/.exec(l)![1]).sort(), ['CursorShape', 'ClearScrollback', 'HighlightCursorLine', 'OSC 50', 'SetColors', 'SetProfile'].sort());
  // Queries and information the program may still use.
  s.feed(`${ESC}]50;?${ST}${ESC}]1337;ReportCellSize${ST}${ESC}]1337;Capabilities${BEL}${ESC}]1337;ReportVariable=${b64('profileName')}${ST}`);
  const got = s.replies();
  assert.equal(got.length, 4);
  assert.equal(got[0], `${ESC}]50;${BUNDLED_FONT}:size=14${ST}`);
  assert.match(got[1], /^\x1b\]1337;ReportCellSize=/);
  assert.match(got[2], /^\x1b\]1337;Capabilities=/);
  s.feed(`${ESC}]1337;SetUserVar=a=${b64('1')}${ST}${ESC}]1337;RemoteHost=me@box${ST}`);
  assert.equal(s.session.userVariables.a, '1');
  s.close();
});

test('programSettings save, tab and unset: sequences change the tab', async () => {
  for (const value of ['save', 'tab', undefined, 'nonsense', 3]) {
    const s = await start({ ...BASE, ...(value === undefined ? {} : { 'codeGty.programSettings': value }) });
    for (const q of SEQUENCES) {
      s.injected();
      s.feed(q.send);
      await tick();
      assert.equal(q.effect(s), true, `${q.name} (${String(value)})`);
    }
    // Gty.Ctl too.
    assert.equal(json(await s.ask({ v: 1, id: ID, op: 'set', key: 'lineHeight', value: 1.6 })).ok, true, String(value));
    assert.equal(s.logs.filter((l) => /programSettings/.test(l)).length, 0);
    s.close();
  }
});

test('programSettings read again at each request: turning it off takes effect at once, and back on', async () => {
  const settings: Record<string, unknown> = { ...BASE };
  const s = await start(settings);
  assert.equal(json(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 18 })).ok, true);
  settings['codeGty.programSettings'] = 'off';
  assert.equal(await s.ask({ v: 1, id: ID, op: 'set', key: 'size', value: 19 }), denied());
  s.feed(`${ESC}]50;#+1${ST}`);
  assert.equal(s.session.config().fontSize, 18);
  settings['codeGty.programSettings'] = 'save';
  s.feed(`${ESC}]50;#+1${ST}`);
  assert.equal(s.session.config().fontSize, 19);
  s.close();
});
