// A tab's settings layers in the shared session (PLAN-osc1337-osc50-control
// §4.1): the start profile, overrides, profile switches, RIS (and not
// DECSTR), and the checkpoint `meta` that carries them across a reload.
// Runs core/session.ts with the real libghostty-vt engine and a fake
// platform, view and sidecar.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWebviewConfig } from '../../src/core/config';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import { CreateOptions, SessionHost, TerminalSession } from '../../src/core/session';
import type { Claimed, SidecarClient } from '../../src/core/sidecarClient';
import type { HostToWebview, WebviewConfig } from '../../src/shared/messages';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const vtModule = new WebAssembly.Module(readFileSync(WASM));
const tick = () => new Promise((r) => setImmediate(r));

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  assert.ok(cond(), `timed out waiting for ${what}`);
}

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
  /** The config in the last `config` or `init` message. */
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
  checkpoints: { id: number; meta: Record<string, unknown> }[] = [];
  claimed: Claimed | undefined;
  allocateId(): number {
    return 7;
  }
  spawnSession(): void {
    this.spawned++;
  }
  input(): void {}
  resize(): void {}
  ack(): void {}
  kill(): void {}
  forget(): void {}
  queryProcess(): void {}
  decode(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  checkpoint(id: number, _position: number, meta: object): void {
    // As the daemon keeps it: JSON.
    this.checkpoints.push({ id, meta: JSON.parse(JSON.stringify(meta)) });
  }
  claim(): Promise<Claimed | undefined> {
    return Promise.resolve(this.claimed);
  }
}

