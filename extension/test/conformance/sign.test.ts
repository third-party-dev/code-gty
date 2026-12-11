// Signed saves through real tabs (PLAN-osc1337-osc50-control §9.1, §14.4
// G-sign): shells in real sidecar sessions run the sidecar's own `ctl`, which
// asks the tab for a challenge and signs with the local secret
// ($XDG_RUNTIME_DIR/code-gty/ctl-v1.key, made here as the extension host
// makes it) or the session's GTY_CTL_TOKEN. The host checks local MACs with
// the secret (src/ctlKey.ts, as the extension does) and saves to a settings
// store shared by every tab, which then reloads each tab's settings, as VS
// Code's configuration event does. No ssh, no clock changes.
//
// The "raw log" is everything the session wrote to each PTY and everything
// it read from it (realSession's inputs and outputs): termseq.py's --raw-log
// is not part of these runs, so this is what stands for it.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SaveResult } from '../../src/core/ctl';
import { ensureLocalKey, readLocalKey, verifyLocalMac } from '../../src/ctlKey';
import { BIN, ENV, RealSession, startRealSession, until } from './realSession';

const dir = mkdtempSync(join(tmpdir(), 'gty-signconf-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
/** The runtime directory with the secret, and one without. */
const withKey = join(dir, 'run');
const noKey = join(dir, 'empty');
const keyDir = join(withKey, 'code-gty');
mkdirSync(noKey, { recursive: true });
ensureLocalKey(keyDir);
const secret = readLocalKey(keyDir)!;

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const g = BIN ? sq(BIN) : '';

/** The settings every tab reads, and what was saved to them. */
function sharedSettings(initial: Record<string, unknown>) {
  const settings: Record<string, unknown> = { ...initial };
  const saved: { key: string; value: unknown }[] = [];
  const tabs: RealSession[] = [];
  const updateSetting = async (key: string, change: (current: unknown) => unknown): Promise<SaveResult> => {
    const value = change(settings[key]);
    saved.push({ key, value });
    if (value === undefined) delete settings[key];
    else settings[key] = value;
    // As VS Code's onDidChangeConfiguration: every tab reads its settings again.
    for (const t of tabs) await t.session.settingsReloaded();
    return { ok: true, scope: 'user' };
  };
  return { settings, saved, tabs, updateSetting };
}

type Shared = ReturnType<typeof sharedSettings>;

/** A tab whose shell runs `script` (sh); its env has the session's token and the runtime directory given. */
async function tab(shared: Shared, script: string, runtime: string): Promise<RealSession> {
  const s = await startRealSession({
    command: '/bin/sh',
    args: ['-c', script],
    cwd: dir,
    env: { ...ENV, XDG_RUNTIME_DIR: runtime, TMPDIR: runtime },
    create: { name: 'sign' },
    settings: shared.settings,
    sign: { token: true, updateSetting: shared.updateSetting, verifyLocalMac: async (m, mac) => verifyLocalMac(keyDir, m, mac) },
    cols: 120,
    rows: 30,
    metrics: { cellWidth: 18, cellHeight: 36, dpr: 2 },
  });
  shared.tabs.push(s);
  return s;
}

/** Each command's output to `<name>-<n>.out` and its exit code to `.rc`, then `done`. */
function commands(name: string, cmds: string[], tail = ''): string {
  const lines = cmds.map((c, i) => `${c} >${sq(join(dir, `${name}-${i}.out`))} 2>&1; echo $? >${sq(join(dir, `${name}-${i}.rc`))}`);
  return `stty -echo; ${lines.join('\n')}\n${tail}printf 'done\\n'; sleep 30`;
}

function results(name: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({ rc: Number(readFileSync(join(dir, `${name}-${i}.rc`), 'utf8').trim()), out: readFileSync(join(dir, `${name}-${i}.out`), 'utf8') }));
}

/** The replies on the PTY, decoded. */
function replies(s: RealSession): Record<string, any>[] {
  return s.inputs.flatMap((i) => [...i.matchAll(/\x1b\]1337;Gty\.Ctl=([A-Za-z0-9+/=]*)(?:\x1b\\|\x07)/g)].map((m) => JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'))));
}

/** The requests the programs sent, decoded, with the bytes they came in. */
function requests(s: RealSession): { raw: string; req: Record<string, any> }[] {
  const all = s.outputs.join('');
  return [...all.matchAll(/\x1b\]1337;Gty\.Ctl=([A-Za-z0-9+/=]*)(?:\x1b\\|\x07)/g)].map((m) => ({ raw: m[0], req: JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) }));
}

/** Neither key in anything that went through a PTY, either way. */
function assertNoKeys(tabs: RealSession[]): void {
  for (const s of tabs) {
    const token = s.token();
    assert.ok(token && /^[0-9a-f]{32}$/.test(token));
    const raw = [...s.inputs, ...s.outputs].join('');
    const decoded = requests(s).map((r) => JSON.stringify(r.req)).join('') + JSON.stringify(replies(s));
    for (const t of [raw, decoded, s.logs.join('\n'), s.errors.join('\n')]) {
      assert.ok(!t.includes(token), 'the token went through the PTY');
      assert.ok(!t.includes(secret.toString('base64')) && !t.includes(secret.toString('hex')) && !t.includes(secret.toString('latin1')), 'the local secret went through the PTY');
    }
  }
}

