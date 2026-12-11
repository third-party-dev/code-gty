// Session information, clipboard, notifications and attention of OSC 1337
// (PLAN-osc1337-osc50-control step 4, §5.3 and §5.4): the parsers, and the
// session code with the real libghostty-vt engine and a fake platform, view
// and sidecar.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWebviewConfig } from '../../src/core/config';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import { CreateOptions, SessionHost, TerminalSession } from '../../src/core/session';
import type { Claimed, SidecarClient } from '../../src/core/sidecarClient';
import type { HostEngine } from '../../src/engine/hostEngine';
import { printedText } from '../../src/engine/hostEngine';
import { classifyIterm, isLocalHost, MAX_USER_VAR_BYTES, MAX_USER_VARS, parseAttention, parseNotification, parseRemoteHost, parseUserVar } from '../../src/engine/iterm';
import { encodeBase64 } from '../../src/shared/base64';
import type { HostToWebview } from '../../src/shared/messages';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const vtModule = new WebAssembly.Module(readFileSync(WASM));
const tick = () => new Promise((r) => setImmediate(r));
const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const b64 = (s: string) => encodeBase64(new TextEncoder().encode(s));
const latin1 = (d: Uint8Array) => Buffer.from(d).toString('latin1');
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const osc = (body: string) => `${ESC}]1337;${body}${ST}`;

// ---- parsers -----------------------------------------------------------------------------

test('RemoteHost: user@host, a bare host, clearing, and what is refused', () => {
  assert.deepEqual(parseRemoteHost('alice@build-1.example.com'), { user: 'alice', host: 'build-1.example.com' });
  assert.deepEqual(parseRemoteHost('build-1'), { user: '', host: 'build-1' });
  assert.deepEqual(parseRemoteHost('a@b@host'), { user: 'a@b', host: 'host' });
  assert.deepEqual(parseRemoteHost('u@[::1]'), { user: 'u', host: '[::1]' });
  assert.equal(parseRemoteHost(''), 'clear');
  assert.equal(parseRemoteHost(undefined), 'clear');
  for (const v of ['u@', 'u@ho st', 'u@host/x', 'u\u0007@host', 'u@ho\u001bst', `u@${'h'.repeat(256)}`, `${'u'.repeat(129)}@h`, 'u v@h']) assert.equal(parseRemoteHost(v), undefined, JSON.stringify(v));
});

test('isLocalHost: this machine by short or full name, loopback; nothing without a local name', () => {
  assert.ok(isLocalHost('Dev-Box', 'dev-box'));
  assert.ok(isLocalHost('dev-box.example.com', 'dev-box'));
  assert.ok(isLocalHost('dev-box', 'DEV-BOX.corp'));
  assert.ok(isLocalHost('localhost', undefined));
  assert.ok(isLocalHost('127.0.0.1', undefined));
  assert.ok(isLocalHost('::1', 'x'));
  assert.ok(!isLocalHost('other', 'dev-box'));
  assert.ok(!isLocalHost('dev-box', undefined));
  assert.ok(!isLocalHost('dev-box', ''));
  assert.ok(!isLocalHost('10.0.0.1', 'dev-box'));
});

test('SetUserVar: name=base64, UTF-8, the 4 KiB cap, invalid forms', () => {
  assert.deepEqual(parseUserVar(`a=${b64('héllo')}`), { kind: 'set', name: 'a', value: 'héllo' });
  assert.deepEqual(parseUserVar('empty='), { kind: 'set', name: 'empty', value: '' });
  assert.deepEqual(parseUserVar(`a.b-c=${b64('x=y')}`), { kind: 'set', name: 'a.b-c', value: 'x=y' });
  assert.deepEqual(parseUserVar(`a=${b64('x'.repeat(MAX_USER_VAR_BYTES))}`), { kind: 'set', name: 'a', value: 'x'.repeat(MAX_USER_VAR_BYTES) });
  assert.equal(parseUserVar(`a=${b64('x'.repeat(MAX_USER_VAR_BYTES + 1))}`).kind, 'tooLarge');
  assert.equal(parseUserVar(`a=${'A'.repeat(100000)}`).kind, 'tooLarge');
  for (const v of [undefined, '', 'novalue', '=abc', `${'n'.repeat(129)}=YQ==`, 'a\u0001b=YQ==']) assert.equal(parseUserVar(v).kind, 'invalid', String(v));
});

