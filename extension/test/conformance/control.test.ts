// OSC 1337 and OSC 50 replies through a real sidecar (PLAN-osc1337-osc50-control
// §5.1, §5.7 query, §11 step 2): a shell prints each request, and the
// session's host engine answers on the PTY, byte for byte, in order, before
// the DA1 that follows.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { BIN, startRealSession, until } from './realSession';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const b64 = (t: string) => Buffer.from(t, 'utf8').toString('base64');

test('OSC 1337 and OSC 50 queries are answered by the session on the PTY', { skip: !BIN ? 'needs the sidecar' : false }, async () => {
  // printf in sh: `\033` is ESC, `\\` a backslash, `\007` BEL.
  const requests = [
    String.raw`\033]1337;ReportCellSize\033\\`,
    String.raw`\033]1337;ReportCellSize\007`,
    String.raw`\033]1337;Capabilities\033\\`,
    String.raw`\033]1337;UnicodeVersion=8\033\\`,
    String.raw`\033]1337;ShellIntegrationVersion=13;shell=sh\007`,
    `\\033]1337;ReportVariable=${b64('session.name')}\\033\\\\`,
    `\\033]1337;ReportVariable=${b64('path')}\\007`,
    `\\033]1337;ReportVariable=${b64('session.columns')}\\033\\\\`,
    `\\033]1337;ReportVariable=${b64('profileName')}\\033\\\\`,
    String.raw`\033]50;?\007`,
    String.raw`\033]50;#+1\033\\`,
    String.raw`\033]1337;SetMark\033\\`,
    String.raw`\033[c`,
  ];
  const script = `stty -echo; printf '${requests.join('')}'; printf 'done\\n'; sleep 10`;
  const s = await startRealSession({
    command: '/bin/sh',
    args: ['-c', script],
    cwd: tmpdir(),
    create: { name: 'replies' },
    settings: { 'codeGty.notifications': 'off', 'codeGty.fontFamily': 'Mono, monospace', 'codeGty.fontSize': 13 },
    cols: 90,
    rows: 30,
    metrics: { cellWidth: 18, cellHeight: 36, dpr: 2 },
  });
  try {
    await until(() => s.inputs.some((i) => /^\x1b\[\?/.test(i)), 15000, 'the DA1 reply');
    assert.deepEqual(s.inputs.slice(0, -1), [
      `${ESC}]1337;ReportCellSize=18.00;9.00;2.0${ST}`,
      `${ESC}]1337;ReportCellSize=18.00;9.00;2.0${BEL}`,
      `${ESC}]1337;Capabilities=T3CwLrMSc7UBFGsGoSyHSxP${ST}`,
      `${ESC}]1337;ReportVariable=${b64('replies')}${ST}`,
      `${ESC}]1337;ReportVariable=${b64(tmpdir())}${BEL}`,
      `${ESC}]1337;ReportVariable=${b64('90')}${ST}`,
      `${ESC}]1337;ReportVariable=${ST}`,
      `${ESC}]50;Mono, monospace:size=13${BEL}`,
    ]);
    assert.match(s.inputs[s.inputs.length - 1], /^\x1b\[\?62;4;22;52c$/);
    await until(() => /done/.test(s.session.screenText()), 5000, 'the output after the requests');
    // Nothing of the consumed sequences is left on the screen.
    assert.equal(s.session.screenText().trim(), 'done');
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});
