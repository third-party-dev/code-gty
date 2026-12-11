// Settings profiles in a tab (PLAN-osc1337-osc50-control step 5, §6): the
// SetProfile sequence, file specs read on the terminal's machine, switching,
// re-resolving when settings change, a tab following codeGty.settingsProfile,
// the title, Reset Terminal Settings, and the choices of Switch Settings
// Profile. Runs core/session.ts with the real libghostty-vt engine and a
// fake platform, view and sidecar.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWebviewConfig } from '../../src/core/config';
import { isInlineSpec, MAX_PROFILE_BYTES, profileLabel, profilePicks, specForName } from '../../src/core/control';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import { SessionHost, TerminalSession } from '../../src/core/session';
import type { Claimed, SidecarClient } from '../../src/core/sidecarClient';
import { classifyIterm } from '../../src/engine/iterm';
import { readTextFile } from '../../src/readText';
import { encodeBase64 } from '../../src/shared/base64';
import type { HostToWebview, WebviewConfig } from '../../src/shared/messages';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const vtModule = new WebAssembly.Module(readFileSync(WASM));
const tick = () => new Promise((r) => setImmediate(r));
const ESC = '\x1b';
const ST = `${ESC}\\`;
const b64 = (s: string) => encodeBase64(new TextEncoder().encode(s));
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const setProfile = (spec: string) => `${ESC}]1337;SetProfile=${spec}${ST}`;

async function until(cond: () => boolean, what: string): Promise<void> {
  // Real time, not a number of turns: a file read goes through the thread pool, which a loaded machine slows (D-6a-17).
  const end = Date.now() + 5000;
  while (!cond() && Date.now() < end) await tick();
  assert.ok(cond(), `timed out waiting for ${what}`);
}