test('Notification: base64 values in any key order, plain text as a fallback, nothing to show', () => {
  assert.deepEqual(parseNotification(`title=${b64('T')};subtitle=${b64('S')};message=${b64('héllo wörld')}`), { title: 'T', subtitle: 'S', message: 'héllo wörld' });
  assert.deepEqual(parseNotification(`message=${b64('a;b=c')};title=${b64('Title')}`), { title: 'Title', subtitle: '', message: 'a;b=c' });
  assert.deepEqual(parseNotification(`message=${b64('M')};image=/tmp/x.png`), { title: '', subtitle: '', message: 'M' });
  assert.deepEqual(parseNotification(b64('bare message')), { title: '', subtitle: '', message: 'bare message' });
  // Not base64 of text: as written.
  assert.deepEqual(parseNotification('title=Build;message=done in 4s'), { title: 'Build', subtitle: '', message: 'done in 4s' });
  assert.deepEqual(parseNotification('just text'), { title: '', subtitle: '', message: 'just text' });
  assert.deepEqual(parseNotification(`message=${b64('\u0001\u0002\u0003\u0004')}`), { title: '', subtitle: '', message: b64('\u0001\u0002\u0003\u0004') });
  assert.equal(parseNotification(''), undefined);
  assert.equal(parseNotification(undefined), undefined);
  assert.equal(parseNotification('image=x'), undefined);
});

test('RequestAttention values', () => {
  assert.equal(parseAttention('yes'), 'yes');
  assert.equal(parseAttention('once'), 'once');
  assert.equal(parseAttention('fireworks'), 'fireworks');
  assert.equal(parseAttention('no'), 'no');
  assert.equal(parseAttention('YES'), 'yes');
  assert.equal(parseAttention('true'), 'yes');
  assert.equal(parseAttention('false'), 'no');
  assert.equal(parseAttention('maybe'), undefined);
  assert.equal(parseAttention(undefined), undefined);
});

test('the classifier hands the new commands to the session as control, split across chunks too', () => {
  const body = (s: string) => new TextEncoder().encode(`1337;${s}${ST}`);
  for (const [text, key] of [['SetMark', 'SetMark'], ['RemoteHost=u@h', 'RemoteHost'], ['SetUserVar=a=YQ==', 'SetUserVar'], ['CopyToClipboard=', 'CopyToClipboard'], ['EndCopy', 'EndCopy'], ['Notification=message=m', 'Notification'], ['RequestAttention=yes', 'RequestAttention']] as const) {
    const c = classifyIterm(body(text));
    assert.ok(typeof c === 'object', text);
    assert.deepEqual(c.command, { kind: 'control', key, value: text.includes('=') ? text.slice(key.length + 1) : undefined });
    assert.equal(classifyIterm(body(text).subarray(0, body(text).length - 3)), 'incomplete', text);
  }
});

test('printedText drops escape sequences and control characters, keeps tabs and line ends', () => {
  assert.equal(printedText(`a\r\nb\t${ESC}[1;31mred${ESC}[0m\r\n${ESC}]0;title${BEL}c\x00\x07${ESC}(Bd`), 'a\nb\tred\ncd');
  assert.equal(printedText(`x${ESC}]8;;http://u${ST}link${ESC}]8;;${ST}`), 'xlink');
});

// ---- a session ---------------------------------------------------------------------------

