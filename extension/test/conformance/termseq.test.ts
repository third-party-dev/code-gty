// The termseq harness (PLAN-osc1337-osc50-control §14.5). termseq.py, from
// the repository root, runs its automated tests in a real sidecar session
// whose host engine answers, exactly as in a tab; the page reports cells of
// 9×18 device pixels at a pixel ratio of 2. Its summary must match
// termseq-expected.json (test id -> PASS, UNSUPPORTED, ...).
//
// Runs only with GTY_TERMSEQ=1: it needs python3 and termseq.py, which the
// Docker test images do not provide.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BIN, ENV, REPO_ROOT, startRealSession, until } from './realSession';

const TERMSEQ = join(REPO_ROOT, 'termseq.py');
const PYTHON = ENV.PATH.split(':')
  .map((d) => join(d, 'python3'))
  .find(existsSync);
const EXPECTED: Record<string, string> = JSON.parse(readFileSync(join(__dirname, 'termseq-expected.json'), 'utf8'));

const skip = process.env.GTY_TERMSEQ !== '1' ? 'set GTY_TERMSEQ=1 to run termseq.py' : !BIN || !PYTHON || !existsSync(TERMSEQ) ? 'needs the sidecar, python3 and termseq.py' : false;

/** termseq's summary from its --log: test id -> result. */
export function parseSummary(log: string): Map<string, { status: string; detail: string }> {
  const lines = log.replace(/\x1b\[[\d;:]*m/g, '').split('\n');
  const start = lines.map((l) => l.trim()).lastIndexOf('summary');
  const out = new Map<string, { status: string; detail: string }>();
  if (start < 0) return out;
  for (const l of lines.slice(start + 1)) {
    const m = /^\s+(PASS|FAIL|UNSUPPORTED|SKIP|ERROR)\s+(\S+)\s*(.*)$/.exec(l);
    if (m) out.set(m[2], { status: m[1], detail: m[3] });
  }
  return out;
}

test('termseq.py in a gty session gives the expected results', { skip, timeout: 120000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gty-termseq-'));
  const logFile = join(dir, 'termseq.log');
  const ids = Object.keys(EXPECTED);
  const s = await startRealSession({
    command: PYTHON!,
    args: ['termseq.py', '-m', 'exec', '-u', '--log', logFile, ...ids],
    cwd: REPO_ROOT,
    env: { ...ENV, TERM_PROGRAM: 'code-gty' },
    create: { name: 'termseq' },
    cols: 120,
    rows: 40,
    metrics: { cellWidth: 9, cellHeight: 18, dpr: 2 },
  });
  try {
    await until(() => s.session.isExited, 100000, 'termseq.py to finish');
    const log = readFileSync(logFile, 'utf8');
    const got = parseSummary(log);
    const table = ids.map((id) => `${id}: ${got.get(id)?.status ?? 'missing'} (expected ${EXPECTED[id]}) ${got.get(id)?.detail ?? ''}`).join('\n');
    for (const id of ids) assert.equal(got.get(id)?.status, EXPECTED[id], `${table}\n\n${log}`);
  } finally {
    s.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
