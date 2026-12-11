// Signed saves (PLAN-osc1337-osc50-control §9.1): the per-tab challenges, the
// session token, canonical JSON, and HMAC-SHA256 for token MACs. Shared by
// the extension host and the native page, so no Node or `vscode` imports:
// HMAC uses Web Crypto when the page has it (`crypto.subtle` needs a secure
// context) and a small SHA-256 here when not. The local secret is never
// here: the host's machine checks those MACs (Platform.verifyLocalMac).
//
// The signed message is exactly
//   "gty-ctl-v1\n" + kind + "\n" + challenge + "\n" + canonicalJson(request without proof)
// and sidecar/src/native/ctl.rs builds the same bytes.

import { encodeBase64 } from '../shared/base64';

/** Names the channel and its version in every MAC, so no other `Gty.*` channel accepts it. */
export const MAC_DOMAIN = 'gty-ctl-v1';
/** How long a challenge lives, by the tab's own timer (no clocks are compared). */
export const CHALLENGE_TTL_MS = 10_000;
/** Outstanding challenges per tab; a new one past this drops the oldest. */
export const MAX_CHALLENGES = 8;
export const CHALLENGE_BYTES = 16;
/** The session token: 128 random bits, as 32 lowercase hex digits (`GTY_CTL_TOKEN`). */
export const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

export type ProofKind = 'local' | 'token';
export interface Proof {
  kind: ProofKind;
  challenge: string;
  mac: string;
}

/**
 * Why a save was not trusted (the reply's `reason`, §7): no proof; a
 * challenge this tab never issued (or dropped), one already used, one
 * expired, one another tab issued; or a MAC that does not match. `noLocalSecret`
 * and `noToken`: the terminal has nothing to check that kind of proof with.
 */
export type ProofRefusal = 'notSigned' | 'unknownChallenge' | 'usedChallenge' | 'expiredChallenge' | 'otherTab' | 'wrongMac' | 'noLocalSecret' | 'noToken';

/** The human text after "applied to this tab; not saved: " for each reason. */
export const REFUSAL_TEXT: Record<ProofRefusal, string> = {
  notSigned: 'not signed locally and no GTY_CTL_TOKEN',
  unknownChallenge: 'the challenge is unknown to this tab',
  usedChallenge: 'the challenge was already used',
  expiredChallenge: 'the challenge expired',
  otherTab: 'the challenge is from another tab',
  wrongMac: 'the signature does not match',
  noLocalSecret: "there is no local secret on the terminal's machine",
  noToken: 'this terminal has no GTY_CTL_TOKEN',
};

// ---- canonical JSON -------------------------------------------------------------

/** Orders strings by Unicode code point (as UTF-8 bytes compare), not UTF-16 units. */
function byCodePoint(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; ) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(i)!;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * Canonical JSON (the same in ctl.rs): object keys sorted by code point, no
 * whitespace, strings as `JSON.stringify` writes them, numbers as
 * ECMAScript's Number-to-String. Throws on what JSON cannot hold.
 */
export function canonicalJson(v: unknown): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(v)) throw new Error('not a JSON number');
      return String(v);
    case 'string':
      return JSON.stringify(v);
    case 'object':
      if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
      return `{${Object.keys(v as object)
        .sort(byCodePoint)
        .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
        .join(',')}}`;
    default:
      throw new Error(`not JSON: ${typeof v}`);
  }
}

/** The bytes a proof's MAC covers: the domain, kind, challenge, and the request without its proof. */
export function macMessage(kind: ProofKind, challenge: string, request: Record<string, unknown>): string {
  const rest: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(request)) if (k !== 'proof') rest[k] = val;
  return `${MAC_DOMAIN}\n${kind}\n${challenge}\n${canonicalJson(rest)}`;
}

/** A request's `proof`: absent, malformed, or one to check. */
export function readProof(p: unknown): Proof | 'malformed' | undefined {
  if (p === undefined) return undefined;
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return 'malformed';
  const { kind, challenge, mac } = p as Record<string, unknown>;
  if ((kind !== 'local' && kind !== 'token') || typeof challenge !== 'string' || typeof mac !== 'string' || challenge.length > 64 || mac.length > 128) return 'malformed';
  return { kind, challenge, mac };
}

// ---- equal-time comparison and randomness ---------------------------------------