const dir = mkdtempSync(join(tmpdir(), 'gty-profile-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, text: string | Buffer): string => {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
};

// ---- naming and choosing (control.ts) -------------------------------------------------

test('profile names as specs, labels, and the quick pick', () => {
  assert.equal(specForName('Presenter'), 'Presenter');
  assert.equal(specForName('Dark Mode'), 'Dark Mode');
  assert.equal(specForName('TEAM:one'), 'NAME:TEAM:one');
  assert.equal(profileLabel('Presenter'), 'Presenter');
  assert.equal(profileLabel('NAME:TEAM:one'), 'TEAM:one');
  assert.equal(profileLabel('SETTINGS_PATH:/home/me/work.json'), 'work.json');
  assert.equal(profileLabel('SETTINGS_PATH:C:\\Users\\me\\work.json'), 'work.json');
  assert.equal(profileLabel('SETTINGS_PTR:/home/me/team.json:/gty/presenter'), 'team.json#/gty/presenter');
  assert.equal(profileLabel(`SETTINGS_INLINE:${b64('{}')}`), 'inline');
  assert.equal(profileLabel(''), '');
  assert.ok(isInlineSpec(`SETTINGS_INLINE:${b64('{}')}`));
  assert.ok(!isInlineSpec('Presenter') && !isInlineSpec('SETTINGS_PATH:/a.json') && !isInlineSpec(''));

  const profiles = { Presenter: {}, 'TEAM:one': {}, Bad: 3, Light: {} };
  assert.deepEqual(
    profilePicks(profiles, 'Light').map((p) => [p.label, p.description, p.action, p.spec]),
    [
      ['Presenter', undefined, 'switch', 'Presenter'],
      ['TEAM:one', undefined, 'switch', 'NAME:TEAM:one'],
      ['Light', 'active', 'switch', 'Light'],
      ['None', 'use the settings', 'switch', ''],
      ['From File…', undefined, 'file', ''],
    ],
  );
  assert.equal(profilePicks(profiles, undefined).find((p) => p.label === 'None')?.description, 'active');
  assert.deepEqual(profilePicks(undefined, undefined).map((p) => p.label), ['None', 'From File…']);
});

// ---- reading a profile file ------------------------------------------------------------

test('readTextFile: a regular file, the 1 MiB cap, and what is refused', async () => {
  const ok = file('ok.json', '// c\n{"a": 1,}\n');
  assert.equal(await readTextFile(ok), '// c\n{"a": 1,}\n');
  assert.equal((await readTextFile(file('max.json', ' '.repeat(MAX_PROFILE_BYTES)))).length, MAX_PROFILE_BYTES);
  await assert.rejects(readTextFile(file('big.json', ' '.repeat(MAX_PROFILE_BYTES + 1))), /1 MiB/);
  for (const rel of ['ok.json', './ok.json', '~/ok.json', '../ok.json']) await assert.rejects(readTextFile(rel), /not absolute/, rel);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  await assert.rejects(readTextFile(join(dir, 'sub')), /regular file/);
  await assert.rejects(readTextFile(join(dir, 'missing.json')));
  await assert.rejects(readTextFile(file('bin.json', Buffer.from([0xff, 0xfe]))), /encoded|valid/i);
  // A BOM is not part of the text.
  assert.equal(await readTextFile(file('bom.json', '\ufeff{}')), '{}');
});

// ---- the classifier --------------------------------------------------------------------

test('SetProfile is classified with and without the ";" after 1337, and only that key without it', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  for (const [body, terminator] of [
    ['1337;SetProfile=Presenter\x1b\\', 'st'],
    ['1337SetProfile=Presenter\x1b\\', 'st'],
    ['1337SetProfile=Presenter\x07', 'bel'],
  ] as const) {
    const c = classifyIterm(enc(body));
    assert.ok(typeof c === 'object', body);
    assert.deepEqual(c.command, { kind: 'control', key: 'SetProfile', value: 'Presenter' });
    assert.equal(c.terminator, terminator);
    assert.equal(c.length, enc(body).length);
  }
  assert.deepEqual((classifyIterm(enc('1337SetProfile=\x1b\\')) as { command: unknown }).command, { kind: 'control', key: 'SetProfile', value: '' });
  // Every prefix of it waits for more.
  for (const n of [4, 5, 10, 14, 15, 20]) assert.equal(classifyIterm(enc('1337SetProfile=Presenter\x1b\\').subarray(0, n)), 'incomplete', String(n));
  // Other keys and numbers are not ours without the ';'.
  for (const body of ['1337SetColors=fg=fff\x1b\\', '1337CursorShape=1\x1b\\', '13370\x1b\\', '1337X\x1b\\', '1338;SetProfile=x\x1b\\']) assert.equal(classifyIterm(enc(body)), 'other', body);
});

// ---- a session -------------------------------------------------------------------------

