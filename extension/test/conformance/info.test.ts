// The effect of the observed termseq tests of PLAN-osc1337-osc50-control
// step 4 (§5.3, §5.4), on a real sidecar: a shell prints exactly what
// termseq.py prints, and the session's state, replies, clipboard writes,
// notifications, attention requests and events are checked. What a person
// sees (the Dock, the desktop notification, the jump to the mark) is for a
// person: the harness cannot judge observed tests.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { HostEngine } from '../../src/engine/hostEngine';
import type { HostToWebview } from '../../src/shared/messages';
import { BIN, RealSession, startRealSession, until } from './realSession';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const skip = !BIN ? 'needs the sidecar' : false;

const b64 = (s: string) => Buffer.from(s).toString('base64');
/** printf-escaped text: ESC, BEL, `\`, `%`. */
const pf = (s: string) => s.replaceAll('\\', '\\\\').replaceAll('%', '%%').replaceAll(ESC, '\\033').replaceAll('\x07', '\\007').replaceAll('\n', '\\n').replaceAll("'", `'\\''`);
const o1337 = (body: string) => `${ESC}]1337;${body}${ST}`;

async function run(parts: string[], extra: { settings?: Record<string, unknown>; windowFocused?: boolean; tabInFront?: boolean; hostname?: string } = {}): Promise<RealSession> {
  // `done` last, so what came before has been processed when it is on the screen.
  const script = `stty -echo; printf '${parts.map(pf).join('')}'; printf 'done\\n'; sleep 10`;
  const s = await startRealSession({
    command: '/bin/sh',
    args: ['-c', script],
    cwd: tmpdir(),
    create: { name: 'tab' },
    settings: { 'codeGty.fontFamily': 'Mono, monospace', 'codeGty.fontSize': 13, ...extra.settings },
    windowFocused: extra.windowFocused,
    hostname: extra.hostname ?? 'this-machine.example',
    metrics: { cellWidth: 9, cellHeight: 18, dpr: 1 },
  });
  if (extra.tabInFront === false) s.view.active = false;
  await until(() => /done/.test(s.session.screenText()), 15000, 'the output after the sequences');
  await new Promise((r) => setTimeout(r, 50));
  return s;
}

const engine = (s: RealSession) => (s.session as unknown as { engine: HostEngine }).engine;
const replies = (s: RealSession) => s.inputs.filter((i) => i.startsWith(`${ESC}]1337;`));
const variable = (name: string) => `${ESC}]1337;ReportVariable=${b64(name)}${ST}`;
const reply = (value: string) => `${ESC}]1337;ReportVariable=${b64(value)}${ST}`;
const outputs = (s: RealSession) => s.posts.filter((p): p is Extract<HostToWebview, { type: 'output' }> => p.type === 'output');
const injected = (s: RealSession) => outputs(s).filter((p) => p.ack === false).map((p) => Buffer.from(p.data).toString('latin1')).join('').replaceAll('\x18', '');

