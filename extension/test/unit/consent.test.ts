// Downloads and OpenURL (PLAN-osc1337-osc50-control §5.5): the parsers, and
// the engine's collection of File= with inline=0.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { consentMode, downloadFileName, formatSize, MAX_OPEN_URL, parseOpenUrl } from '../../src/core/downloads';
import { EngineHost, EngineOptions, HostEngine, MAX_FILE_BYTES } from '../../src/engine/hostEngine';
import { loadVtSync } from '../../vt/loader';
import { parseItermArgs } from '../../src/engine/imageBridge';
import { encodeBase64 } from '../../src/shared/base64';

const mod = new WebAssembly.Module(readFileSync(process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm')));
const ESC = '\x1b';
const ST = `${ESC}\\`;
const OPTS: EngineOptions = { cols: 40, rows: 10, scrollbackLines: 100, colors: {}, cursorStyle: 'block', cursorBlink: false, xtversion: 'x', answerback: '', clipboard: 'write' };
const bytes = (t: string) => new Uint8Array(Buffer.from(t, 'latin1'));

function engine(on: boolean, opts: Partial<EngineOptions> = {}) {
  const files: { name: string | undefined; data: Uint8Array }[] = [];
  const logs: string[] = [];
  const forwarded: string[] = [];
  const host: EngineHost = {
    writePty: () => undefined,
    forward: (d) => forwarded.push(Buffer.from(d).toString('latin1')),
    downloads: () => on,
    download: (f) => void files.push(f),
    log: (m) => void logs.push(m),
    control: () => undefined,
  };
  return { e: new HostEngine(loadVtSync(mod), { ...OPTS, ...opts }, host), files, logs, forwarded };
}

const b64 = (s: string) => encodeBase64(new TextEncoder().encode(s));

test('consentMode: off only when off', () => {
  assert.equal(consentMode('off'), 'off');
  for (const v of ['ask', undefined, 'yes', 3]) assert.equal(consentMode(v), 'ask');
});

test('parseOpenUrl: http(s) only, after the colon, bounded and clean', () => {
  assert.equal(parseOpenUrl(`:${b64('https://example.com/x?y=1#z')}`), 'https://example.com/x?y=1#z');
  assert.equal(parseOpenUrl(`:${b64('HTTP://example.com')}`), 'HTTP://example.com');
  const bad = ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x/', 'mailto:a@b', 'https://', 'https://exa mple.com', 'https://a.com/\u0007', 'https://a.com/\u202e', 'http:/x', ''];
  for (const u of bad) assert.equal(parseOpenUrl(`:${b64(u)}`), undefined, JSON.stringify(u));
  assert.equal(parseOpenUrl(b64('https://example.com')), undefined, 'no leading colon');
  assert.equal(parseOpenUrl(undefined), undefined);
  assert.equal(parseOpenUrl(`:${encodeBase64(Uint8Array.of(0xff, 0xfe))}`), undefined);
  assert.equal(parseOpenUrl(`:${b64('https://a.com/' + 'x'.repeat(MAX_OPEN_URL))}`), undefined);
});

test('downloadFileName and formatSize', () => {
  assert.equal(downloadFileName('../../etc/passwd'), 'passwd');
  assert.equal(downloadFileName('C:\\x\\a.txt'), 'a.txt');
  assert.equal(downloadFileName('a:b*c.txt'), 'a_b_c.txt');
  assert.equal(downloadFileName('.hidden'), 'hidden');
  assert.equal(downloadFileName(undefined), 'download');
  assert.equal(downloadFileName('..'), 'download');
  assert.equal(downloadFileName('nul.txt'), '_nul.txt');
  assert.equal(downloadFileName('x'.repeat(300)).length, 128);
  assert.equal(formatSize(1), '1 byte');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(3 * 1024 * 1024), '3.0 MB');
});

test('parseItermArgs: name is base64 UTF-8; the cap is 16 MiB', () => {
  assert.equal(parseItermArgs(`name=${b64('héllo.txt')};inline=0`).name, 'héllo.txt');
  assert.equal(parseItermArgs('inline=0').name, undefined);
  assert.equal(MAX_FILE_BYTES, 16 * 1024 * 1024);
});

test('engine: File inline=0 is handed over, also split across chunks and with images off', () => {
  for (const images of [true, false]) {
    const { e, files, forwarded } = engine(true, { images });
    const seq = `${ESC}]1337;File=name=${b64('n.txt')};inline=0:${b64('payload')}${ST}after`;
    for (let i = 0; i < seq.length; i += 7) e.push(bytes(seq.slice(i, i + 7)));
    assert.equal(files.length, 1, `images ${images}`);
    assert.equal(files[0].name, 'n.txt');
    assert.equal(Buffer.from(files[0].data).toString(), 'payload');
    assert.ok(forwarded.join('').includes('after'));
    assert.ok(!forwarded.join('').includes('payload'));
    e.dispose();
  }
});

test('engine: multipart inline=0, and off hands over nothing', () => {
  const { e, files } = engine(true);
  e.push(bytes(`${ESC}]1337;MultipartFile=name=${b64('m')};inline=0\x07${ESC}]1337;FilePart=${b64('abc')}\x07${ESC}]1337;FilePart=${b64('def')}\x07${ESC}]1337;FileEnd\x07`));
  assert.equal(files.length, 1);
  assert.equal(Buffer.from(files[0].data).toString(), 'abcdef');
  e.dispose();
  const off = engine(false);
  off.e.push(bytes(`${ESC}]1337;File=inline=0:${b64('x')}${ST}`));
  assert.equal(off.files.length, 0);
  off.e.dispose();
});

test('engine: a file over 16 MB decoded is refused with a log line', () => {
  const { e, files, logs } = engine(true);
  const big = Buffer.alloc(MAX_FILE_BYTES + 1, 1).toString('base64');
  e.push(bytes(`${ESC}]1337;File=inline=0:${big}${ST}`));
  assert.equal(files.length, 0);
  assert.equal(logs.length, 1);
  const ok = Buffer.alloc(MAX_FILE_BYTES, 1).toString('base64');
  e.push(bytes(`${ESC}]1337;File=inline=0:${ok}${ST}`));
  assert.equal(files.length, 1);
  e.dispose();
});