class FakeView implements TerminalView {
  active = true;
  visible = true;
  title = '';
  titles: string[] = [];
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
  inputs: Uint8Array[] = [];
  allocateId(): number {
    return 7;
  }
  spawnSession(): void {
    this.spawned++;
  }
  input(_id: number, d: Uint8Array | string): void {
    this.inputs.push(typeof d === 'string' ? new TextEncoder().encode(d) : d);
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

async function start(settings: Record<string, unknown>, opts: { readText?: Platform['readText'] } = {}) {
  const sidecar = new FakeSidecar();
  const logs: string[] = [];
  const events: (string | undefined)[] = [];
  const reads: string[] = [];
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
    readText:
      'readText' in opts
        ? opts.readText
        : (p) => {
            reads.push(p);
            return readTextFile(p);
          },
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
    onProfileChanged: (_s, spec) => void events.push(spec),
    reopen: () => undefined,
    shuttingDown: false,
  };
  const view = new FakeView();
  const session = new TerminalSession(host, view, 1, {}, false);
  view.send({ type: 'ready' });
  view.send({ type: 'resize', cols: 80, rows: 24, cellWidth: 9, cellHeight: 18 });
  await until(() => session.id !== 0 && sidecar.spawned > 0, 'the session to start');
  await tick();
  return {
    session,
    view,
    sidecar,
    logs,
    events,
    reads,
    feed: (text: string) => session.onOutput(bytes(text)),
    /** Waits for the profile the sequence selects. */
    profileIs: (spec: string | undefined) => until(() => session.settingsProfile === spec, `profile ${String(spec)}`),
    close: () => {
      session.kill();
      view.dispose();
    },
  };
}

const BASE = {
  'codeGty.fontSize': 14,
  'codeGty.settingsProfiles': {
    Presenter: { 'codeGty.fontSize': 22, 'terminal.integrated.lineHeight': 1.2 },
    Start: { 'codeGty.fontSize': 20 },
    'TEAM:one': { 'codeGty.fontSize': 18 },
  } as Record<string, unknown>,
};

test('SetProfile=<name>, NAME:, and the form without the ";" switch the tab and reply with nothing', async () => {
  const s = await start({ ...BASE });
  s.feed(setProfile('Presenter'));
  await s.profileIs('Presenter');
  assert.equal(s.view.lastConfig()?.fontSize, 22);
  assert.equal(s.view.lastConfig()?.lineHeight, 1.2);
  s.feed(setProfile('NAME:TEAM:one'));
  await s.profileIs('NAME:TEAM:one');
  assert.equal(s.view.lastConfig()?.fontSize, 18);
  assert.equal(s.view.lastConfig()?.lineHeight, 1);
  // iTerm2's documented form, with no ';' after 1337 (and BEL), is consumed too.
  s.feed(`${ESC}]1337SetProfile=Start\x07`);
  await s.profileIs('Start');
  assert.equal(s.view.lastConfig()?.fontSize, 20);
  // The sequence never reaches the screen or other extensions' sequence events.
  assert.equal(s.session.screenText().trim(), '');
  assert.equal(s.sidecar.inputs.length, 0);
  // Empty: back to the settings.
  s.feed(setProfile(''));
  await s.profileIs(undefined);
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  s.close();
});

test('SetProfile=SETTINGS_PATH: reads a JSONC file; only the keys a tab may change apply', async () => {
  const p = file('work.json', `// my terminal
{
  "codeGty.fontSize": 17, // size
  "terminal.integrated.letterSpacing": 1,
  "codeGty.osc52": "readWrite",
  "terminal.integrated.profiles.linux": { "x": { "path": "/bin/evil" } },
  "gty.viewer": "browser",
}`);
  const s = await start({ ...BASE });
  s.feed(setProfile(`SETTINGS_PATH:${p}`));
  await s.profileIs(`SETTINGS_PATH:${p}`);
  assert.deepEqual(s.reads, [p]);
  const cfg = s.view.lastConfig()!;
  assert.equal(cfg.fontSize, 17);
  assert.equal(cfg.letterSpacing, 1);
  // The rest is not applied, and nothing was sent back to the program.
  const bare = await start({ ...BASE });
  assert.deepEqual({ ...s.session.config(), fontSize: 0, letterSpacing: 0 }, { ...bare.session.config(), fontSize: 0, letterSpacing: 0 });
  bare.close();
  assert.equal(s.sidecar.inputs.length, 0);
  assert.ok(!s.logs.some((l) => l.includes('evil') || l.includes('readWrite')));
  s.close();
});

test('SetProfile=SETTINGS_PTR: picks an object inside a JSONC file; %3A and the last ":" for the split', async () => {
  const p = file('team.json', `{
  /* team settings */
  "gty": { "presenter": { "codeGty.fontSize": 24, "codeGty.colors": { "background": "#112233" } }, "a:b": { "codeGty.fontSize": 9 }, },
  "other": 1,
}`);
  const s = await start({ ...BASE });
  s.feed(setProfile(`SETTINGS_PTR:${p}:/gty/presenter`));
  await s.profileIs(`SETTINGS_PTR:${p}:/gty/presenter`);
  assert.equal(s.view.lastConfig()?.fontSize, 24);
  assert.equal(s.view.lastConfig()?.colors?.background, '#112233');
  s.feed(setProfile(`SETTINGS_PTR:${p}:/gty/a%3Ab`));
  await s.profileIs(`SETTINGS_PTR:${p}:/gty/a%3Ab`);
  assert.equal(s.view.lastConfig()?.fontSize, 9);
  // A pointer to a number, a missing key: nothing changes.
  const before = s.session.settingsProfile;
  for (const [i, ptr] of ['/other', '/gty/none'].entries()) {
    s.feed(setProfile(`SETTINGS_PTR:${p}:${ptr}`));
    await until(() => s.logs.filter((l) => l.includes('ignored')).length > i, `${ptr} to be refused`);
  }
  assert.equal(s.session.settingsProfile, before);
  s.close();
});

test('SetProfile=SETTINGS_INLINE: takes the object itself', async () => {
  const spec = `SETTINGS_INLINE:${b64('{ "codeGty.fontSize": 19, // c\n }')}`;
  const s = await start({ ...BASE });
  s.feed(setProfile(spec));
  await s.profileIs(spec);
  assert.equal(s.view.lastConfig()?.fontSize, 19);
  assert.deepEqual(s.reads, []);
  s.close();
});

test('SetProfile that cannot work changes nothing and gets no reply', async () => {
  const big = file('huge.json', ' '.repeat(MAX_PROFILE_BYTES + 1));
  const bad = file('bad.json', '{ nope');
  const arr = file('arr.json', '[1]');
  mkdirSync(join(dir, 'adir'), { recursive: true });
  const s = await start({ ...BASE });
  s.feed(setProfile('Start'));
  await s.profileIs('Start');
  const posts = s.view.posts.length;
  const specs = [
    'Nope', // unknown name
    'NAME:Nope',
    'SETTINGS_PATH:work.json', // relative
    'SETTINGS_PATH:~/work.json',
    `SETTINGS_PATH:${join(dir, 'missing.json')}`,
    `SETTINGS_PATH:${join(dir, 'adir')}`,
    `SETTINGS_PATH:${big}`,
    `SETTINGS_PATH:${bad}`,
    `SETTINGS_PATH:${arr}`,
    'SETTINGS_PTR:/x/y.json', // no pointer
    `SETTINGS_PTR:${arr}:/0`, // not an object
    'SETTINGS_JQ:.a', // unsupported prefix
    'FOO_BAR:x',
    'SETTINGS_INLINE:!!!',
    `SETTINGS_INLINE:${b64('[1]')}`,
  ];
  const ignored = () => s.logs.filter((l) => l.includes('SetProfile') && l.includes('ignored')).length;
  for (const [i, spec] of specs.entries()) {
    s.feed(setProfile(spec));
    await until(() => ignored() > i, `${spec} to be refused`);
    assert.equal(s.session.settingsProfile, 'Start', spec);
  }
  assert.equal(s.view.posts.slice(posts).filter((p) => p.type === 'config').length, 0);
  assert.equal(s.sidecar.inputs.length, 0);
  // The prefix is named in the log.
  assert.ok(s.logs.some((l) => l.includes('SETTINGS_JQ')), s.logs.join('\n'));
  // No reader (a host that cannot read files): the same.
  const none = await start({ ...BASE }, { readText: undefined });
  none.feed(setProfile(`SETTINGS_PATH:${join(dir, 'ok.json')}`));
  await until(() => none.logs.some((l) => l.includes('cannot be read here')), 'the refusal');
  assert.equal(none.session.settingsProfile, undefined);
  none.close();
  s.close();
});

test('a profile file is never sent back: not in the log, not in a reply', async () => {
  const secret = file('secret.json', '{ "password": "hunter2", "codeGty.fontSize": 21 }');
  const notJson = file('secret.txt', 'hunter2 is my password');
  const s = await start({ ...BASE });
  s.feed(setProfile(`SETTINGS_PATH:${secret}`));
  await s.profileIs(`SETTINGS_PATH:${secret}`);
  s.feed(setProfile(`SETTINGS_PATH:${notJson}`));
  await until(() => s.logs.some((l) => l.includes('ignored')), 'the refusal');
  assert.equal(s.sidecar.inputs.length, 0);
  assert.ok(!s.logs.some((l) => l.includes('hunter2')), s.logs.join('\n'));
  s.close();
});

test('SetProfile sequences apply in the order they were sent, even when an earlier file is slow to read', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = await start({ ...BASE }, { readText: async () => (await gate, '{ "codeGty.fontSize": 30 }') });
  s.feed(setProfile('SETTINGS_PATH:/slow.json'));
  await tick();
  s.feed(setProfile('Presenter'));
  s.feed(setProfile('NoSuchName'));
  await tick();
  await tick();
  assert.equal(s.session.settingsProfile, undefined);
  release();
  await s.profileIs('Presenter');
  assert.deepEqual(s.events, ['SETTINGS_PATH:/slow.json', 'Presenter']);
  assert.equal(s.view.lastConfig()?.fontSize, 22);
  s.close();
});