test('osc1337_setmark: the marked line is a stop for Scroll to Previous Command, in both engines', { skip }, async () => {
  const filler = Array.from({ length: 60 }, (_, i) => `  filler line ${i + 1}\n`).join('');
  const s = await run([`\n  >>> termseq mark is on this line <<<${o1337('SetMark')}\n`, filler]);
  try {
    // The page's engine is sent the same mark.
    // In the middle of the line: to column 0 and back, so the line is not split.
    assert.equal(injected(s), `\r${ESC}]133;A${ST}${ESC}[${"  >>> termseq mark is on this line <<<".length + 1}G`);
    const e = engine(s);
    const lines = e.text().split('\n');
    const row = lines.findIndex((l) => l.includes('termseq mark is on this line'));
    assert.ok(row > 0);
    e.term.scrollViewport({ prompts: -1 });
    assert.equal(e.term.scrollbar.offset, row);
    // Not a program event: no shell-integration state changed.
    assert.equal(s.session.lastExitCode, undefined);
    assert.ok(!s.session.screenText().includes('1337'));
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

test('osc1337_currentdir: the tab cwd is the reported directory, then the real one again', { skip }, async () => {
  const dir = '/usr/bin';
  const s = await run([o1337(`CurrentDir=${dir}`), `\n  (reported cwd: ${dir})\n`]);
  try {
    assert.equal(s.session.cwd, dir);
    const persisted = s.posts.filter((p) => p.type === 'persist').at(-1) as { state: { cwd?: string } };
    assert.equal(persisted.state.cwd, dir);
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
  const back = await run([o1337('CurrentDir=/usr/bin'), o1337(`CurrentDir=${tmpdir()}`)]);
  try {
    assert.equal(back.session.cwd, tmpdir());
  } finally {
    back.dispose();
  }
});

test('osc1337_remotehost: stored, read back, and file links stay closed unless it is this machine', { skip }, async () => {
  const s = await run([o1337('RemoteHost=alice@far-away.example'), variable('hostname'), variable('username'), variable('session.hostname')]);
  try {
    assert.deepEqual(replies(s), [reply('far-away.example'), reply('alice'), reply('far-away.example')]);
    s.view.send({ type: 'openLink', kind: 'file', text: '/etc/passwd' });
    s.view.send({ type: 'openLink', kind: 'url', text: 'https://example.com/' });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(s.links, [{ kind: 'url', text: 'https://example.com/' }]);
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
  const here = await run([o1337('RemoteHost=bob@this-machine')]);
  try {
    here.view.send({ type: 'openLink', kind: 'file', text: '/etc/hostname' });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(here.links, [{ kind: 'file', text: '/etc/hostname' }]);
  } finally {
    here.dispose();
  }
});

test('osc1337_shellintegration: accepted, no reply, no text, nothing else happens', { skip }, async () => {
  const s = await run([o1337('ShellIntegrationVersion=9999;bash'), '\n  (sent)\n']);
  try {
    assert.deepEqual(replies(s), []);
    assert.equal(s.session.screenText().trim(), '(sent)\ndone');
    assert.deepEqual([s.clipboard, s.messages, s.attention, s.userVars], [[], [], [], []]);
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

test('osc1337_uservar: stored, read back as user.termseq, an event, then emptied', { skip }, async () => {
  const s = await run([o1337(`SetUserVar=termseq=${b64('termseq-var')}`), variable('user.termseq'), o1337('SetUserVar=termseq='), variable('user.termseq')]);
  try {
    assert.deepEqual(replies(s), [reply('termseq-var'), reply('')]);
    assert.deepEqual(s.userVars, [
      { name: 'termseq', value: 'termseq-var' },
      { name: 'termseq', value: '' },
    ]);
    assert.deepEqual(s.session.userVariables, { termseq: '' });
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

test('osc1337_notify: one notification with title and message under codeGty.notifications', { skip }, async () => {
  const seq = o1337(`Notification=title=${b64('termseq')};message=${b64('OSC 1337 test')}`);
  const s = await run([seq], { settings: { 'codeGty.notifications': 'always' } });
  try {
    assert.deepEqual(s.messages, ['tab: termseq: OSC 1337 test']);
    assert.equal(s.session.screenText().trim(), 'done');
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
  const off = await run([seq], { settings: { 'codeGty.notifications': 'off' } });
  try {
    assert.deepEqual(off.messages, []);
  } finally {
    off.dispose();
  }
  // The default, unfocused: not shown while the tab is in front of a focused window, shown when it is not.
  const front = await run([seq]);
  try {
    assert.deepEqual(front.messages, []);
  } finally {
    front.dispose();
  }
  const behind = await run([seq], { windowFocused: false });
  try {
    assert.deepEqual(behind.messages, ['tab: termseq: OSC 1337 test']);
  } finally {
    behind.dispose();
  }
});

test('osc1337_attention: yes marks the tab and asks the window critically until no', { skip }, async () => {
  const s = await run([o1337('RequestAttention=yes'), '\n  attention requested\n'], { windowFocused: false });
  try {
    assert.deepEqual(s.attention, ['critical']);
    assert.ok(s.view.title.startsWith('\u25cf '), s.view.title);
    assert.equal(s.messages.length, 1);
    assert.deepEqual(s.errors, []);
    // The program's cleanup.
    s.session.onOutput(Buffer.from(o1337('RequestAttention=no')));
    assert.deepEqual(s.attention, ['critical', 'none']);
    assert.ok(!s.view.title.startsWith('\u25cf '), s.view.title);
  } finally {
    s.dispose();
  }
});

test('osc1337_attention_once and osc1337_fireworks: informational, cleared by focus', { skip }, async () => {
  for (const value of ['once', 'fireworks']) {
    const s = await run(['\n  ', o1337(`RequestAttention=${value}`)], { windowFocused: false, tabInFront: false });
    try {
      assert.deepEqual(s.attention, ['informational'], value);
      assert.ok(s.view.title.startsWith('\u25cf '), value);
      s.view.send({ type: 'focusChanged', focused: true });
      assert.deepEqual(s.attention, ['informational', 'none'], value);
      assert.ok(!s.view.title.startsWith('\u25cf '), value);
      assert.deepEqual(s.errors, []);
    } finally {
      s.dispose();
    }
  }
});

test('osc1337_copy: the decoded text goes to the clipboard under the osc52 policy', { skip }, async () => {
  const s = await run(['\n  ', o1337(`Copy=:${b64('termseq-copy')}`), "sent 'termseq-copy'\n"]);
  try {
    assert.deepEqual(s.clipboard, ['termseq-copy']);
    assert.ok(s.session.screenText().includes("sent 'termseq-copy'"));
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
  const off = await run([o1337(`Copy=:${b64('termseq-copy')}`)], { settings: { 'codeGty.osc52': 'off' } });
  try {
    assert.deepEqual(off.clipboard, []);
  } finally {
    off.dispose();
  }
});

test('osc1337_copyto: the text printed between the two is shown and copied', { skip }, async () => {
  const s = await run(['\n', o1337('CopyToClipboard='), 'termseq-copyto\n', o1337('EndCopy')]);
  try {
    assert.deepEqual(s.clipboard, ['termseq-copyto\n']);
    assert.ok(s.session.screenText().includes('termseq-copyto'));
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
  const off = await run([o1337('CopyToClipboard='), 'text\n', o1337('EndCopy')], { settings: { 'codeGty.osc52': 'off' } });
  try {
    assert.deepEqual(off.clipboard, []);
    assert.ok(off.session.screenText().includes('text'));
  } finally {
    off.dispose();
  }
});