/** Compares in time that depends only on the lengths. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function sameText(a: string, b: string): boolean {
  const e = new TextEncoder();
  return sameBytes(e.encode(a), e.encode(b));
}

interface WebCrypto {
  getRandomValues<T extends ArrayBufferView>(a: T): T;
  subtle?: {
    importKey(format: 'raw', key: Uint8Array, alg: { name: 'HMAC'; hash: 'SHA-256' }, extractable: boolean, uses: string[]): Promise<unknown>;
    sign(alg: 'HMAC', key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
  };
}
const webCrypto = (): WebCrypto | undefined => (globalThis as { crypto?: WebCrypto }).crypto;

export function randomBytes(n: number): Uint8Array {
  const c = webCrypto();
  if (!c?.getRandomValues) throw new Error('no secure random number generator');
  return c.getRandomValues(new Uint8Array(n));
}

/** A new session token (`GTY_CTL_TOKEN`): 128 random bits as hex. */
export function newToken(): string {
  return [...randomBytes(16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- SHA-256 and HMAC (FIPS 180-4, RFC 2104) -------------------------------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 in TypeScript, for pages without Web Crypto (and tested against Node's). */
export function sha256(data: Uint8Array): Uint8Array {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const total = Math.ceil((data.length + 9) / 64) * 64;
  const m = new Uint8Array(total);
  m.set(data);
  m[data.length] = 0x80;
  const bits = data.length * 8;
  const view = new DataView(m.buffer);
  view.setUint32(total - 8, Math.floor(bits / 0x100000000));
  view.setUint32(total - 4, bits >>> 0);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]);
  return out;
}

/** HMAC-SHA256 in TypeScript. */
export function hmacSha256Portable(key: Uint8Array, message: Uint8Array): Uint8Array {
  const block = new Uint8Array(64);
  block.set(key.length > 64 ? sha256(key) : key);
  const inner = new Uint8Array(64 + message.length);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i] ^ 0x36;
    outer[i] = block[i] ^ 0x5c;
  }
  inner.set(message, 64);
  outer.set(sha256(inner), 64);
  return sha256(outer);
}

/** Which HMAC the page uses, once known (logged once by the session). */
export function hmacImplementation(): 'webcrypto' | 'typescript' {
  return webCrypto()?.subtle ? 'webcrypto' : 'typescript';
}

/** HMAC-SHA256: Web Crypto when there is one (Node, a secure page), else the TypeScript one. */
export async function hmacSha256(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const subtle = webCrypto()?.subtle;
  if (subtle) {
    try {
      const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return new Uint8Array(await subtle.sign('HMAC', k, message));
    } catch {
      // Some pages have the object but refuse to use it: the portable one gives the same bytes.
    }
  }
  return hmacSha256Portable(key, message);
}

/** Whether `mac` (base64) is HMAC-SHA256(key, message), compared in equal time. */
export async function macMatches(key: Uint8Array, message: string, mac: string): Promise<boolean> {
  const want = await hmacSha256(key, new TextEncoder().encode(message));
  // The canonical base64 only: a lenient decoder would accept other spellings of the same bytes.
  return sameText(encodeBase64(want), mac);
}

// ---- challenges --------------------------------------------------------------------

/** What taking a challenge found. */
export type ChallengeState = 'ok' | 'unknownChallenge' | 'usedChallenge' | 'expiredChallenge' | 'otherTab';

interface Entry {
  value: string;
  issued: number;
  store: ChallengeStore;
}

/** Every tab's outstanding challenges in this program, so a request in one tab can name another's. */
const live = new Set<Entry>();
const RETIRED = 32;

const monotonic = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * One tab's challenges (§9.1): 16 random bytes each, alive for 10 s by the
 * tab's own timer, used up by the first request that names one, valid or
 * not, at most 8 at once. Lookups compare every live challenge in equal time.
 */
export class ChallengeStore {
  private entries: Entry[] = [];
  /** Recently used or expired ones, only to say which in a refusal. */
  private retired: { value: string; why: 'usedChallenge' | 'expiredChallenge' }[] = [];

  constructor(private readonly now: () => number = monotonic) {}

  get outstanding(): number {
    this.prune();
    return this.entries.length;
  }

  issue(): string {
    this.prune();
    const value = encodeBase64(randomBytes(CHALLENGE_BYTES));
    const e: Entry = { value, issued: this.now(), store: this };
    this.entries.push(e);
    live.add(e);
    while (this.entries.length > MAX_CHALLENGES) this.drop(this.entries[0]);
    return value;
  }

  /** Uses up `challenge` wherever it was issued, and says whether it was this tab's and still good. */
  take(challenge: string): ChallengeState {
    let found: Entry | undefined;
    for (const e of live) if (sameText(e.value, challenge)) found = e;
    if (found) {
      const store = found.store;
      const expired = store.now() - found.issued > CHALLENGE_TTL_MS;
      store.drop(found);
      store.retire(found.value, expired ? 'expiredChallenge' : 'usedChallenge');
      if (store !== this) return 'otherTab';
      return expired ? 'expiredChallenge' : 'ok';
    }
    let why: ChallengeState = 'unknownChallenge';
    for (const r of this.retired) if (sameText(r.value, challenge)) why = r.why;
    return why;
  }

  /** The tab is gone: its challenges with it. */
  dispose(): void {
    for (const e of this.entries) live.delete(e);
    this.entries = [];
  }

  private drop(e: Entry): void {
    this.entries = this.entries.filter((x) => x !== e);
    live.delete(e);
  }

  private retire(value: string, why: 'usedChallenge' | 'expiredChallenge'): void {
    this.retired.push({ value, why });
    if (this.retired.length > RETIRED) this.retired.shift();
  }

  private prune(): void {
    const t = this.now();
    for (const e of [...this.entries]) {
      if (t - e.issued > CHALLENGE_TTL_MS) {
        this.drop(e);
        this.retire(e.value, 'expiredChallenge');
      }
    }
  }
}