test('switching by sequence removes the overrides the profile sets and keeps the others', async () => {
  const s = await start({ ...BASE });
  s.session.setOverride('size', 30);
  s.session.setOverride('lineHeight', 1.5);
  s.session.setOverride('letterSpacing', 2);
  s.feed(setProfile('Presenter'));
  await s.profileIs('Presenter');
  assert.deepEqual(s.session.settingsOverrides, { 'terminal.integrated.letterSpacing': 2 });
  assert.equal(s.view.lastConfig()?.fontSize, 22);
  assert.equal(s.view.lastConfig()?.letterSpacing, 2);
  s.close();
});

// ---- when settings change --------------------------------------------------------------

test('a name and a SETTINGS_PATH profile are resolved again when settings change; INLINE is not', async () => {
  const p = file('live.json', '{ "codeGty.fontSize": 25 }');
  const settings = { ...BASE, 'codeGty.settingsProfiles': { ...BASE['codeGty.settingsProfiles'] } };
  const s = await start(settings);

  // A name.
  await s.session.switchProfile('Presenter');
  settings['codeGty.settingsProfiles'].Presenter = { 'codeGty.fontSize': 40 };
  await s.session.settingsReloaded();
  assert.equal(s.view.lastConfig()?.fontSize, 40);
  assert.equal(s.session.settingsProfile, 'Presenter');
  // A name removed from the settings: the tab keeps what it had.
  delete settings['codeGty.settingsProfiles'].Presenter;
  await s.session.settingsReloaded();
  assert.equal(s.session.settingsProfile, 'Presenter');
  assert.equal(s.view.lastConfig()?.fontSize, 40);

  // A file.
  s.reads.length = 0;
  await s.session.switchProfile(`SETTINGS_PATH:${p}`);
  assert.equal(s.view.lastConfig()?.fontSize, 25);
  writeFileSync(p, '{ "codeGty.fontSize": 26 }');
  await s.session.settingsReloaded();
  assert.equal(s.view.lastConfig()?.fontSize, 26);
  assert.ok(s.reads.length >= 2);
  // A file that has gone: kept.
  writeFileSync(p, '{ broken');
  await s.session.settingsReloaded();
  assert.equal(s.view.lastConfig()?.fontSize, 26);

  // A snapshot is never read again, and nothing is read for it.
  const inline = `SETTINGS_INLINE:${b64('{ "codeGty.fontSize": 31 }')}`;
  await s.session.switchProfile(inline);
  s.reads.length = 0;
  settings['codeGty.fontSize'] = 15;
  await s.session.settingsReloaded();
  assert.deepEqual(s.reads, []);
  assert.equal(s.view.lastConfig()?.fontSize, 31);
  // Settings that are not in the profile still arrive.
  await s.session.switchProfile('');
  await s.session.settingsReloaded();
  assert.equal(s.view.lastConfig()?.fontSize, 15);
  s.close();
});

