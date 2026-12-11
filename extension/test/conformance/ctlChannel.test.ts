// The `Gty.Ctl=` control channel through a real sidecar (PLAN-osc1337-osc50-control
// §7, §11 step 6): a shell `printf`s requests, and the session's host engine
// answers on the PTY, byte for byte, in order, before the DA1 that follows,
// including the ones that wait for a file. With `codeGty.programSettings`
// off, changes are refused and queries answered.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BIN, startRealSession, until } from './realSession';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const b64 = (t: string) => Buffer.from(t, 'utf8').toString('base64');

/** A request as printf in sh writes it: the octal escapes for ESC, BEL and the backslash of ST. */
const printfRequest = (o: unknown, term: 'st' | 'bel' = 'st') => `\\033]1337;Gty.Ctl=${b64(JSON.stringify(o))}${term === 'st' ? '\\033\\\\' : '\\007'}`;
const reply = (json: string, term: 'st' | 'bel' = 'st') => `${ESC}]1337;Gty.Ctl=${b64(json)}${term === 'st' ? ST : BEL}`;

const dir = mkdtempSync(join(tmpdir(), 'gty-ctlconf-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

const SETTINGS = {
  'codeGty.fontSize': 13,
  'codeGty.settingsProfiles': { Presenter: { 'codeGty.fontSize': 22, 'codeGty.osc52': 'readWrite' } },
};

async function run(settings: Record<string, unknown>, requests: string[]) {
  const script = `stty -echo; printf '${requests.join('')}'; printf '\\033[c'; printf 'done\\n'; sleep 10`;
  const s = await startRealSession({
    command: '/bin/sh',
    args: ['-c', script],
    cwd: tmpdir(),
    create: { name: 'ctl' },
    settings,
    cols: 90,
    rows: 30,
    metrics: { cellWidth: 18, cellHeight: 36, dpr: 2 },
  });
  await until(() => s.inputs.some((i) => /^\x1b\[\?/.test(i)), 15000, 'the DA1 reply');
  return s;
}

test('Gty.Ctl requests are answered on the PTY, in order, byte for byte, before the DA1', { skip: !BIN ? 'needs the sidecar' : false }, async () => {
  const profileFile = join(dir, 'p.json');
  writeFileSync(profileFile, '// a profile\n{ "codeGty.fontSize": 31, "terminal.integrated.lineHeight": 1.5, }');
  const s = await run(SETTINGS, [
    printfRequest({ v: 1, id: 'h', op: 'hello' }),
    printfRequest({ v: 1, id: 'g1', op: 'get', key: 'size' }, 'bel'),
    printfRequest({ v: 1, id: 's1', op: 'set', key: 'size', value: 18 }),
    printfRequest({ v: 1, id: 'g2', op: 'get', key: 'size' }),
    printfRequest({ v: 1, id: 'f1', op: 'font', step: 2 }),
    printfRequest({ v: 1, id: 'u1', op: 'unset', key: 'size' }),
    printfRequest({ v: 1, id: 'e1', op: 'set', key: 'codeGty.env', value: {} }),
    printfRequest({ v: 1, id: 'e2', op: 'set', key: 'size', value: 1000 }),
    printfRequest({ v: 1, id: 'p0', op: 'profile' }),
    printfRequest({ v: 1, id: 'p1', op: 'profile', spec: 'Presenter' }),
    printfRequest({ v: 1, id: 'p2', op: 'profile', spec: `SETTINGS_PATH:${profileFile}` }),
    printfRequest({ v: 1, id: 'p3', op: 'profile', spec: 'Nope' }),
    printfRequest({ v: 1, id: 'p4', op: 'profile', spec: `SETTINGS_PATH:${join(dir, 'missing.json')}` }),
    printfRequest({ v: 1, id: 'p5', op: 'profile', spec: 'FOO:x' }),
    printfRequest({ v: 1, id: 'n1', op: 'set', key: 'lineHeight', value: 2, persist: true }),
    printfRequest({ v: 1, id: 'c1', op: 'challenge' }),
    printfRequest({ v: 1, id: 'm1', op: 'nope' }),
    // No id to answer to: no reply at all.
    `\\033]1337;Gty.Ctl=${b64('{"v":1}')}\\033\\\\`,
    printfRequest({ v: 1, id: 'last', op: 'get', key: 'size' }),
  ]);
  try {
    // This host cannot tell what the user set (no inspectSetting), so every value that is not a tab's or a profile's counts as the settings'.
    const got = s.inputs.slice(0, -1);
    const keys = '[{"short":"font","key":"codeGty.fontFamily"},{"short":"size","key":"codeGty.fontSize"},{"short":"lineHeight","key":"terminal.integrated.lineHeight"},{"short":"letterSpacing","key":"terminal.integrated.letterSpacing"},{"short":"fontWeight","key":"terminal.integrated.fontWeight"},{"short":"fontWeightBold","key":"terminal.integrated.fontWeightBold"},{"short":"cursorStyle","key":"terminal.integrated.cursorStyle"},{"short":"cursorBlinking","key":"terminal.integrated.cursorBlinking"},{"short":"cursorWidth","key":"terminal.integrated.cursorWidth"},{"short":"drawBoldTextInBrightColors","key":"terminal.integrated.drawBoldTextInBrightColors"},{"short":"minimumContrastRatio","key":"terminal.integrated.minimumContrastRatio"},{"short":"customGlyphs","key":"terminal.integrated.customGlyphs"},{"short":"scrollback","key":"terminal.integrated.scrollback"},{"short":"colors","key":"codeGty.colors"},{"short":"highlightCursorLine","key":"codeGty.highlightCursorLine"},{"short":"bell","key":"terminal.integrated.enableBell"}]';
    assert.deepEqual(got, [
      reply(`{"v":1,"id":"h","ok":true,"version":"conformance","ui":"vscode","os":"linux","persist":["user","workspace"],"keys":${keys}}`),
      reply('{"v":1,"id":"g1","ok":true,"key":"codeGty.fontSize","short":"size","value":13,"layer":"settings"}', 'bel'),
      reply('{"v":1,"id":"s1","ok":true,"key":"codeGty.fontSize","short":"size","value":18,"layer":"override"}'),
      reply('{"v":1,"id":"g2","ok":true,"key":"codeGty.fontSize","short":"size","value":18,"layer":"override"}'),
      reply('{"v":1,"id":"f1","ok":true,"family":"\'IosevkaTerm Nerd Font Mono\', monospace","size":20,"familyLayer":"settings","sizeLayer":"override"}'),
      reply('{"v":1,"id":"u1","ok":true,"key":"codeGty.fontSize","short":"size","value":13,"layer":"settings"}'),
      reply('{"v":1,"id":"e1","ok":false,"error":"notAllowed","message":"codeGty.env cannot be changed from the terminal"}'),
      reply('{"v":1,"id":"e2","ok":false,"error":"badValue","message":"size must be a number from 6 to 72"}'),
      reply('{"v":1,"id":"p0","ok":true,"spec":"","names":["Presenter"]}'),
      reply('{"v":1,"id":"p1","ok":true,"spec":"Presenter","ignored":["codeGty.osc52"]}'),
      reply(`{"v":1,"id":"p2","ok":true,"spec":"SETTINGS_PATH:${profileFile}","ignored":[]}`),
      reply('{"v":1,"id":"p3","ok":false,"error":"profileNotFound","message":"no settings profile named \\"Nope\\" in codeGty.settingsProfiles"}'),
      got[12],
      reply('{"v":1,"id":"p5","ok":false,"error":"unsupportedSpec","message":"profile spec prefix FOO: is not supported"}'),
      reply('{"v":1,"id":"n1","ok":false,"error":"notTrusted","message":"applied to this tab; not saved: not signed locally and no GTY_CTL_TOKEN","reason":"notSigned","applied":"tab"}'),
      got[15],
      reply('{"v":1,"id":"m1","ok":false,"error":"badValue","message":"unknown op \\"nope\\""}'),
      reply('{"v":1,"id":"last","ok":true,"key":"codeGty.fontSize","short":"size","value":31,"layer":"profile"}'),
    ]);
    // The unreadable file is a badSettingsFile, and says which file.
    const p4 = JSON.parse(Buffer.from(/=([^\x07\x1b]*)/.exec(got[12])![1], 'base64').toString());
    assert.deepEqual([p4.id, p4.ok, p4.error], ['p4', false, 'badSettingsFile']);
    assert.match(p4.message, /cannot read .*missing\.json/);
    // The challenge is random: 16 bytes, good for 10 s.
    const c1 = JSON.parse(Buffer.from(/=([^\x07\x1b]*)/.exec(got[15])![1], 'base64').toString());
    assert.deepEqual(Object.keys(c1), ['v', 'id', 'ok', 'challenge', 'ttlMs']);
    assert.deepEqual([c1.id, c1.ok, c1.ttlMs], ['c1', true, 10000]);
    assert.equal(Buffer.from(c1.challenge, 'base64').length, 16);
    // The DA1 answer comes last, after every reply (the ones that waited for a file too).
    assert.match(s.inputs[s.inputs.length - 1], /^\x1b\[\?62;4;22;52c$/);
    await until(() => /done/.test(s.session.screenText()), 5000, 'the output after the requests');
    assert.equal(s.session.screenText().trim(), 'done');
    // The tab: the last profile is in force, with the tab's own lineHeight from the unsaved request.
    assert.equal(s.session.settingsProfile, `SETTINGS_PATH:${profileFile}`);
    assert.equal(s.session.config().fontSize, 31);
    assert.equal(s.session.config().lineHeight, 2);
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

test('codeGty.programSettings off through a real sidecar: changes are denied, queries answered, sequences ignored', { skip: !BIN ? 'needs the sidecar' : false }, async () => {
  const s = await run({ ...SETTINGS, 'codeGty.programSettings': 'off' }, [
    printfRequest({ v: 1, id: 's1', op: 'set', key: 'size', value: 18 }),
    printfRequest({ v: 1, id: 'p1', op: 'profile', spec: 'Presenter' }),
    printfRequest({ v: 1, id: 'g1', op: 'get', key: 'size' }),
    `\\033]50;#+5\\033\\\\\\033]1337;SetProfile=Presenter\\007\\033]1337;SetColors=selbg=112233\\033\\\\`,
    '\\033]50;?\\007',
  ]);
  try {
    const denied = (id: string) => reply(`{"v":1,"id":"${id}","ok":false,"error":"denied","message":"codeGty.programSettings is \\"off\\": programs cannot change this terminal"}`);
    assert.deepEqual(s.inputs.slice(0, -1), [
      denied('s1'),
      denied('p1'),
      reply('{"v":1,"id":"g1","ok":true,"key":"codeGty.fontSize","short":"size","value":13,"layer":"settings"}'),
      `${ESC}]50;'IosevkaTerm Nerd Font Mono', monospace:size=13${BEL}`,
    ]);
    assert.deepEqual(s.session.settingsOverrides, {});
    assert.equal(s.session.settingsProfile, undefined);
  } finally {
    s.dispose();
  }
});
