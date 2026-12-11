// Finds the sidecar binary shipped in the VSIX, restores its executable bit
// (zip packaging can drop it) and verifies the checksum recorded at build
// time before every spawn.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface LocatedBinary {
  path: string;
  verified: boolean;
}

const exe = process.platform === 'win32' ? 'gty-sidecar.exe' : 'gty-sidecar';

export function locateSidecar(extensionPath: string, override?: string | null): LocatedBinary {
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`codeGty.sidecarPath does not exist: ${override}`);
    return { path: override, verified: false };
  }
  const shipped = path.join(extensionPath, 'bin', exe);
  if (fs.existsSync(shipped)) {
    ensureExecutable(shipped);
    verifyChecksum(shipped, path.join(extensionPath, 'bin', `${exe}.sha256`));
    return { path: shipped, verified: true };
  }
  // Development checkout: use a locally built sidecar.
  for (const profile of ['release', 'debug']) {
    const dev = path.join(extensionPath, '..', 'sidecar', 'target', profile, exe);
    if (fs.existsSync(dev)) return { path: dev, verified: false };
  }
  throw new Error(`No sidecar binary for ${process.platform}-${process.arch} in this package. Install the platform-specific build of code-gty.`);
}

function ensureExecutable(file: string): void {
  if (process.platform === 'win32') return;
  const mode = fs.statSync(file).mode;
  if ((mode & 0o111) !== 0o111) fs.chmodSync(file, mode | 0o755);
}

export function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function verifyChecksum(file: string, sumFile: string): void {
  let expected: string;
  try {
    expected = fs.readFileSync(sumFile, 'utf8').trim().split(/\s+/)[0].toLowerCase();
  } catch {
    throw new Error(`Missing checksum file ${sumFile}; refusing to run an unverified sidecar.`);
  }
  const actual = sha256File(file);
  if (actual !== expected) {
    throw new Error(`Sidecar checksum mismatch (expected ${expected}, got ${actual}); refusing to run it.`);
  }
}

// ---- the `gty` command in VS Code's terminals (PLAN-osc1337-osc50-control §8.4) ----

/** A file the shim directory holds. */
export interface Shim {
  name: string;
  text: string;
  executable: boolean;
}

/** The shell's single quotes: `'…'`, with `'` written `'\''`. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The `gty` shims for a sidecar: `gty` (POSIX sh), and `gty.cmd` on Windows.
 * Both run `<sidecar> ctl <words…>`; the sidecar answers only the control
 * words and says what it is for anything else.
 */
export function cliShims(sidecar: string, platform: string = process.platform): Shim[] {
  const shims: Shim[] = [
    { name: 'gty', text: `#!/bin/sh\n# code-gty: the terminal control command (gty font, set, get, unset, profile).\nexec ${shQuote(sidecar)} ctl "$@"\n`, executable: true },
  ];
  if (platform === 'win32') {
    // cmd.exe: `%` doubled so a path keeps it; the exit code is the sidecar's.
    shims.push({ name: 'gty.cmd', text: `@"${sidecar.replace(/%/g, '%%')}" ctl %*\r\n`, executable: false });
  }
  return shims;
}

/**
 * Writes the shims into `dir` (created if needed), rewriting only what
 * changed. Returns `dir`; throws if it cannot be written.
 */
export function writeCliShims(dir: string, sidecar: string, platform: string = process.platform): string {
  fs.mkdirSync(dir, { recursive: true });
  for (const shim of cliShims(sidecar, platform)) {
    const file = path.join(dir, shim.name);
    let current: string | undefined;
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch {
      current = undefined;
    }
    if (current !== shim.text) {
      // A new file renamed over the old one: a shell running the old one is not disturbed.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, shim.text, { mode: shim.executable ? 0o755 : 0o644 });
      fs.renameSync(tmp, file);
    }
    if (shim.executable && platform !== 'win32') ensureExecutable(file);
  }
  return dir;
}

/** Where the shims go: `cli/` next to the sidecar binary. */
export function cliDirFor(sidecar: string): string {
  return path.join(path.dirname(sidecar), 'cli');
}
