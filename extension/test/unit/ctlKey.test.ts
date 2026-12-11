// The local secret (PLAN-osc1337-osc50-control §9.1): `ctl-v1.key`, made once
// with O_EXCL, 0600 in a 0700 directory, used only when this user owns it.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { chmodSync, chownSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureLocalKey, KEY_BYTES, KEY_FILE, readLocalKey, verifyLocalMac } from '../../src/ctlKey';

const unix = process.platform !== 'win32';

test('the key is made once: 32 random bytes, 0600, in a 0700 directory; whoever is first wins', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gty-ctlkey-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'code-gty');
  ensureLocalKey(dir);
  const file = join(dir, KEY_FILE);
  const key = readFileSync(file);
  assert.equal(key.length, KEY_BYTES);
  if (unix) {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  }
  // Again (another process starting): the key is kept.
  ensureLocalKey(dir);
  assert.deepEqual(readFileSync(file), key);
  assert.deepEqual(readLocalKey(dir), key);
  // Another directory, another key.
  const other = join(root, 'other');
  ensureLocalKey(other);
  assert.notDeepEqual(readLocalKey(other), key);
});

test('the key is used only if it is a regular file of 32 bytes this user owns', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gty-ctlkey-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(readLocalKey(join(root, 'none')), undefined);
  const short = join(root, 'short');
  ensureLocalKey(short);
  writeFileSync(join(short, KEY_FILE), Buffer.alloc(31));
  assert.equal(readLocalKey(short), undefined);
  if (unix) {
    const link = join(root, 'link');
    ensureLocalKey(join(root, 'real'));
    ensureLocalKey(link);
    rmSync(join(link, KEY_FILE));
    symlinkSync(join(root, 'real', KEY_FILE), join(link, KEY_FILE));
    assert.equal(readLocalKey(link), undefined);
    // Someone else's: only root can make one here.
    if (process.getuid?.() === 0) {
      const theirs = join(root, 'theirs');
      ensureLocalKey(theirs);
      chownSync(join(theirs, KEY_FILE), 65534, 65534);
      chmodSync(join(theirs, KEY_FILE), 0o644);
      assert.equal(readLocalKey(theirs), undefined);
    }
  }
});

test('verifyLocalMac: HMAC-SHA256 of the message with the key, in base64; undefined with no key', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gty-ctlkey-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(verifyLocalMac(dir, 'm', 'x'), undefined);
  ensureLocalKey(dir);
  const key = readLocalKey(dir)!;
  const mac = createHmac('sha256', key).update('gty-ctl-v1\nlocal\nc\n{}', 'utf8').digest('base64');
  assert.equal(verifyLocalMac(dir, 'gty-ctl-v1\nlocal\nc\n{}', mac), true);
  assert.equal(verifyLocalMac(dir, 'gty-ctl-v1\nlocal\nc\n{} ', mac), false);
  assert.equal(verifyLocalMac(dir, 'gty-ctl-v1\nlocal\nc\n{}', mac.slice(1)), false);
  assert.equal(verifyLocalMac(dir, 'gty-ctl-v1\nlocal\nc\n{}', ''), false);
});