test('re-resolving edited contents keeps the overrides; a changed spec removes the ones it sets', async () => {
  const settings = { ...BASE, 'codeGty.settingsProfiles': { ...BASE['codeGty.settingsProfiles'] } };
  const s = await start(settings);
  await s.session.switchProfile('Presenter');
  s.session.setOverride('size', 31);
  settings['codeGty.settingsProfiles'].Presenter = { 'codeGty.fontSize': 40 };
  await s.session.settingsReloaded();
  assert.equal(s.view.lastConfig()?.fontSize, 31);
  s.close();

  const f = await start({ ...BASE, 'codeGty.settingsProfile': '' });
  f.session.setOverride('size', 31);
  f.session.setOverride('letterSpacing', 1);
  await f.session.settingsReloaded();
  assert.equal(f.view.lastConfig()?.fontSize, 31);
  f.close();
});

test('a tab with no profile of its own follows codeGty.settingsProfile; one that switched keeps its own', async () => {
  const settings: Record<string, unknown> = { ...BASE, 'codeGty.settingsProfile': 'Start' };
  const follower = await start(settings);
  const switched = await start(settings);
  const bare = await start({ ...BASE });
  assert.equal(follower.session.settingsProfile, 'Start');
  await switched.session.switchProfile('Presenter');
  follower.session.setOverride('letterSpacing', 2);
  follower.session.setOverride('size', 31);

  settings['codeGty.settingsProfile'] = 'NAME:TEAM:one';
  await follower.session.settingsReloaded();
  await switched.session.settingsReloaded();
  assert.equal(follower.session.settingsProfile, 'NAME:TEAM:one');
  assert.equal(follower.view.lastConfig()?.fontSize, 18);
  // The followed profile sets size: that override goes, the other stays.
  assert.deepEqual(follower.session.settingsOverrides, { 'terminal.integrated.letterSpacing': 2 });
  assert.equal(switched.session.settingsProfile, 'Presenter');
  assert.equal(switched.view.lastConfig()?.fontSize, 22);
  assert.deepEqual(follower.events, ['Start', 'NAME:TEAM:one']);
  assert.deepEqual(switched.events, ['Start', 'Presenter']);

  // Cleared in the settings: the follower goes back to settings.
  settings['codeGty.settingsProfile'] = '';
  await follower.session.settingsReloaded();
  assert.equal(follower.session.settingsProfile, undefined);
  assert.equal(follower.view.lastConfig()?.fontSize, 14);
  assert.deepEqual(follower.events.at(-1), undefined);

  // A tab that started with none follows a profile set later.
  bare.session.setOverride('letterSpacing', 1);
  const live = { ...BASE, 'codeGty.settingsProfile': '' } as Record<string, unknown>;
  const t = await start(live);
  live['codeGty.settingsProfile'] = 'Presenter';
  await t.session.settingsReloaded();
  assert.equal(t.session.settingsProfile, 'Presenter');
  assert.equal(t.view.lastConfig()?.fontSize, 22);
  // After RIS it is back to the profile it follows.
  await t.session.switchProfile('Start');
  t.feed('\x1bc');
  await t.profileIs('Presenter');
  for (const x of [follower, switched, bare, t]) x.close();
});