function makeSession(settings: Record<string, unknown>, sidecar: FakeSidecar, options: CreateOptions = {}) {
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
    setTabColor: () => undefined,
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

async function start(settings: Record<string, unknown>, sidecar: FakeSidecar, options: CreateOptions = {}) {
  const s = makeSession(settings, sidecar, options);
  s.view.send({ type: 'ready' });
  s.view.send({ type: 'resize', cols: 80, rows: 24, cellWidth: 9, cellHeight: 18 });
  await until(() => s.session.id !== 0 && (sidecar.spawned > 0 || !!sidecar.claimed), 'the session to start');
  await tick();
  return s;
}

function close(s: { session: TerminalSession; view: FakeView }): void {
  s.session.kill();
  s.view.dispose();
}

const SETTINGS = {
  'codeGty.fontSize': 14,
  'codeGty.colors': { background: '#000000' },
  'codeGty.settingsProfiles': {
    Start: { 'codeGty.fontSize': 20 },
    Presenter: { 'codeGty.fontSize': 22, 'terminal.integrated.lineHeight': 1.2, 'codeGty.colors': { background: '#fdfdfd' } },
  },
  'codeGty.settingsProfile': 'Start',
};

test('a new tab starts with codeGty.settingsProfile; overrides win over it', async () => {
  const sidecar = new FakeSidecar();
  const s = await start(SETTINGS, sidecar);
  assert.equal(s.session.settingsProfile, 'Start');
  assert.equal(s.session.config().fontSize, 20);
  assert.equal(s.view.lastConfig()?.fontSize, 20);
  assert.ok(s.session.setOverride('size', 30).ok);
  assert.equal(s.session.config().fontSize, 30);
  assert.equal(s.view.lastConfig()?.fontSize, 30);
  const refused = s.session.setOverride('codeGty.osc52', 'readWrite');
  assert.ok(!refused.ok && refused.error === 'notAllowed');
  assert.ok(s.session.unsetOverride('size').ok);
  assert.equal(s.view.lastConfig()?.fontSize, 20);
  close(s);
});

test('a tab with no start profile, and an unknown one, uses settings', async () => {
  for (const spec of ['', 'Nope']) {
    const sidecar = new FakeSidecar();
    const s = await start({ ...SETTINGS, 'codeGty.settingsProfile': spec }, sidecar);
    assert.equal(s.session.settingsProfile, undefined, spec);
    assert.equal(s.session.config().fontSize, 14);
    close(s);
  }
});

test('switching profile keeps the overrides for keys the profile does not set', async () => {
  const sidecar = new FakeSidecar();
  const s = await start(SETTINGS, sidecar);
  s.session.setOverride('size', 30);
  s.session.setOverride('letterSpacing', 2);
  s.session.setOverride('colors.background', '#101010');
  s.session.setOverride('colors.selectionBackground', '#202020');
  const r = await s.session.switchProfile('Presenter');
  assert.ok(r.ok);
  assert.equal(s.session.settingsProfile, 'Presenter');
  assert.deepEqual(s.session.settingsOverrides, { 'terminal.integrated.letterSpacing': 2, 'codeGty.colors': { selectionBackground: '#202020' } });
  const cfg = s.view.lastConfig()!;
  assert.equal(cfg.fontSize, 22);
  assert.equal(cfg.lineHeight, 1.2);
  assert.equal(cfg.letterSpacing, 2);
  assert.deepEqual(cfg.colors, { background: '#fdfdfd', selectionBackground: '#202020' });
  // An unknown profile changes nothing.
  const missing = await s.session.switchProfile('Nope');
  assert.ok(!missing.ok && missing.error === 'profileNotFound');
  assert.equal(s.session.settingsProfile, 'Presenter');
  // Back to settings: removes no overrides.
  assert.ok((await s.session.switchProfile('')).ok);
  assert.equal(s.session.settingsProfile, undefined);
  assert.deepEqual(s.session.settingsOverrides, { 'terminal.integrated.letterSpacing': 2, 'codeGty.colors': { selectionBackground: '#202020' } });
  assert.equal(s.session.config().fontSize, 14);
  close(s);
});

test('RIS clears the overrides and goes back to the start profile; DECSTR does not', async () => {
  const sidecar = new FakeSidecar();
  const s = await start(SETTINGS, sidecar);
  s.session.setOverride('letterSpacing', 2);
  await s.session.switchProfile('Presenter');
  const out = (text: string) => s.session.onOutput(new TextEncoder().encode(text));
  out('\x1b[!p'); // DECSTR
  await tick();
  assert.equal(s.session.settingsProfile, 'Presenter');
  assert.deepEqual(s.session.settingsOverrides, { 'terminal.integrated.letterSpacing': 2 });
  const posts = s.view.posts.length;
  out('\x1bc'); // RIS
  await tick();
  assert.equal(s.session.settingsProfile, 'Start');
  assert.deepEqual(s.session.settingsOverrides, {});
  // The page got the reset config after the RIS itself.
  const after = s.view.posts.slice(posts);
  const outputAt = after.findIndex((p) => p.type === 'output');
  const configAt = after.findIndex((p) => p.type === 'config');
  assert.ok(outputAt >= 0 && configAt > outputAt, JSON.stringify(after.map((p) => p.type)));
  assert.equal(s.view.lastConfig()?.fontSize, 20);
  assert.equal(s.view.lastConfig()?.letterSpacing, 0);
  // Nothing to reset: no new config.
  const again = s.view.posts.length;
  out('\x1bc');
  await tick();
  assert.equal(s.view.posts.slice(again).filter((p) => p.type === 'config').length, 0);
  close(s);
});

test('RIS with no start profile clears the profile too', async () => {
  const sidecar = new FakeSidecar();
  const s = await start({ ...SETTINGS, 'codeGty.settingsProfile': '' }, sidecar);
  await s.session.switchProfile('Presenter');
  s.session.onOutput(new TextEncoder().encode('\x1bc'));
  await tick();
  assert.equal(s.session.settingsProfile, undefined);
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  close(s);
});

test('the checkpoint keeps overrides and profiles, and a claim restores them', async () => {
  const sidecar = new FakeSidecar();
  const a = await start(SETTINGS, sidecar);
  await a.session.switchProfile('Presenter');
  a.session.setOverride('letterSpacing', 3);
  a.session.setOverride('colors.red', '#aa0000');
  a.session.checkpointNow();
  const meta = sidecar.checkpoints.at(-1)!.meta;
  assert.deepEqual(meta.overrides, { 'terminal.integrated.letterSpacing': 3, 'codeGty.colors': { red: '#aa0000' } });
  assert.deepEqual(meta.profile, { spec: 'Presenter', values: SETTINGS['codeGty.settingsProfiles'].Presenter });
  assert.deepEqual(meta.startProfile, { spec: 'Start', values: { 'codeGty.fontSize': 20 } });
  assert.equal(meta.scrollback, 1000);
  close(a);

  // Another window claims it; settings have changed since (the profile is
  // kept as resolved, and the start profile is the one the tab began with).
  const changed = { ...SETTINGS, 'codeGty.settingsProfile': '', 'codeGty.settingsProfiles': {} };
  const sidecar2 = new FakeSidecar();
  sidecar2.claimed = { cols: 80, rows: 24, pid: 1, exact: false, exited: false, meta: meta as Claimed['meta'], data: new Uint8Array() };
  const b = await start(changed, sidecar2, { claim: 7 });
  assert.equal(sidecar2.spawned, 0);
  assert.equal(b.session.settingsProfile, 'Presenter');
  assert.deepEqual(b.session.settingsOverrides, { 'terminal.integrated.letterSpacing': 3, 'codeGty.colors': { red: '#aa0000' } });
  const cfg = b.view.lastConfig()!;
  assert.equal(cfg.fontSize, 22);
  assert.equal(cfg.letterSpacing, 3);
  assert.deepEqual(cfg.colors, { background: '#fdfdfd', red: '#aa0000' });
  b.session.onOutput(new TextEncoder().encode('\x1bc'));
  await tick();
  assert.equal(b.session.settingsProfile, 'Start');
  assert.equal(b.view.lastConfig()?.fontSize, 20);
  close(b);

  // A checkpoint from before this change (no settings fields): settings only.
  const sidecar3 = new FakeSidecar();
  sidecar3.claimed = { cols: 80, rows: 24, pid: 1, exact: false, exited: false, meta: { title: 'old', cwd: '/' }, data: new Uint8Array() };
  const c = await start(SETTINGS, sidecar3, { claim: 7 });
  assert.equal(c.session.settingsProfile, undefined);
  assert.deepEqual(c.session.settingsOverrides, {});
  assert.equal(c.session.config().fontSize, 14);
  close(c);

  // Restored values are checked again.
  const sidecar4 = new FakeSidecar();
  sidecar4.claimed = {
    cols: 80,
    rows: 24,
    pid: 1,
    exact: false,
    exited: false,
    meta: { overrides: { 'codeGty.env': { X: '1' }, 'codeGty.fontSize': 'huge', 'terminal.integrated.cursorWidth': 2 }, profile: { spec: 'P', values: { 'gty.browser': 'x' } } },
    data: new Uint8Array(),
  };
  const d = await start(SETTINGS, sidecar4, { claim: 7 });
  assert.deepEqual(d.session.settingsOverrides, { 'terminal.integrated.cursorWidth': 2 });
  assert.equal(d.session.settingsProfile, 'P');
  close(d);
});

test('the session token (GTY_CTL_TOKEN) is in the checkpoint, and a claim keeps it; a new shell gets a new one', async () => {
  const sidecar = new FakeSidecar();
  const a = await start(SETTINGS, sidecar);
  a.session.checkpointNow();
  const meta = sidecar.checkpoints.at(-1)!.meta;
  assert.match(String(meta.ctlToken), /^[0-9a-f]{32}$/);
  close(a);

  const sidecar2 = new FakeSidecar();
  sidecar2.claimed = { cols: 80, rows: 24, pid: 1, exact: false, exited: false, meta: meta as Claimed['meta'], data: new Uint8Array() };
  const b = await start(SETTINGS, sidecar2, { claim: 7 });
  b.session.checkpointNow();
  assert.equal(sidecar2.checkpoints.at(-1)!.meta.ctlToken, meta.ctlToken);
  close(b);

  // Not a token: dropped (so token-signed saves are refused in that tab).
  for (const bad of ['short', 'G'.repeat(32), 42, null]) {
    const sidecar3 = new FakeSidecar();
    sidecar3.claimed = { cols: 80, rows: 24, pid: 1, exact: false, exited: false, meta: { ctlToken: bad }, data: new Uint8Array() };
    const c = await start(SETTINGS, sidecar3, { claim: 7 });
    c.session.checkpointNow();
    assert.equal(sidecar3.checkpoints.at(-1)!.meta.ctlToken, undefined, String(bad));
    close(c);
  }

  const sidecar4 = new FakeSidecar();
  const d = await start(SETTINGS, sidecar4);
  d.session.checkpointNow();
  assert.notEqual(sidecar4.checkpoints.at(-1)!.meta.ctlToken, meta.ctlToken);
  close(d);
});
