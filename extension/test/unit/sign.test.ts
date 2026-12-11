// Signed saves, the pieces (PLAN-osc1337-osc50-control §9.1): canonical JSON
// (the same bytes the Rust CLI signs: sidecar/src/native/ctl.rs
// canonical_json_matches_the_terminal uses these vectors), the MAC input, the
// portable SHA-256/HMAC against Node's, and the per-tab challenge store.

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  CHALLENGE_TTL_MS,
  ChallengeStore,
  canonicalJson,
  hmacImplementation,
  hmacSha256,
  hmacSha256Portable,
  macMatches,
  macMessage,
  MAX_CHALLENGES,
  newToken,
  readProof,
  sameBytes,
  sameText,
  sha256,
  TOKEN_PATTERN,
} from '../../src/core/sign';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const utf8 = (s: string) => new TextEncoder().encode(s);

/** The vectors shared with the Rust CLI: the JSON text as sent, and its canonical form. */
const VECTORS: [string, string][] = [
  ['{"v":1,"id":"gty-0011223344556677","op":"set","key":"lineHeight","value":1.2,"persist":true}', '{"id":"gty-0011223344556677","key":"lineHeight","op":"set","persist":true,"v":1,"value":1.2}'],
  [
    '{"z":[3,1e21,1e-7,0.1,-0,100000000000000000000,5e-324,1.5,100,0.000001,1e-6,123e-20,-2.5e-8],"a":{"\\u00e9":"\\u0001\\n\\"\\\\/\\u2713 \\u2028\\u007f","b":null,"B":false,"\\ud83d\\ude00":true,"\\uff5a":1,"":[]}}',
    '{"a":{"":[],"B":false,"b":null,"é":"\\u0001\\n\\"\\\\/✓ \u2028\u007f","ｚ":1,"😀":true},"z":[3,1e+21,1e-7,0.1,0,100000000000000000000,5e-324,1.5,100,0.000001,0.000001,1.23e-18,-2.5e-8]}',
  ],
  [
    `{"v":1,"id":"x","op":"font","family":"'JetBrainsMono Nerd Font Mono', monospace","size":14,"persist":"user","proof":{"kind":"local","challenge":"c","mac":"m"}}`,
    `{"family":"'JetBrainsMono Nerd Font Mono', monospace","id":"x","op":"font","persist":"user","proof":{"challenge":"c","kind":"local","mac":"m"},"size":14,"v":1}`,
  ],
];

test('canonical JSON: keys by code point at every level, numbers and strings as JSON.stringify writes them; the same bytes as the CLI', () => {
  for (const [text, want] of VECTORS) assert.equal(canonicalJson(JSON.parse(text)), want, text);
  // Code points, not UTF-16 units: U+FF5A sorts before U+1F600 although its unit is larger than the surrogate's.
  assert.equal(canonicalJson({ '😀': 1, 'ｚ': 2 }), '{"ｚ":2,"😀":1}');
  // Only what JSON.parse can give: anything else is not signed at all.
  assert.throws(() => canonicalJson({ a: undefined }), /not JSON/);
});

test('the MAC input: the domain, the kind, the challenge, the request without its proof; the MAC the CLI computes', async () => {
  const req = JSON.parse(VECTORS[2][0]);
  const msg = macMessage('token', 'AAECAwQFBgcICQoLDA0ODw==', req);
  assert.equal(msg, `gty-ctl-v1\ntoken\nAAECAwQFBgcICQoLDA0ODw==\n{"family":"'JetBrainsMono Nerd Font Mono', monospace","id":"x","op":"font","persist":"user","size":14,"v":1}`);
  // The request itself is not changed.
  assert.ok('proof' in req);
  const key = utf8('00112233445566778899aabbccddeeff');
  const mac = '3HTZLbCmqwWL5PceDXEbaFWOfHn67j/5T6xx/AtT8Do=';
  assert.equal(createHmac('sha256', key).update(msg, 'utf8').digest('base64'), mac);
  assert.equal(Buffer.from(hmacSha256Portable(key, utf8(msg))).toString('base64'), mac);
  assert.equal(Buffer.from(await hmacSha256(key, utf8(msg))).toString('base64'), mac);
  assert.equal(await macMatches(key, msg, mac), true);
  assert.equal(await macMatches(key, `${msg} `, mac), false);
  assert.equal(await macMatches(key, msg, mac.replace('3', '4')), false);
  assert.equal(await macMatches(key, msg, mac.slice(0, -1)), false);
  assert.equal(await macMatches(key, msg, ''), false);
  assert.equal(await macMatches(utf8('00112233445566778899aabbccddeefF'), msg, mac), false);
  // Node 18+ has Web Crypto; the page uses it when it is there (§14.6: the fallback otherwise).
  assert.equal(hmacImplementation(), 'webcrypto');
});