test('an unresolvable codeGty.settingsProfile leaves a following tab as it was', async () => {
  const settings: Record<string, unknown> = { ...BASE, 'codeGty.settingsProfile': 'Start' };
  const s = await start(settings);
  settings['codeGty.settingsProfile'] = 'Nope';
  await s.session.settingsReloaded();
  assert.equal(s.session.settingsProfile, 'Start');
  assert.ok(s.logs.some((l) => l.includes('Nope')));
  s.close();
});

// ---- the title, Reset Terminal Settings ------------------------------------------------

test('the title shows the profile while one is active, and the host hears of each change', async () => {
  const s = await start({ ...BASE });
  assert.equal(s.view.title, 'Ghostty 1');
  await s.session.switchProfile('Presenter');
  assert.equal(s.view.title, 'Ghostty 1 \u2014 Presenter');
  // The session's own title (what a checkpoint and the API keep) has no suffix.
  assert.equal(s.session.title, 'Ghostty 1');
  s.session.rename('vim');
  assert.equal(s.view.title, 'vim \u2014 Presenter');
  await s.session.switchProfile(`SETTINGS_PATH:${file('t.json', '{}')}`);
  assert.equal(s.view.title, 'vim \u2014 t.json');
  await s.session.switchProfile('');
  assert.equal(s.view.title, 'vim');
  assert.deepEqual(s.events, ['Presenter', `SETTINGS_PATH:${join(dir, 't.json')}`, undefined]);
  // Switching to the same spec again is not a change.
  await s.session.switchProfile('');
  assert.equal(s.events.length, 3);
  s.close();
});

