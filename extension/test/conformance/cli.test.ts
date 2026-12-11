// The `gty` command against a real tab (PLAN-osc1337-osc50-control §8, §14.4
// G-cli): a shell in a real sidecar session runs the sidecar's own `ctl`
// (`gty-sidecar ctl get`, `gty-sidecar ctl font X`, ...), and through the
// VS Code shim on PATH. The session's host engine answers on the PTY, as in a
// tab. Checked: each exit code, what the command prints, and the tab's
// settings afterwards.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeCliShims } from '../../src/sidecarBinary';
import { BIN, ENV, startRealSession, until } from './realSession';

const dir = mkdtempSync(join(tmpdir(), 'gty-cliconf-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Runs each command in the session's shell, its output in `<n>.out` and its
 * exit code in `<n>.rc`, then prints `done`. Returns the session.
 */
async function runCommands(commands: string[], settings: Record<string, unknown>, env: Record<string, string> = ENV) {
  const lines = commands.map((c, i) => `${c} >${sq(join(dir, `${i}.out`))} 2>&1; echo $? >${sq(join(dir, `${i}.rc`))}`);
  const script = `${lines.join('\n')}\nprintf 'done\\n'; sleep 20`;
  const s = await startRealSession({
    command: '/bin/sh',
    args: ['-c', script],
    cwd: dir,
    env,
    create: { name: 'cli' },
    settings,
    cols: 100,
    rows: 30,
    metrics: { cellWidth: 18, cellHeight: 36, dpr: 2 },
  });
  await until(() => /done/.test(s.session.screenText()), 60000, 'the commands to finish');
  const result = commands.map((_, i) => ({ rc: Number(readFileSync(join(dir, `${i}.rc`), 'utf8').trim()), out: readFileSync(join(dir, `${i}.out`), 'utf8') }));
  return { s, result };
}

const SETTINGS = {
  'codeGty.fontSize': 13,
  'codeGty.settingsProfiles': { Presenter: { 'codeGty.fontSize': 22 } },
};

test('gty-sidecar ctl in a real tab: get, font, set, profile, refusals and usage errors', { skip: !BIN ? 'needs the sidecar' : false, timeout: 90000 }, async () => {
  const g = sq(BIN!);
  writeFileSync(join(dir, 'team.jsonc'), '// team profiles\n{ "talk": { "terminal.integrated.lineHeight": 1.4, }, }');
  const { s, result } = await runCommands(
    [
      `${g} ctl get size`,
      `${g} ctl font 'Fira Code'`,
      `${g} ctl font`,
      `${g} ctl font --bigger 2`,
      `${g} ctl get size --json`,
      `${g} ctl set size 1000`,
      `${g} ctl set codeGty.env '{}'`,
      `${g} ctl profile Presenter`,
      `${g} ctl profile`,
      `${g} ctl profile ./team.jsonc#/talk`,
      `${g} ctl set cursorStyle underline --persist`,
      `${g} ctl font --size`,
      `${g} ctl get`,
      `${g} ctl --attach`,
    ],
    SETTINGS,
    // No local secret where the CLI looks ($XDG_RUNTIME_DIR, $TMPDIR), whatever this machine has.
    { ...ENV, TMPDIR: dir },
  );
  try {
    const [get, font, show, bigger, json, bad, notAllowed, profile, profileShow, file, persist, usage, all, other] = result;
    assert.deepEqual(get, { rc: 0, out: '13\n' });
    assert.deepEqual(font, { rc: 0, out: '' });
    assert.deepEqual(show, { rc: 0, out: "font  'Fira Code', monospace  (override)\nsize  13  (settings)\n" });
    assert.deepEqual(bigger, { rc: 0, out: '' });
    assert.equal(json.rc, 0);
    assert.deepEqual(JSON.parse(json.out), { ok: true, key: 'codeGty.fontSize', short: 'size', value: 15, layer: 'override' });
    assert.deepEqual(bad, { rc: 1, out: 'gty: size must be a number from 6 to 72 (badValue)\n' });
    assert.deepEqual(notAllowed, { rc: 1, out: 'gty: codeGty.env cannot be changed from the terminal (notAllowed)\n' });
    assert.deepEqual(profile, { rc: 0, out: '' });
    assert.deepEqual(profileShow, { rc: 0, out: 'active: Presenter\ndefined: Presenter\n' });
    // A file is read where the shell runs and sent inline (D8).
    assert.deepEqual(file, { rc: 0, out: '' });
    // A save is sent as asked: the tab changes, and the terminal's refusal is reported (step 7 signs it).
    assert.deepEqual(persist, { rc: 1, out: 'gty: applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN (notTrusted)\n' });
    assert.equal(usage.rc, 2);
    assert.match(usage.out, /--size needs a size/);
    assert.equal(all.rc, 0);
    assert.match(all.out, /^font {2,}'Fira Code', monospace {2}\(override\)$/m);
    assert.match(all.out, /^lineHeight {2,}1\.4 {2}\(profile\)$/m);
    assert.match(all.out, /^cursorStyle {2,}underline {2}\(override\)$/m);
    assert.equal(other.rc, 2);
    assert.match(other.out, /the gty app is not installed/);

    // The tab: the font override, the profile from the file, and the unsaved cursor style.
    const cfg = s.session.config();
    assert.equal(cfg.fontFamily, "'Fira Code', monospace");
    assert.equal(cfg.lineHeight, 1.4);
    assert.equal(cfg.cursorStyle, 'underline');
    assert.match(s.session.settingsProfile ?? '', /^SETTINGS_INLINE:/);
    // The profile switch took the size from Presenter, then the file's profile sets no size: the override from --bigger was removed by Presenter.
    assert.equal(cfg.fontSize, 13);
    // Nothing the requests and replies carried is left on the screen.
    assert.equal(s.session.screenText().trim(), 'done');
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

test('the VS Code shim on PATH runs the sidecar: gty font X, gty get', { skip: !BIN || process.platform === 'win32' ? 'needs the sidecar and sh' : false, timeout: 90000 }, async () => {
  const cli = writeCliShims(join(dir, 'shim'), BIN!);
  const { s, result } = await runCommands(['gty font Iosevka --size 16', 'gty get font', 'gty unset --all', 'gty get size', 'gty --version'], SETTINGS, {
    ...ENV,
    PATH: `${ENV.PATH}:${cli}`,
  });
  try {
    assert.deepEqual(
      result.slice(0, 4),
      [
        { rc: 0, out: '' },
        { rc: 0, out: "'Iosevka', monospace\n" },
        { rc: 0, out: '' },
        { rc: 0, out: '13\n' },
      ],
    );
    // Not a control word: the shim says what it is.
    assert.equal(result[4].rc, 2);
    assert.match(result[4].out, /the gty app is not installed here; this gty is the terminal control command/);
    assert.deepEqual(s.session.settingsOverrides, {});
  } finally {
    s.dispose();
  }
});
