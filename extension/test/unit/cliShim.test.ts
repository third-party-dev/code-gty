// The `gty` command in VS Code's terminals (PLAN-osc1337-osc50-control §8.4):
// the shims written next to the sidecar, and their directory appended to PATH.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendPath, buildEnvironment, EnvMap } from '../../src/env';
import { cliDirFor, cliShims, writeCliShims } from '../../src/sidecarBinary';

test('cliShims: a sh script everywhere, and a .cmd on Windows, both running `<sidecar> ctl`', () => {
  assert.deepEqual(cliShims('/opt/ext/bin/gty-sidecar', 'linux'), [
    {
      name: 'gty',
      text: "#!/bin/sh\n# code-gty: the terminal control command (gty font, set, get, unset, profile).\nexec '/opt/ext/bin/gty-sidecar' ctl \"$@\"\n",
      executable: true,
    },
  ]);
  // A quote in the path stays one argument.
  assert.match(cliShims("/home/o'neil/bin/gty-sidecar", 'darwin')[0].text, /exec '\/home\/o'\\''neil\/bin\/gty-sidecar' ctl "\$@"/);
  const win = cliShims('C:\\Users\\a%b\\ext\\bin\\gty-sidecar.exe', 'win32');
  assert.deepEqual(
    win.map((s) => s.name),
    ['gty', 'gty.cmd'],
  );
  assert.equal(win[1].text, '@"C:\\Users\\a%%b\\ext\\bin\\gty-sidecar.exe" ctl %*\r\n');
  assert.equal(cliDirFor('/opt/ext/bin/gty-sidecar'), join('/opt/ext/bin', 'cli'));
});

test('writeCliShims writes the shims, executable, and rewrites only what changed', { skip: process.platform === 'win32' ? 'POSIX modes' : false }, () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'gty-cli-'));
  try {
    const dir = join(root, 'bin', 'cli');
    assert.equal(writeCliShims(dir, '/x/gty-sidecar', 'linux'), dir);
    const file = join(dir, 'gty');
    assert.equal(fs.readFileSync(file, 'utf8'), cliShims('/x/gty-sidecar', 'linux')[0].text);
    assert.equal(fs.statSync(file).mode & 0o777, 0o755);
    assert.deepEqual(fs.readdirSync(dir), ['gty']);
    // Unchanged: the same file is kept.
    const ino = fs.statSync(file).ino;
    writeCliShims(dir, '/x/gty-sidecar', 'linux');
    assert.equal(fs.statSync(file).ino, ino);
    // Another sidecar: rewritten.
    writeCliShims(dir, '/y/gty-sidecar', 'linux');
    assert.match(fs.readFileSync(file, 'utf8'), /exec '\/y\/gty-sidecar' ctl/);
    assert.deepEqual(fs.readdirSync(dir), ['gty']);
    // A directory that cannot be written: an error for the caller.
    fs.writeFileSync(join(root, 'file'), '');
    assert.throws(() => writeCliShims(join(root, 'file', 'cli'), '/x/gty-sidecar', 'linux'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the shim runs the sidecar with ctl and every argument', { skip: process.platform === 'win32' ? 'POSIX sh' : false }, () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'gty-cli-'));
  try {
    // A stand-in sidecar that prints its arguments, one per line.
    const fake = join(root, "side car's");
    fs.writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do printf "[%s]\\n" "$a"; done\n', { mode: 0o755 });
    const dir = writeCliShims(join(root, 'cli'), fake, 'linux');
    const out = execFileSync(join(dir, 'gty'), ['font', 'JetBrains Mono', '--size', '14'], { encoding: 'utf8' });
    assert.equal(out, '[ctl]\n[font]\n[JetBrains Mono]\n[--size]\n[14]\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('appendPath adds the directory at the end, once', () => {
  const env: EnvMap = { PATH: '/usr/bin:/bin' };
  appendPath(env, '/ext/cli', false);
  assert.equal(env.PATH, '/usr/bin:/bin:/ext/cli');
  appendPath(env, '/ext/cli', false);
  assert.equal(env.PATH, '/usr/bin:/bin:/ext/cli');
  const trailing: EnvMap = { PATH: '/bin:' };
  appendPath(trailing, '/ext/cli', false);
  assert.equal(trailing.PATH, '/bin:/ext/cli');
  const none: EnvMap = {};
  appendPath(none, '/ext/cli', false);
  assert.equal(none.PATH, '/ext/cli');
  // Windows: `Path` keeps its spelling, `;` separates, and case does not matter.
  const win: EnvMap = { Path: 'C:\\Windows;C:\\EXT\\CLI' };
  appendPath(win, 'c:\\ext\\cli', true);
  assert.deepEqual(win, { Path: 'C:\\Windows;C:\\EXT\\CLI' });
  appendPath(win, 'D:\\gty', true);
  assert.deepEqual(win, { Path: 'C:\\Windows;C:\\EXT\\CLI;D:\\gty' });
});

test('buildEnvironment appends the gty directory after the patches, so an installed gty wins', () => {
  const base = {
    hostEnv: { PATH: '/bin', HOME: '/h' },
    platform: 'linux',
    inheritEnv: true,
    term: 'xterm-256color',
    vscodeVersion: '1.99.0',
    detectLocale: 'off',
    uiLanguage: 'en',
    patches: [{ PATH: '${env:PATH}:/opt/gty/bin' }],
    vars: { userHome: '/h', pathSeparator: '/' },
  };
  assert.equal(buildEnvironment({ ...base, cliDir: '/ext/bin/cli' }).PATH, '/bin:/opt/gty/bin:/ext/bin/cli');
  // Off (codeGty.cli false, or no shim): PATH as before.
  assert.equal(buildEnvironment(base).PATH, '/bin:/opt/gty/bin');
});
