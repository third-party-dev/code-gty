// The effect of osc1337_setprofile (PLAN-osc1337-osc50-control §6, §11 step
// 5) on a real sidecar: a shell prints exactly what termseq.py prints with
// `--profile Presenter`, and the tab's profile, the config pushed to the page
// and the title are checked, as is SETTINGS_PTR into a JSONC file. How the
// result looks is for a person: the harness cannot judge observed tests.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HostToWebview, WebviewConfig } from '../../src/shared/messages';
import { BIN, RealSession, startRealSession, until } from './realSession';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const skip = !BIN ? 'needs the sidecar' : false;

const pf = (s: string) => s.replaceAll('\\', '\\\\').replaceAll(ESC, '\\033').replaceAll('\x07', '\\007').replaceAll("'", `'\\''`);
const o1337 = (body: string) => `${ESC}]1337;${body}${ST}`;

const SETTINGS = {
  'codeGty.fontFamily': 'Mono, monospace',
  'codeGty.fontSize': 13,
  'codeGty.settingsProfiles': { Presenter: { 'codeGty.fontSize': 22, 'terminal.integrated.lineHeight': 1.2 } },
};

async function run(sequences: string[], settings: Record<string, unknown> = SETTINGS): Promise<RealSession> {
  const script = `stty -echo; printf '${sequences.map(pf).join('')}'; printf 'done\\n'; sleep 10`;
  const s = await startRealSession({ command: '/bin/sh', args: ['-c', script], cwd: tmpdir(), settings, metrics: { cellWidth: 9, cellHeight: 18, dpr: 1 } });
  await until(() => /done/.test(s.session.screenText()), 15000, 'the output after the sequences');
  return s;
}

const lastConfig = (s: RealSession): WebviewConfig => s.posts.filter((p): p is Extract<HostToWebview, { type: 'config' }> => p.type === 'config').at(-1)!.config;

/** The profile is read asynchronously after the sequence: wait for it. */
const profile = (s: RealSession, spec: string) => until(() => s.session.settingsProfile === spec, 5000, `profile ${spec}`);

test('osc1337_setprofile --profile Presenter: the tab takes it, the page gets the config, the title shows it', { skip }, async () => {
  const s = await run([o1337('SetProfile=Presenter')]);
  try {
    await profile(s, 'Presenter');
    assert.equal(lastConfig(s).fontSize, 22);
    assert.equal(lastConfig(s).lineHeight, 1.2);
    assert.match(s.view.title, / \u2014 Presenter$/);
    assert.equal(s.session.screenText().trim(), 'done');
    // No reply, whatever the outcome (iTerm2 gives none).
    assert.deepEqual(s.inputs, []);
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

test('the form without the ";" and an unknown name', { skip }, async () => {
  const s = await run([`${ESC}]1337SetProfile=Presenter${ST}`, o1337('SetProfile=NoSuchProfile')]);
  try {
    await profile(s, 'Presenter');
    assert.equal(lastConfig(s).fontSize, 22);
    assert.equal(s.session.screenText().trim(), 'done');
    assert.deepEqual(s.inputs, []);
  } finally {
    s.dispose();
  }
});

test('SETTINGS_PTR into a JSONC file, and SETTINGS_PATH, on the machine the shell runs on', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gty-conf-profile-'));
  const f = join(dir, 'team.json');
  writeFileSync(f, `// shared team settings
{
  "gty": {
    /* the presenter look */
    "presenter": { "codeGty.fontSize": 24, "terminal.integrated.letterSpacing": 1, "codeGty.osc52": "readWrite", },
  },
  "unrelated": [1, 2, 3],
}
`);
  const plain = join(dir, 'plain.json');
  writeFileSync(plain, '{ "codeGty.fontSize": 17 }');
  const s = await run([o1337(`SetProfile=SETTINGS_PTR:${f}:/gty/presenter`)]);
  try {
    await profile(s, `SETTINGS_PTR:${f}:/gty/presenter`);
    const cfg = lastConfig(s);
    assert.equal(cfg.fontSize, 24);
    assert.equal(cfg.letterSpacing, 1);
    assert.match(s.view.title, / \u2014 team\.json#\/gty\/presenter$/);
    assert.deepEqual(s.inputs, []);
  } finally {
    s.dispose();
  }
  const t = await run([o1337(`SetProfile=SETTINGS_PATH:${plain}`)]);
  try {
    await profile(t, `SETTINGS_PATH:${plain}`);
    assert.equal(lastConfig(t).fontSize, 17);
  } finally {
    t.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
