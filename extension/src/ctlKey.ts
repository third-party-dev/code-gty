// The local secret for signed saves (PLAN-osc1337-osc50-control §9.1):
// `ctl-v1.key`, 32 random bytes in the daemon's per-user directory (0700),
// the file 0600 and created with O_EXCL by whichever starts first: the
// daemon, the native app, or this extension host. The `gty` CLI reads it to
// sign; only the host's machine checks those MACs, here with Node's crypto.
// vscode-free, so the conformance tests use it as the extension does.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const KEY_FILE = 'ctl-v1.key';
export const KEY_BYTES = 32;

/** Creates `<dir>/ctl-v1.key` if there is none; an existing one is kept (whoever made it first wins). */
export function ensureLocalKey(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, KEY_FILE);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw e;
  }
  try {
    fs.writeSync(fd, crypto.randomBytes(KEY_BYTES));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The secret, if `<dir>/ctl-v1.key` is a regular file of 32 bytes that this user owns. */
export function readLocalKey(dir: string): Buffer | undefined {
  const file = path.join(dir, KEY_FILE);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size !== KEY_BYTES) return undefined;
    if (process.getuid && st.uid !== process.getuid()) return undefined;
    const key = fs.readFileSync(file);
    return key.length === KEY_BYTES ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `mac` (base64) is HMAC-SHA256(secret, message), compared in equal
 * time; undefined when there is no usable secret in `dir`.
 */
export function verifyLocalMac(dir: string, message: string, mac: string): boolean | undefined {
  const key = readLocalKey(dir);
  if (!key) return undefined;
  const want = Buffer.from(crypto.createHmac('sha256', key).update(message, 'utf8').digest('base64'));
  const got = Buffer.from(mac);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