const SETTINGS = { 'codeGty.fontSize': 13, 'terminal.integrated.lineHeight': 1.2 };
const skip = !BIN || process.platform === 'win32' ? 'needs the sidecar and sh' : false;

test('G-sign: a second shell with no token but the local secret saves; the token alone saves; unsigned is refused and changes the tab only', { skip, timeout: 120000 }, async () => {
  const shared = sharedSettings(SETTINGS);
  const name = 'a';
  const s = await tab(
    shared,
    commands(name, [
      // A second shell, without the session's token: the local secret signs.
      `env -u GTY_CTL_TOKEN sh -c ${sq(`${g} ctl set size 17 --persist`)}`,
      // The secret hidden from the CLI, the token given on the command line (as after ssh).
      `env XDG_RUNTIME_DIR=${sq(noKey)} TMPDIR=${sq(noKey)} sh -c ${sq(`${g} ctl set lineHeight 1.3 --persist --token "$GTY_CTL_TOKEN"`)}`,
      // ... and the token from the environment, with no secret to sign with.
      `env XDG_RUNTIME_DIR=${sq(noKey)} TMPDIR=${sq(noKey)} ${g} ctl set cursorWidth 2 --persist`,
      // Neither: refused, the tab still changes.
      `env -u GTY_CTL_TOKEN XDG_RUNTIME_DIR=${sq(noKey)} TMPDIR=${sq(noKey)} ${g} ctl set size 19 --persist`,
      // A wrong token: refused.
      `env XDG_RUNTIME_DIR=${sq(noKey)} TMPDIR=${sq(noKey)} ${g} ctl set scrollback 500 --persist --token ffffffffffffffffffffffffffffffff`,
      // The token's own command.
      `${g} ctl token`,
      `env -u GTY_CTL_TOKEN ${g} ctl token`,
    ]),
    withKey,
  );
  try {
    await until(() => /done/.test(s.session.screenText()), 60000, 'the commands to finish');
    const [local, byOption, byEnv, unsigned, wrong, tokenCmd, noToken] = results(name, 7);
    assert.deepEqual(local, { rc: 0, out: 'gty: saved codeGty.fontSize (user settings)\n' });
    assert.equal(byOption.rc, 0, byOption.out);
    assert.match(byOption.out, /^gty: saved terminal\.integrated\.lineHeight \(user settings\)\n.*VS Code's own terminal changes too/s);
    assert.equal(byEnv.rc, 0, byEnv.out);
    assert.match(byEnv.out, /saved terminal\.integrated\.cursorWidth/);
    assert.deepEqual(unsigned, { rc: 1, out: 'gty: applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN (notTrusted)\n' });
    assert.deepEqual(wrong, { rc: 1, out: 'gty: applied to this tab; not saved: the signature does not match (notTrusted)\n' });
    assert.deepEqual(tokenCmd, { rc: 0, out: `${s.token()}\n` });
    assert.equal(noToken.rc, 1);
    assert.match(noToken.out, /no GTY_CTL_TOKEN in this shell's environment/);

    // Saved: three keys, nothing else.
    assert.deepEqual(shared.saved, [
      { key: 'codeGty.fontSize', value: 17 },
      { key: 'terminal.integrated.lineHeight', value: 1.3 },
      { key: 'terminal.integrated.cursorWidth', value: 2 },
    ]);
    // Refused saves changed the tab only.
    assert.deepEqual(s.session.settingsOverrides, { 'codeGty.fontSize': 19, 'terminal.integrated.scrollback': 500 });
    assert.equal(s.session.config().fontSize, 19);
    assert.equal(s.session.config().lineHeight, 1.3);

    // What went over the PTY: one challenge per save; the proofs as the commands chose them.
    const kinds = requests(s).map(({ req }) => (req.op === 'challenge' ? 'challenge' : `${req.op}:${req.proof?.kind ?? 'unsigned'}`));
    assert.deepEqual(kinds, ['challenge', 'set:local', 'challenge', 'set:token', 'challenge', 'set:token', 'set:unsigned', 'challenge', 'set:token']);
    const r = replies(s);
    assert.deepEqual(r.filter((x) => x.error === 'notTrusted').map((x) => x.reason), ['notSigned', 'wrongMac']);
    assertNoKeys([s]);
    assert.equal(s.session.screenText().trim().split('\n').at(-1), 'done');
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

test('G-sign: a printf of the sequence is refused and changes the tab only; a captured signed request replayed, in its tab or another, is refused', { skip, timeout: 120000 }, async () => {
  const shared = sharedSettings(SETTINGS);
  const go = join(dir, 'go');
  const replay = join(dir, 'replay.bin');
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
  const forged = `\\033]1337;Gty.Ctl=${b64({ v: 1, id: 'p1', op: 'set', key: 'size', value: 30, persist: true })}\\033\\\\\\033]1337;Gty.Ctl=${b64({ v: 1, id: 'p2', op: 'set', key: 'lineHeight', value: 2, persist: true, proof: { kind: 'local', challenge: 'AAAAAAAAAAAAAAAAAAAAAA==', mac: 'AAAA' } })}\\033\\\\\\033[c`;
  const wait = `while [ ! -f ${sq(go)} ]; do sleep 0.1; done; `;
  // Tab A: a signed save, a printf'd one, then (once told) the captured request again.
  // (The printf is not redirected: it writes to the terminal.)
  const a = await tab(shared, commands('b', [`${g} ctl set size 16 --persist`], `printf ${sq(forged)}; ${wait}cat ${sq(replay)}; printf '\\033[c'; `), withKey);
  // Tab B: only the captured request, once told.
  const b = await tab(shared, `stty -echo; ${wait}cat ${sq(replay)}; printf '\\033[c'; printf 'done\\n'; sleep 30`, withKey);
  try {
    await until(() => existsSync(join(dir, 'b-0.rc')), 60000, 'the commands to finish');
    await until(() => replies(a).some((r) => r.id === 'p2'), 15000, 'the printf replies');
    const [signed] = results('b', 1);
    assert.deepEqual(signed, { rc: 0, out: 'gty: saved codeGty.fontSize (user settings)\n' });
    const byId = (s: RealSession, id: string) => replies(s).filter((r) => r.id === id);
    const [p1] = byId(a, 'p1');
    const [p2] = byId(a, 'p2');
    assert.deepEqual([p1.error, p1.reason, p1.applied], ['notTrusted', 'notSigned', 'tab']);
    assert.deepEqual([p2.error, p2.reason, p2.applied], ['notTrusted', 'unknownChallenge', 'tab']);
    assert.equal(a.session.config().fontSize, 30);
    assert.equal(a.session.config().lineHeight, 2);
    assert.deepEqual(shared.saved, [{ key: 'codeGty.fontSize', value: 16 }]);

    // The signed request as it went over A's PTY: replayed, byte for byte.
    const captured = requests(a).find(({ req }) => req.op === 'set' && req.proof);
    assert.ok(captured, 'the signed request is in the PTY output');
    writeFileSync(replay, captured.raw, 'latin1');
    writeFileSync(go, '');
    const id = captured.req.id as string;
    await until(() => byId(a, id).length === 2 && byId(b, id).length === 1, 15000, 'the replays to be answered');
    const [inA, inB] = [byId(a, id)[1], byId(b, id)[0]];
    assert.deepEqual([inA.ok, inA.error, inA.reason, inA.applied], [false, 'notTrusted', 'usedChallenge', 'tab']);
    // B never gave that challenge: to B it is unknown (the unit tests cover a live challenge of another tab: otherTab).
    assert.deepEqual([inB.ok, inB.error, inB.reason, inB.applied], [false, 'notTrusted', 'unknownChallenge', 'tab']);
    // Still one save; the replays changed their tabs only.
    assert.deepEqual(shared.saved, [{ key: 'codeGty.fontSize', value: 16 }]);
    assert.equal(b.session.settingsOverrides['codeGty.fontSize'], 16);
    assertNoKeys([a, b]);
    assert.deepEqual([...a.errors, ...b.errors], []);
  } finally {
    a.dispose();
    b.dispose();
  }
});

test('G-sign: gty font X --persist changes every open tab that does not override the font', { skip, timeout: 120000 }, async () => {
  const shared = sharedSettings({ ...SETTINGS, 'codeGty.fontFamily': 'Iosevka' });
  const other = await tab(shared, 'stty -echo; sleep 60', withKey);
  const own = await tab(shared, 'stty -echo; sleep 60', withKey);
  own.session.setOverride('font', 'Hack');
  const s = await tab(shared, commands('c', [`${g} ctl font 'Fira Code' --size 15 --persist`, `${g} ctl get font`]), withKey);
  try {
    await until(() => /done/.test(s.session.screenText()), 60000, 'the commands to finish');
    const [saved, got] = results('c', 2);
    assert.deepEqual(saved, { rc: 0, out: 'gty: saved codeGty.fontFamily, codeGty.fontSize (user settings)\n' });
    assert.deepEqual(got, { rc: 0, out: "'Fira Code', monospace\n" });
    assert.deepEqual(shared.saved, [
      { key: 'codeGty.fontFamily', value: "'Fira Code', monospace" },
      { key: 'codeGty.fontSize', value: 15 },
    ]);
    for (const t of [s, other]) {
      assert.equal(t.session.config().fontFamily, "'Fira Code', monospace");
      assert.equal(t.session.config().fontSize, 15);
      assert.deepEqual(t.session.settingsOverrides, {});
    }
    // A tab's own override still wins in that tab.
    assert.equal(own.session.config().fontFamily, 'Hack');
    assert.equal(own.session.config().fontSize, 15);
    assertNoKeys([s]);
  } finally {
    for (const t of [s, other, own]) t.dispose();
  }
});