test('a tab that starts with a profile shows it from the start', async () => {
  const s = await start({ ...BASE, 'codeGty.settingsProfile': 'Start' });
  assert.equal(s.view.title, 'Ghostty 1 \u2014 Start');
  assert.deepEqual(s.events, ['Start']);
  s.close();
});

test('Reset Terminal Settings clears the overrides and goes back to the start profile, as RIS does', async () => {
  const s = await start({ ...BASE, 'codeGty.settingsProfile': 'Start' });
  s.session.setOverride('letterSpacing', 2);
  await s.session.switchProfile('Presenter');
  assert.equal(s.view.title, 'Ghostty 1 \u2014 Presenter');
  s.session.resetTerminalSettings();
  assert.equal(s.session.settingsProfile, 'Start');
  assert.deepEqual(s.session.settingsOverrides, {});
  assert.equal(s.view.lastConfig()?.fontSize, 20);
  assert.equal(s.view.lastConfig()?.letterSpacing, 0);
  assert.equal(s.view.title, 'Ghostty 1 \u2014 Start');
  assert.deepEqual(s.events, ['Start', 'Presenter', 'Start']);
  // The screen is untouched, and with nothing to reset nothing is sent.
  const posts = s.view.posts.length;
  s.session.resetTerminalSettings();
  assert.equal(s.view.posts.length, posts);
  // A switch still being read when the command runs does not undo it.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slow = await start({ ...BASE }, { readText: async () => (await gate, '{ "codeGty.fontSize": 30 }') });
  const pending = slow.session.switchProfile('SETTINGS_PATH:/slow.json');
  slow.session.resetTerminalSettings();
  release();
  await pending;
  assert.equal(slow.session.settingsProfile, undefined);
  slow.close();
  s.close();
});

test('Reset Terminal Settings with no start profile clears the profile too', async () => {
  const s = await start({ ...BASE });
  await s.session.switchProfile('Presenter');
  s.session.resetTerminalSettings();
  assert.equal(s.session.settingsProfile, undefined);
  assert.equal(s.view.lastConfig()?.fontSize, 14);
  s.close();
});

test('profileChoices lists the names, None and From File, marking the active one', async () => {
  const s = await start({ ...BASE });
  assert.deepEqual(s.session.profileChoices().map((p) => p.label), ['Presenter', 'Start', 'TEAM:one', 'None', 'From File…']);
  await s.session.switchProfile('Start');
  assert.equal(s.session.profileChoices().find((p) => p.description === 'active')?.label, 'Start');
  s.close();
});