class FakeView implements TerminalView {
  active = true;
  visible = true;
  title = '';
  posts: HostToWebview[] = [];
  private onMsg: ((raw: unknown) => void) | undefined;
  private onDisp: (() => void) | undefined;
  private onState: ((s: { active: boolean; visible: boolean }) => void) | undefined;
  post(msg: HostToWebview): void {
    this.posts.push(msg);
  }
  reveal(): void {
    this.revealed++;
  }
  revealed = 0;
  dispose(): void {
    this.onDisp?.();
  }
  onMessage(fn: (raw: unknown) => void): Disposable {
    this.onMsg = fn;
    return { dispose: () => undefined };
  }
  onViewState(fn: (s: { active: boolean; visible: boolean }) => void): Disposable {
    this.onState = fn;
    return { dispose: () => undefined };
  }
  onDispose(fn: () => void): Disposable {
    this.onDisp = fn;
    return { dispose: () => undefined };
  }
  send(msg: unknown): void {
    this.onMsg?.(msg);
  }
  setState(active: boolean): void {
    this.active = active;
    this.onState?.({ active, visible: true });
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

interface Env {
  hostname: string | undefined;
  windowFocused: boolean;
  clipboard: string[];
  links: { kind: string; text: string }[];
  messages: string[];
  attention: string[];
  userVars: { name: string; value: string }[];
  logs: string[];
}

function makeSession(settings: Record<string, unknown>, sidecar: FakeSidecar, env: Env, options: CreateOptions = {}) {
  const read = (section: string, key: string) => settings[`${section}.${key}`];
  const log = { info: (m: string) => void env.logs.push(m), warn: (m: string) => void env.logs.push(m), error: (m: string) => void env.logs.push(m) };
  const platform: Platform = {
    os: 'linux',
    setting: <T>(key: string, fallback: T) => (read('codeGty', key) ?? fallback) as T,
    terminalSetting: <T>(key: string, fallback: T) => (read('terminal.integrated', key) ?? fallback) as T,
    webviewConfig: (layers) => buildWebviewConfig(read, 'linux', layers),
    workspaceName: 'ws',
    log,
    clipboard: { readText: async () => '', writeText: async (t) => void env.clipboard.push(t) },
    windowFocused: () => env.windowFocused,
    colorScheme: () => 'dark',
    showMessage: <T extends MessageItem>(_l: 'info' | 'warning', text: string) => {
      env.messages.push(text);
      return Promise.resolve<T | undefined>(undefined);
    },
    progress: () => ({ report: () => undefined, done: () => undefined }),
    openLink: async (kind, text) => void env.links.push({ kind, text }),
    setTabColor: () => undefined,
    hostname: () => env.hostname,
    requestAttention: (kind) => void env.attention.push(kind),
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
    onUserVar: (_s, name, value) => void env.userVars.push({ name, value }),
    reopen: () => undefined,
    shuttingDown: false,
  };
  const view = new FakeView();
  return { session: new TerminalSession(host, view, 1, options, !!options.claim), view };
}

async function start(settings: Record<string, unknown> = {}, opts: { hostname?: string | undefined; windowFocused?: boolean; sidecar?: FakeSidecar; options?: CreateOptions } = {}) {
  const sidecar = opts.sidecar ?? new FakeSidecar();
  const env: Env = { hostname: 'dev-box.corp', windowFocused: true, clipboard: [], links: [], messages: [], attention: [], userVars: [], logs: [], ...('hostname' in opts ? { hostname: opts.hostname } : {}), ...(opts.windowFocused === undefined ? {} : { windowFocused: opts.windowFocused }) };
  const s = makeSession(settings, sidecar, env, opts.options);
  s.view.send({ type: 'ready' });
  s.view.send({ type: 'resize', cols: 80, rows: 24, cellWidth: 9, cellHeight: 18 });
  for (let i = 0; i < 200 && !(s.session.id !== 0 && (sidecar.spawned > 0 || sidecar.claimed)); i++) await tick();
  await tick();
  const engine = () => (s.session as unknown as { engine: HostEngine }).engine;
  let seen = s.view.posts.length;
  return {
    ...s,
    sidecar,
    env,
    engine,
    feed: (text: string) => s.session.onOutput(bytes(text)),
    forwarded: () => {
      const outs = s.view.posts.slice(seen).filter((p): p is Extract<HostToWebview, { type: 'output' }> => p.type === 'output');
      seen = s.view.posts.length;
      return { text: outs.map((o) => latin1(o.data)).join(''), injectedOnly: outs.filter((o) => o.ack === false).map((o) => latin1(o.data)).join('').replaceAll('\x18', '') };
    },
    replies: () => sidecar.inputs.splice(0),
    /** ReportVariable for `name`: the decoded value. */
    variable: (name: string) => {
      sidecar.inputs.length = 0;
      s.session.onOutput(bytes(osc(`ReportVariable=${b64(name)}`)));
      const r = sidecar.inputs.splice(0).join('');
      const m = /^\x1b\]1337;ReportVariable=([A-Za-z0-9+/=]*)\x1b\\$/.exec(r);
      assert.ok(m, `no ReportVariable reply for ${name}: ${JSON.stringify(r)}`);
      return Buffer.from(m[1], 'base64').toString('utf8');
    },
    close: () => {
      s.session.kill();
      s.view.dispose();
    },
  };
}

// ---- CurrentDir ---------------------------------------------------------------------------

test('CurrentDir sets the tab cwd like OSC 7, is persisted, and is what ReportVariable path says', async () => {
  const s = await start();
  s.feed(osc('CurrentDir=/home/me/project'));
  assert.equal(s.session.cwd, '/home/me/project');
  assert.equal(s.variable('path'), '/home/me/project');
  assert.equal(s.variable('session.path'), '/home/me/project');
  const persisted = s.view.posts.filter((p) => p.type === 'persist').at(-1);
  assert.equal((persisted as { state: { cwd?: string } }).state.cwd, '/home/me/project');
  // The same as OSC 7.
  s.feed(`${ESC}]7;file://dev-box/tmp/x${ST}`);
  assert.equal(s.session.cwd, '/tmp/x');
  // Not a path: ignored.
  s.feed(osc('CurrentDir=relative/dir'));
  assert.equal(s.session.cwd, '/tmp/x');
  s.close();
});

// ---- RemoteHost ---------------------------------------------------------------------------

test('RemoteHost is stored, read back as hostname and username, and cleared by an empty one', async () => {
  const s = await start();
  assert.equal(s.variable('hostname'), '');
  assert.equal(s.variable('username'), '');
  s.feed(osc('RemoteHost=alice@build-7.example.com'));
  assert.equal(s.variable('hostname'), 'build-7.example.com');
  assert.equal(s.variable('username'), 'alice');
  assert.equal(s.variable('session.hostname'), 'build-7.example.com');
  assert.deepEqual(s.session.remote, { user: 'alice', host: 'build-7.example.com' });
  s.feed(osc('RemoteHost=bad host/x'));
  assert.equal(s.variable('hostname'), 'build-7.example.com');
  s.feed(osc('RemoteHost='));
  assert.equal(s.variable('hostname'), '');
  assert.equal(s.session.remote, undefined);
  s.close();
});

test('file links are not opened locally while the shell is on another machine; web links are', async () => {
  const s = await start();
  const click = (kind: 'url' | 'file', text: string) => {
    s.view.send({ type: 'openLink', kind, text });
    return tick();
  };
  await click('file', '/etc/hosts');
  assert.deepEqual(s.env.links, [{ kind: 'file', text: '/etc/hosts' }]);
  s.feed(osc('RemoteHost=alice@build-7.example.com'));
  await click('file', '/etc/passwd');
  await click('url', 'https://example.com/');
  assert.deepEqual(s.env.links.slice(1), [{ kind: 'url', text: 'https://example.com/' }]);
  assert.ok(s.env.logs.some((l) => l.includes('build-7.example.com') && l.includes('/etc/passwd')));
  // Back on this machine, by short name, full name or localhost.
  for (const h of ['bob@dev-box', 'bob@DEV-BOX.corp', 'localhost']) {
    s.feed(osc('RemoteHost=build-7'));
    s.feed(osc(`RemoteHost=${h}`));
    s.env.links.length = 0;
    await click('file', '/home/x');
    assert.deepEqual(s.env.links, [{ kind: 'file', text: '/home/x' }], h);
  }
  // Cleared.
  s.feed(osc('RemoteHost=other-host'));
  s.feed(osc('RemoteHost='));
  s.env.links.length = 0;
  await click('file', '/home/y');
  assert.equal(s.env.links.length, 1);
  s.close();
});

test('a platform that cannot name its host opens no file link for a RemoteHost', async () => {
  const s = await start({}, { hostname: undefined });
  s.feed(osc('RemoteHost=bob@dev-box'));
  s.view.send({ type: 'openLink', kind: 'file', text: '/home/x' });
  await tick();
  assert.deepEqual(s.env.links, []);
  s.feed(osc('RemoteHost=bob@localhost'));
  s.view.send({ type: 'openLink', kind: 'file', text: '/home/x' });
  await tick();
  assert.equal(s.env.links.length, 1);
  s.close();
});

// ---- SetUserVar ---------------------------------------------------------------------------

test('SetUserVar is stored, read back with user.<name>, and reported as an event', async () => {
  const s = await start();
  assert.equal(s.variable('user.foo'), '');
  s.feed(osc(`SetUserVar=foo=${b64('bar baz')}`));
  assert.equal(s.variable('user.foo'), 'bar baz');
  assert.equal(s.variable('session.user.foo'), 'bar baz');
  assert.deepEqual(s.env.userVars, [{ name: 'foo', value: 'bar baz' }]);
  assert.deepEqual(s.session.userVariables, { foo: 'bar baz' });
  // Same value again: no event. A new value: one.
  s.feed(osc(`SetUserVar=foo=${b64('bar baz')}`));
  s.feed(osc(`SetUserVar=foo=${b64('änderung')}`));
  assert.deepEqual(s.env.userVars.map((e) => e.value), ['bar baz', 'änderung']);
  assert.equal(s.variable('user.foo'), 'änderung');
  // BEL as well as ST; invalid ones change nothing.
  s.feed(`${ESC}]1337;SetUserVar=bel=${b64('1')}${BEL}`);
  assert.equal(s.variable('user.bel'), '1');
  s.feed(osc('SetUserVar=novalue'));
  s.feed(osc('SetUserVar==abc'));
  assert.deepEqual(Object.keys(s.session.userVariables), ['foo', 'bel']);
  // Names that look like object internals are plain names.
  s.feed(osc(`SetUserVar=__proto__=${b64('p')}`));
  assert.equal(s.variable('user.__proto__'), 'p');
  assert.equal(s.variable('user.toString'), '');
  // The sequence is consumed: nothing of it reaches the screen.
  assert.equal(s.engine().screenText().trim(), '');
  s.close();
});

test('SetUserVar caps: 64 variables, 4 KiB each; existing ones can still change', async () => {
  const s = await start();
  for (let i = 0; i < MAX_USER_VARS; i++) s.feed(osc(`SetUserVar=v${i}=${b64(String(i))}`));
  assert.equal(Object.keys(s.session.userVariables).length, MAX_USER_VARS);
  s.feed(osc(`SetUserVar=extra=${b64('x')}`));
  assert.equal(s.variable('user.extra'), '');
  assert.equal(Object.keys(s.session.userVariables).length, MAX_USER_VARS);
  assert.ok(s.env.logs.some((l) => l.includes('extra') && l.includes('refused')));
  s.feed(osc(`SetUserVar=v3=${b64('changed')}`));
  assert.equal(s.variable('user.v3'), 'changed');
  // Over 4 KiB: refused, the old value stays; exactly 4 KiB is fine.
  s.feed(osc(`SetUserVar=v3=${b64('y'.repeat(MAX_USER_VAR_BYTES + 1))}`));
  assert.equal(s.variable('user.v3'), 'changed');
  s.feed(osc(`SetUserVar=v3=${b64('y'.repeat(MAX_USER_VAR_BYTES))}`));
  assert.equal(s.variable('user.v3').length, MAX_USER_VAR_BYTES);
  s.close();
});

test('RemoteHost and user variables are in the checkpoint, and a claimed tab has them again', async () => {
  const a = await start();
  a.feed(osc('RemoteHost=carol@far.example.com'));
  a.feed(osc(`SetUserVar=k=${b64('v')}`));
  a.session.checkpointNow();
  const meta = a.sidecar.checkpoints.at(-1)!.meta;
  assert.deepEqual(meta.remoteHost, { user: 'carol', host: 'far.example.com' });
  assert.deepEqual(meta.userVars, { k: 'v' });
  a.close();
  const sidecar = new FakeSidecar();
  sidecar.claimed = { cols: 80, rows: 24, pid: 1, exact: false, exited: false, meta: meta as Claimed['meta'], data: new Uint8Array() };
  const b = await start({}, { sidecar, options: { claim: 7 } });
  assert.equal(b.variable('hostname'), 'far.example.com');
  assert.equal(b.variable('username'), 'carol');
  assert.equal(b.variable('user.k'), 'v');
  b.view.send({ type: 'openLink', kind: 'file', text: '/x' });
  await tick();
  assert.deepEqual(b.env.links, []);
  b.close();
  // A damaged checkpoint is checked again, not trusted.
  const bad = new FakeSidecar();
  bad.claimed = { cols: 80, rows: 24, pid: 1, exact: false, exited: false, meta: { remoteHost: { host: 'a b/c' }, userVars: { ok: 'fine', n: 5, 'bad\u0001': 'x', big: 'z'.repeat(5000) } } as Claimed['meta'], data: new Uint8Array() };
  const c = await start({}, { sidecar: bad, options: { claim: 7 } });
  assert.equal(c.session.remote, undefined);
  assert.deepEqual(c.session.userVariables, { ok: 'fine' });
  c.close();
});

// ---- SetMark -----------------------------------------------------------------------------

test('SetMark adds the cursor line to command navigation, in both engines, with no event for the program', async () => {
  const s = await start();
  s.forwarded();
  for (let i = 0; i < 60; i++) {
    s.feed(`line${i}\r\n`);
    if (i === 9 || i === 29) s.feed(osc('SetMark'));
  }
  const e = s.engine();
  // The injected prompt mark.
  assert.ok(s.forwarded().text.includes(`${ESC}]133;A${ST}`));
  assert.equal((s.session as unknown as { sawPrompt: boolean }).sawPrompt, false);
  assert.equal(s.session.lastExitCode, undefined);
  const offset = () => e.term.scrollbar.offset;
  e.term.scrollViewport({ prompts: -1 });
  // The marks are on the lines after line9 and line29: rows 10 and 30.
  assert.equal(offset(), 30);
  e.term.scrollViewport({ prompts: -1 });
  assert.equal(offset(), 10);
  e.term.scrollViewport({ prompts: 1 });
  assert.equal(offset(), 30);
  s.close();
});

test('SetMark is an ordinary prompt mark for the page too: the same bytes reach the mirror', async () => {
  const s = await start();
  s.forwarded();
  s.feed(`a\r\n${osc('SetMark')}b`);
  const f = s.forwarded();
  assert.equal(f.injectedOnly, `${ESC}]133;A${ST}`);
  assert.ok(f.text.startsWith(`a\r\n${ESC}]${'\x18'}${ESC}]133;A`));
  assert.ok(f.text.endsWith('b'));
  s.close();
});

test('SetMark in the middle of a line marks that line and does not split it; at column 0 and the last column it is the plain mark', async () => {
  const s = await start();
  for (let i = 0; i < 40; i++) s.feed(`l${i}\r\n`);
  s.forwarded();
  s.feed(`abc${osc('SetMark')}def`);
  assert.equal(s.forwarded().injectedOnly, `\r${ESC}]133;A${ST}${ESC}[4G`);
  const e = s.engine();
  assert.equal(e.term.cursorX, 6);
  assert.ok(e.text().split('\n').includes('abcdef'));
  // The row with the text is the mark.
  s.feed('\r\n'.repeat(30));
  e.term.scrollViewport({ prompts: -1 });
  assert.equal(e.text().split('\n')[e.term.scrollbar.offset], 'abcdef');
  s.feed('\r\n');
  s.forwarded();
  s.feed(osc('SetMark'));
  assert.equal(s.forwarded().injectedOnly, `${ESC}]133;A${ST}`);
  s.feed(`${'x'.repeat(79)}${osc('SetMark')}`);
  assert.equal(s.forwarded().injectedOnly, `${ESC}]133;A${ST}`);
  s.close();
});

test('SetMark on the alternate screen does nothing', async () => {
  const s = await start();
  s.feed(`${ESC}[?1049h`);
  s.forwarded();
  s.feed(osc('SetMark'));
  assert.equal(s.forwarded().injectedOnly, '');
  s.feed(`${ESC}[?1049l`);
  s.feed(osc('SetMark'));
  assert.equal(s.forwarded().injectedOnly, `${ESC}]133;A${ST}`);
  s.close();
});

// ---- Copy and CopyToClipboard -------------------------------------------------------------

test('Copy=:<b64> writes the clipboard under the osc52 policy (write and readWrite), not when off', async () => {
  for (const [policy, expected] of [['write', ['hi there']], ['readWrite', ['hi there']], ['off', []]] as const) {
    const s = await start({ 'codeGty.osc52': policy });
    s.feed(osc(`Copy=:${b64('hi there')}`));
    assert.deepEqual(s.env.clipboard, expected, policy);
    s.close();
  }
});

test('CopyToClipboard ... EndCopy: the text is shown and copied on EndCopy, without escape sequences', async () => {
  const s = await start();
  s.forwarded();
  s.feed(osc('CopyToClipboard='));
  s.feed(`first\r\n${ESC}[31msecond${ESC}[0m\r\n`);
  assert.deepEqual(s.env.clipboard, []);
  s.feed(`third${osc('EndCopy')}after`);
  assert.deepEqual(s.env.clipboard, ['first\nsecond\nthird']);
  // Still shown, and what follows is not collected.
  assert.ok(s.engine().screenText().includes('first'));
  assert.ok(s.engine().screenText().includes('thirdafter'));
  s.feed(`more${osc('EndCopy')}`);
  assert.equal(s.env.clipboard.length, 1);
  s.close();
});

test('CopyToClipboard across chunks, with BEL, UTF-8 split between chunks, and a restart', async () => {
  const s = await start();
  s.feed(`${ESC}]1337;CopyToClipboard=${BEL}stale`);
  s.feed(`${ESC}]1337;CopyToClipboard=${BEL}`);
  const bytesOf = Buffer.from('é');
  s.session.onOutput(Uint8Array.from([0x61, bytesOf[0]]));
  s.session.onOutput(Uint8Array.from([bytesOf[1], 0x62]));
  s.feed(`${ESC}]1337;EndCopy${BEL}`);
  assert.deepEqual(s.env.clipboard, ['aéb']);
  s.close();
});

test('CopyToClipboard writes nothing when osc52 is off, with a name, with no text, or without a start', async () => {
  const off = await start({ 'codeGty.osc52': 'off' });
  off.feed(`${osc('CopyToClipboard=')}text${osc('EndCopy')}`);
  assert.deepEqual(off.env.clipboard, []);
  off.close();
  const s = await start();
  s.feed(`${osc('CopyToClipboard=rule')}text${osc('EndCopy')}`);
  s.feed(`${osc('CopyToClipboard=find')}text${osc('EndCopy')}`);
  s.feed(`${osc('CopyToClipboard=')}${osc('EndCopy')}`);
  s.feed(osc('EndCopy'));
  assert.deepEqual(s.env.clipboard, []);
  // The empty name given as no `=`: the same.
  s.feed(`${osc('CopyToClipboard')}ok${osc('EndCopy')}`);
  assert.deepEqual(s.env.clipboard, ['ok']);
  s.close();
});

test('CopyToClipboard over 1 MiB is given up with a log line; the text is still shown and later output is not held', async () => {
  const s = await start();
  s.feed(osc('CopyToClipboard='));
  const line = `${'x'.repeat(1023)}\r\n`;
  for (let i = 0; i < 1100; i++) s.feed(line);
  s.feed(`tail${osc('EndCopy')}`);
  assert.deepEqual(s.env.clipboard, []);
  assert.ok(s.env.logs.some((l) => l.includes('CopyToClipboard') && l.includes('1048576')));
  assert.ok(s.engine().screenText().includes('tail'));
  // A new copy works again.
  s.feed(`${osc('CopyToClipboard=')}again${osc('EndCopy')}`);
  assert.deepEqual(s.env.clipboard, ['again']);
  s.close();
});

// ---- Notification -------------------------------------------------------------------------

test('Notification goes through notify() under codeGty.notifications', async () => {
  const s = await start({ 'codeGty.notifications': 'always' });
  s.feed(osc(`Notification=title=${b64('Build')};subtitle=${b64('api')};message=${b64('done in 4s')};image=x`));
  await tick();
  assert.deepEqual(s.env.messages, ['Ghostty 1: Build - api: done in 4s']);
  s.feed(osc('Notification=just a message'));  // plain text, not base64
  await tick();
  assert.equal(s.env.messages[1], 'Ghostty 1: just a message');
  s.feed(osc('Notification='));
  s.feed(osc('Notification=image=x'));
  await tick();
  assert.equal(s.env.messages.length, 2);
  s.close();
});

test('Notification: not when notifications are off, or unfocused and the tab is in front', async () => {
  const off = await start({ 'codeGty.notifications': 'off' });
  off.feed(osc('Notification=message=hi'));
  await tick();
  assert.deepEqual(off.env.messages, []);
  off.close();
  const front = await start();
  front.feed(osc('Notification=message=hi'));
  await tick();
  assert.deepEqual(front.env.messages, []);
  front.view.active = false;
  front.feed(osc('Notification=message=hi'));
  await tick();
  assert.equal(front.env.messages.length, 1);
  front.close();
});

// ---- RequestAttention ---------------------------------------------------------------------

test('RequestAttention=yes marks the tab, flags the window (critical), and a message; focus clears it', async () => {
  const s = await start({}, { windowFocused: false });
  s.feed(osc('RequestAttention=yes'));
  await tick();
  assert.ok(s.view.title.startsWith('● '), s.view.title);
  assert.deepEqual(s.env.attention, ['critical']);
  assert.equal(s.env.messages.length, 1);
  assert.ok(s.env.messages[0].includes('needs your attention'));
  // Repeating it does not stack messages.
  s.feed(osc('RequestAttention=yes'));
  await tick();
  assert.equal(s.env.messages.length, 1);
  // The page reports focus.
  s.env.windowFocused = true;
  s.view.send({ type: 'focusChanged', focused: true });
  assert.ok(!s.view.title.startsWith('● '), s.view.title);
  assert.equal(s.env.attention.at(-1), 'none');
  s.close();
});

test('RequestAttention=once and fireworks are informational; the tab is cleared when it becomes active', async () => {
  const s = await start({}, { windowFocused: true });
  s.view.active = false;
  s.feed(osc('RequestAttention=once'));
  assert.deepEqual(s.env.attention, ['informational']);
  assert.ok(s.view.title.startsWith('● '));
  s.view.setState(true);
  assert.ok(!s.view.title.startsWith('● '));
  assert.equal(s.env.attention.at(-1), 'none');
  s.view.active = false;
  s.env.attention.length = 0;
  s.feed(osc('RequestAttention=fireworks'));
  assert.deepEqual(s.env.attention, ['informational']);
  s.close();
});

test('RequestAttention=no clears the mark and the window request, even with no mark', async () => {
  const s = await start({}, { windowFocused: false });
  s.feed(osc('RequestAttention=yes'));
  s.env.attention.length = 0;
  s.feed(osc('RequestAttention=no'));
  assert.ok(!s.view.title.startsWith('● '));
  assert.deepEqual(s.env.attention, ['none']);
  s.feed(osc('RequestAttention=no'));
  assert.deepEqual(s.env.attention, ['none', 'none']);
  s.close();
});

test('RequestAttention does nothing while the tab is in front of a focused window; unknown values change nothing', async () => {
  const s = await start({}, { windowFocused: true });
  s.feed(osc('RequestAttention=yes'));
  s.feed(osc('RequestAttention=once'));
  assert.deepEqual(s.env.attention, []);
  assert.ok(!s.view.title.startsWith('● '));
  s.env.windowFocused = false;
  s.feed(osc('RequestAttention=bounce'));
  s.feed(osc('RequestAttention'));
  assert.deepEqual(s.env.attention, []);
  s.close();
});

test('RequestAttention with notifications off marks the tab and flags the window but shows no message', async () => {
  const s = await start({ 'codeGty.notifications': 'off' }, { windowFocused: false });
  s.feed(osc('RequestAttention=yes'));
  await tick();
  assert.ok(s.view.title.startsWith('● '));
  assert.deepEqual(s.env.attention, ['critical']);
  assert.deepEqual(s.env.messages, []);
  s.close();
});

test('the attention mark is not part of the name ReportVariable gives', async () => {
  const s = await start({}, { windowFocused: false });
  s.feed(`${ESC}]0;my tab${ST}`);
  s.feed(osc('RequestAttention=yes'));
  assert.equal(s.variable('name'), 'my tab');
  assert.equal(s.view.title, '● my tab');
  s.close();
});
