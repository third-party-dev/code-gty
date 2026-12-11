// Reading a settings profile file on the machine the terminal runs on
// (PLAN-osc1337-osc50-control §6.2, §9): an absolute path, a regular file,
// at most 1 MiB. No `vscode` import, so it can be tested alone.

import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolutePath, MAX_PROFILE_BYTES } from './core/control';

/** The file's text, or throws why it was refused. A FIFO or device is never opened. */
export async function readTextFile(path: string): Promise<string> {
  if (!isAbsolutePath(path)) throw new Error('the path is not absolute');
  if (!(await fs.stat(path)).isFile()) throw new Error('not a regular file');
  // Non-blocking, in case the file was swapped for a FIFO since the check.
  const fh = await fs.open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > MAX_PROFILE_BYTES) throw new Error('larger than 1 MiB');
    // One byte more than the limit shows a file that grew meanwhile.
    const buf = Buffer.alloc(MAX_PROFILE_BYTES + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (!bytesRead) break;
      n += bytesRead;
      if (n > MAX_PROFILE_BYTES) throw new Error('larger than 1 MiB');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n));
  } finally {
    await fh.close();
  }
}
