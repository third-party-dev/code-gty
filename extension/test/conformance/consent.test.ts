// Downloads and OpenURL (PLAN-osc1337-osc50-control §5.5, §11 step 8) on a
// real sidecar: a shell prints the sequences; the message shown, the file
// handed to the platform and the link opened are checked.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { encodeBase64 } from '../../src/shared/base64';
import { BIN, RealSession, startRealSession, until } from './realSession';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const skip = !BIN ? 'needs the sidecar' : false;
const pf = (s: string) => s.replaceAll('\\', '\\\\').replaceAll(ESC, '\\033').replaceAll("'", `'\\''`);
const o1337 = (body: string) => `${ESC}]1337;${body}${ST}`;
const b64 = (s: string) => encodeBase64(new TextEncoder().encode(s));

async function run(sequences: string[], settings: Record<string, unknown>, press: string | undefined, saved?: { name: string; bytes: Uint8Array }[]): Promise<RealSession> {
  const script = `stty -echo; printf '${sequences.map(pf).join('')}'; printf 'done\\n'; sleep 10`;
  const s = await startRealSession({ command: '/bin/sh', args: ['-c', script], cwd: tmpdir(), settings, press, saved, metrics: { cellWidth: 9, cellHeight: 18, dpr: 1 } });
  await until(() => /done/.test(s.session.screenText()), 15000, 'the output');
  return s;
}

test('File inline=0: asks, then Save… hands the bytes to the platform', { skip }, async () => {
  const saved: { name: string; bytes: Uint8Array }[] = [];
  const s = await run([o1337(`File=name=${b64('../a b.txt')};size=5;inline=0:${b64('hello')}`)], {}, 'Save\u2026', saved);
  try {
    await until(() => saved.length === 1, 5000, 'the save');
    assert.equal(saved[0].name, 'a b.txt');
    assert.equal(Buffer.from(saved[0].bytes).toString(), 'hello');
    assert.match(s.messages[0], /offers the file "a b\.txt" \(5 bytes\)/);
    assert.equal(s.session.screenText().trim(), 'done');
  } finally {
    s.dispose();
  }
});

test('File inline=0, multipart: the same; dismissing saves nothing; images off still asks', { skip }, async () => {
  const saved: { name: string; bytes: Uint8Array }[] = [];
  const parts = [o1337(`MultipartFile=name=${b64('m.bin')};inline=0`), o1337(`FilePart=${b64('abc')}`), o1337(`FilePart=${b64('def')}`), o1337('FileEnd')];
  const s = await run(parts, { 'codeGty.images': false }, 'Save\u2026', saved);
  try {
    await until(() => saved.length === 1, 5000, 'the save');
    assert.equal(Buffer.from(saved[0].bytes).toString(), 'abcdef');
  } finally {
    s.dispose();
  }
  const none: { name: string; bytes: Uint8Array }[] = [];
  const t = await run([o1337(`File=name=${b64('x')};inline=0:${b64('x')}`)], {}, undefined, none);
  try {
    await until(() => t.messages.length === 1, 5000, 'the message');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(none.length, 0);
  } finally {
    t.dispose();
  }
});

test('downloads off: nothing is shown or saved; programSettings off does not change that', { skip }, async () => {
  const saved: { name: string; bytes: Uint8Array }[] = [];
  const s = await run([o1337(`File=name=${b64('x')};inline=0:${b64('x')}`)], { 'codeGty.downloads': 'off' }, 'Save\u2026', saved);
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(s.messages, []);
    assert.equal(saved.length, 0);
    assert.equal(s.session.screenText().trim(), 'done');
  } finally {
    s.dispose();
  }
  // programSettings "off" does not govern downloads (D-8-1): still asks.
  const t = await run([o1337(`File=name=${b64('x')};inline=0:${b64('x')}`)], { 'codeGty.programSettings': 'off' }, 'Save\u2026', saved);
  try {
    await until(() => saved.length === 1, 5000, 'the save');
  } finally {
    t.dispose();
  }
});

test('OpenURL: asks showing the URL, Open opens it; off, non-http and dismissed do not', { skip }, async () => {
  const s = await run([o1337(`OpenURL=:${b64('https://example.com/a?b=1')}`)], {}, 'Open');
  try {
    await until(() => s.links.length === 1, 5000, 'the link');
    assert.deepEqual(s.links[0], { kind: 'url', text: 'https://example.com/a?b=1' });
    assert.match(s.messages[0], /https:\/\/example\.com\/a\?b=1/);
  } finally {
    s.dispose();
  }
  const t = await run([o1337(`OpenURL=:${b64('file:///etc/passwd')}`), o1337(`OpenURL=:${b64('javascript:alert(1)')}`)], {}, 'Open');
  const u = await run([o1337(`OpenURL=:${b64('https://example.com/')}`)], { 'codeGty.openUrl': 'off' }, 'Open');
  const v = await run([o1337(`OpenURL=:${b64('https://example.com/')}`)], {}, undefined);
  try {
    await new Promise((r) => setTimeout(r, 300));
    for (const x of [t, u, v]) assert.deepEqual(x.links, []);
    assert.deepEqual(t.messages, []);
    assert.deepEqual(u.messages, []);
    assert.equal(v.messages.length, 1);
  } finally {
    t.dispose();
    u.dispose();
    v.dispose();
  }
});