test('the portable SHA-256 and HMAC agree with Node at every length around the block boundaries', () => {
  for (let n = 0; n <= 200; n++) {
    const data = Uint8Array.from({ length: n }, (_, i) => (i * 31 + n) & 0xff);
    assert.equal(hex(sha256(data)), createHash('sha256').update(data).digest('hex'), `length ${n}`);
  }
  const big = Uint8Array.from({ length: 1 << 20 }, (_, i) => (i * 7) & 0xff);
  assert.equal(hex(sha256(big)), createHash('sha256').update(big).digest('hex'));
  for (const k of [0, 1, 32, 63, 64, 65, 200]) {
    const key = Uint8Array.from({ length: k }, (_, i) => 255 - i);
    for (const m of [0, 1, 55, 56, 64, 300]) {
      const msg = Uint8Array.from({ length: m }, (_, i) => i & 0xff);
      assert.equal(hex(hmacSha256Portable(key, msg)), createHmac('sha256', key).update(msg).digest('hex'), `key ${k}, message ${m}`);
    }
  }
  // RFC 4231 test case 2.
  assert.equal(hex(hmacSha256Portable(utf8('Jefe'), utf8('what do ya want for nothing?'))), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
});

test('proofs: kind local or token, a challenge and a mac, both strings of bounded length', () => {
  assert.equal(readProof(undefined), undefined);
  assert.deepEqual(readProof({ kind: 'local', challenge: 'c', mac: 'm', extra: 1 }), { kind: 'local', challenge: 'c', mac: 'm' });
  assert.deepEqual(readProof({ kind: 'token', challenge: 'c', mac: 'm' }), { kind: 'token', challenge: 'c', mac: 'm' });
  for (const bad of [null, 1, 'x', [], {}, { kind: 'ssh', challenge: 'c', mac: 'm' }, { kind: 'local', challenge: 1, mac: 'm' }, { kind: 'local', challenge: 'c' }, { kind: 'local', challenge: 'c'.repeat(65), mac: 'm' }, { kind: 'local', challenge: 'c', mac: 'm'.repeat(129) }]) {
    assert.equal(readProof(bad), 'malformed', JSON.stringify(bad));
  }
});

test('equal-time comparison, and tokens', () => {
  assert.equal(sameBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true);
  assert.equal(sameBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 0])), false);
  assert.equal(sameBytes(new Uint8Array([]), new Uint8Array([0])), false);
  assert.equal(sameText('abc', 'abc'), true);
  assert.equal(sameText('abc', 'abd'), false);
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const t = newToken();
    assert.match(t, TOKEN_PATTERN);
    seen.add(t);
  }
  assert.equal(seen.size, 50);
});

test('challenges: used once, valid or not; 10 s; at most 8; one tab cannot use another tab\'s', () => {
  let now = 1000;
  const clock = () => now;
  const a = new ChallengeStore(clock);
  const b = new ChallengeStore(clock);
  try {
    const c1 = a.issue();
    assert.equal(Buffer.from(c1, 'base64').length, 16);
    assert.equal(a.take(c1), 'ok');
    assert.equal(a.take(c1), 'usedChallenge');
    assert.equal(a.take('AAAAAAAAAAAAAAAAAAAAAA=='), 'unknownChallenge');
    assert.equal(a.take(''), 'unknownChallenge');

    // Expiry: good at 10 s, not after; an expired one is gone after it is named.
    const c2 = a.issue();
    now += CHALLENGE_TTL_MS;
    assert.equal(a.take(c2), 'ok');
    const c3 = a.issue();
    now += CHALLENGE_TTL_MS + 1;
    assert.equal(a.take(c3), 'expiredChallenge');
    assert.equal(a.take(c3), 'expiredChallenge');
    // Expired ones are pruned as new ones are made.
    const c4 = a.issue();
    now += CHALLENGE_TTL_MS + 1;
    assert.equal(a.outstanding, 0);
    assert.equal(a.take(c4), 'expiredChallenge');

    // Another tab's: refused here, and used up there.
    const c5 = a.issue();
    assert.equal(b.take(c5), 'otherTab');
    assert.equal(a.take(c5), 'usedChallenge');
    assert.equal(b.take(c5), 'unknownChallenge');

    // At most 8 outstanding: a ninth pushes the oldest out.
    const many = Array.from({ length: MAX_CHALLENGES + 1 }, () => a.issue());
    assert.equal(a.outstanding, MAX_CHALLENGES);
    assert.equal(a.take(many[0]), 'unknownChallenge');
    for (const c of many.slice(1)) assert.equal(a.take(c), 'ok');
    assert.equal(a.outstanding, 0);

    // A closed tab's challenges are gone.
    const c6 = a.issue();
    a.dispose();
    assert.equal(b.take(c6), 'unknownChallenge');
  } finally {
    a.dispose();
    b.dispose();
  }
});
