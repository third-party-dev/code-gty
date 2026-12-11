// iTerm2 OSC 1337 commands other than images (PLAN-osc1337-osc50-control
// §5, §10.2): recognising them in the stream, and the replies of §5.1.
//
// libghostty-vt consumes every `1337;…` body itself and drops it (only
// CurrentDir and Copy have an effect there), so the host engine classifies
// the body before libghostty-vt sees it. Images (File=, MultipartFile=,
// FilePart=, FileEnd) stay with imageBridge.ts; CurrentDir and Copy, and
// keys this file does not know, go to libghostty-vt as before. Free of
// `vscode` imports.

import { decodeBase64, encodeBase64 } from '../shared/base64';
import { cleanAnnotationText, MAX_ANNOTATION_CELLS } from '../../vt/annotations';

const ESC = 0x1b;
const BEL = 0x07;
const BACKSLASH = 0x5c;
const CAN = 0x18;
const SUB = 0x1a;

export type Terminator = 'st' | 'bel';

/** A complete, properly terminated OSC, classified. */
export interface Classified<C> {
  command: C;
  terminator: Terminator;
  /** Bytes from the start of the body to just past the terminator. */
  length: number;
}

/**
 * Where the OSC body that starts `data` (the bytes after `ESC ]`) ends:
 * `contentEnd` before the terminator and `end` past it, 'aborted' when it
 * is cancelled (CAN, SUB) or cut short by another ESC, or 'incomplete'.
 */
export function oscTerminator(data: Uint8Array, from = 0): { contentEnd: number; end: number; terminator: Terminator } | 'aborted' | 'incomplete' {
  for (let i = from; i < data.length; i++) {
    const b = data[i];
    if (b === BEL) return { contentEnd: i, end: i + 1, terminator: 'bel' };
    if (b === CAN || b === SUB) return 'aborted';
    if (b === ESC) {
      if (i + 1 >= data.length) return 'incomplete';
      return data[i + 1] === BACKSLASH ? { contentEnd: i, end: i + 2, terminator: 'st' } : 'aborted';
    }
  }
  return 'incomplete';
}

/** The ST or BEL that ends a reply, the same as the request's. */
export function terminatorBytes(t: Terminator): string {
  return t === 'bel' ? '\x07' : '\x1b\\';
}

// ---- classifying ---------------------------------------------------------------

const PREFIX = '1337;';
/** The one command accepted without the `;` (iTerm2's documentation omits it). */
const NO_SEMICOLON = '1337SetProfile=';

/** Commands the host engine answers itself (§5.1). */
const REPLY_KEYS = ['ReportCellSize', 'Capabilities', 'ReportVariable'] as const;
/** Accepted with no effect and no reply (§5.1). */
const IGNORED_KEYS = ['UnicodeVersion', 'ShellIntegrationVersion'] as const;
/**
 * Commands for the session (`EngineHost.control`): §5.2–§5.6 and the
 * `Gty.Ctl` channel (§7). They are consumed whether or not the session acts
 * on them yet.
 */
export const ITERM_CONTROL_KEYS = [
  'CursorShape',
  'SetColors',
  'HighlightCursorLine',
  'ClearScrollback',
  'SetProfile',
  'RemoteHost',
  'SetUserVar',
  'SetMark',
  'CopyToClipboard',
  'EndCopy',
  'Notification',
  'RequestAttention',
  'OpenURL',
  'AddAnnotation',
  'AddHiddenAnnotation',
  'Gty.Ctl',
] as const;

export type ItermControlKey = (typeof ITERM_CONTROL_KEYS)[number];

const KNOWN_KEYS: readonly string[] = [...REPLY_KEYS, ...IGNORED_KEYS, ...ITERM_CONTROL_KEYS];
const LONGEST_KEY = Math.max(...KNOWN_KEYS.map((k) => k.length));

/**
 * The longest OSC 1337 command held back while waiting for its terminator.
 * Longer ones go to libghostty-vt unread, which drops them (as before).
 */
export const MAX_ITERM_COMMAND = 1024 * 1024;

/** Longest variable name ReportVariable looks up; longer ones get an empty value. */
const MAX_VARIABLE_NAME = 256;

export type ItermCommand =
  | { kind: 'reportCellSize' }
  | { kind: 'capabilities' }
  /** The decoded variable name, as sent (with or without `session.`). */
  | { kind: 'reportVariable'; name: string }
  | { kind: 'ignored'; key: (typeof IGNORED_KEYS)[number]; value: string | undefined }
  /** `value` is the text after the first `=`, undefined when there is none. */
  | { kind: 'control'; key: ItermControlKey; value: string | undefined };

const utf8 = new TextDecoder();

/**
 * For the bytes after `ESC ]`: an OSC 1337 command this file handles, once
 * it is complete and properly terminated; 'other' for anything else (other
 * OSCs, images, CurrentDir, Copy, keys it does not know, aborted or
 * over-long commands); or 'incomplete' while more bytes could still make it
 * one. Like classifyConEmu, a command is only acted on when it ends in ST or
 * BEL.
 */
export function classifyIterm(data: Uint8Array): Classified<ItermCommand> | 'other' | 'incomplete' {
  const starts = (s: string) => {
    for (let i = 0; i < Math.min(data.length, s.length); i++) if (data[i] !== s.charCodeAt(i)) return false;
    return true;
  };
  if (!starts('1337')) return 'other';
  if (data.length < PREFIX.length) return 'incomplete';
  // Where the key starts. iTerm2's own SetProfile example has no ';' after
  // 1337 (PLAN §12): `1337SetProfile=<spec>` is accepted too, and only that key.
  let p = PREFIX.length;
  if (data[4] !== 0x3b) {
    if (!starts(NO_SEMICOLON)) return 'other';
    if (data.length < NO_SEMICOLON.length) return 'incomplete';
    p = 4;
  }
  // The key: up to '=' or the end of the body.
  let key = '';
  let keyDone = false;
  for (let i = p; i < data.length && i <= p + LONGEST_KEY; i++) {
    const b = data[i];
    if (b === 0x3d || b === BEL || b === ESC || b === CAN || b === SUB) {
      keyDone = true;
      break;
    }
    key += String.fromCharCode(b);
  }
  if (!keyDone) {
    if (key.length > LONGEST_KEY) return 'other';
    return KNOWN_KEYS.some((k) => k.startsWith(key)) ? 'incomplete' : 'other';
  }
  if (!KNOWN_KEYS.includes(key)) return 'other';
  const t = oscTerminator(data, p + key.length);
  if (t === 'aborted') return 'other';
  if (t === 'incomplete') return data.length > MAX_ITERM_COMMAND ? 'other' : 'incomplete';
  if (t.end > MAX_ITERM_COMMAND) return 'other';
  const hasValue = data[p + key.length] === 0x3d;
  const value = hasValue ? utf8.decode(data.subarray(p + key.length + 1, t.contentEnd)) : undefined;
  const done = (command: ItermCommand): Classified<ItermCommand> => ({ command, terminator: t.terminator, length: t.end });
  switch (key) {
    case 'ReportCellSize':
      return done({ kind: 'reportCellSize' });
    case 'Capabilities':
      return done({ kind: 'capabilities' });
    case 'ReportVariable':
      return done({ kind: 'reportVariable', name: value ? utf8.decode(decodeBase64(value)) : '' });
    case 'UnicodeVersion':
    case 'ShellIntegrationVersion':
      return done({ kind: 'ignored', key, value });
    default:
      return done({ kind: 'control', key: key as ItermControlKey, value });
  }
}

// ---- replies (§5.1) ------------------------------------------------------------

/** Cell size in device pixels, and the device pixel ratio. */
export interface CellSize {
  cellWidth: number;
  cellHeight: number;
  dpr: number;
}

/**
 * `ReportCellSize=<h>;<w>;<scale>`: the cell in CSS pixels (points) and the
 * device pixel ratio, formatted as iTerm2 does (`17.50;8.00;2.0`).
 */
export function cellSizeReply(m: CellSize): string {
  const dpr = Number.isFinite(m.dpr) && m.dpr > 0 ? m.dpr : 1;
  const scale = Number.isInteger(dpr * 10) ? dpr.toFixed(1) : String(Math.round(dpr * 100) / 100);
  return `1337;ReportCellSize=${(m.cellHeight / dpr).toFixed(2)};${(m.cellWidth / dpr).toFixed(2)};${scale}`;
}

/** What a tab has on, for Capabilities and TERM_FEATURES. */
export interface FeatureFlags {
  /** OSC 52 writes allowed (`codeGty.osc52` not off). */
  clipboard: boolean;
  /** `codeGty.notifications` not off. */
  notifications: boolean;
  /** Images on (sixel is translated to Kitty graphics). */
  images: boolean;
  /** `codeGty.progress` on. */
  progress: boolean;
}

/**
 * The iTerm2 feature string (https://iterm2.com/feature-reporting/), in the
 * spec's order. Always: 24-bit colour with both the `;` and `:` forms (T3),
 * DECSLRM, mouse, DECSCUSR 1–6 and 0 (Sc7), basic Unicode, bracketed paste,
 * focus reporting, strikethrough, overline, synchronized output, hyperlinks.
 */
export function featureString(f: FeatureFlags): string {
  return ['T3', f.clipboard ? 'Cw' : '', 'Lr', 'M', 'Sc7', 'U', 'B', 'F', 'Gs', 'Go', 'Sy', 'H', f.notifications ? 'No' : '', f.images ? 'Sx' : '', f.progress ? 'P' : ''].join('');
}

/** The flags from settings, for new shells (TERM_FEATURES) and the session. */
export function featureFlags(setting: <T>(key: string, fallback: T) => T): FeatureFlags {
  return {
    clipboard: setting<string>('osc52', 'write') !== 'off',
    notifications: setting<string>('notifications', 'unfocused') !== 'off',
    images: setting<boolean>('images', true) !== false,
    progress: setting<boolean>('progress', true) !== false,
  };
}

export function capabilitiesReply(f: FeatureFlags): string {
  return `1337;Capabilities=${featureString(f)}`;
}

/** iTerm2's names come with `session.`; both forms are accepted. */
export function variableName(name: string): string {
  return name.startsWith('session.') ? name.slice('session.'.length) : name;
}

export function variableReply(value: string): string {
  return `1337;ReportVariable=${encodeBase64(new TextEncoder().encode(value))}`;
}

/** Whether a variable name may be looked up at all. */
export function validVariableName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_VARIABLE_NAME && !/[\u0000-\u001f\u007f]/.test(name);
}

// ---- session information, notifications, attention (§5.3, §5.4) -----------------

/** At most this many user variables per session, and this many bytes (decoded) in each value. */
export const MAX_USER_VARS = 64;
export const MAX_USER_VAR_BYTES = 4096;
const MAX_USER_VAR_NAME = 128;

export interface RemoteHost {
  user: string;
  host: string;
}

/**
 * `RemoteHost=<user>@<host>` (iTerm2's form; a bare `<host>` is accepted).
 * 'clear' for an empty value; undefined when it is not a user and a host
 * (control characters, spaces, `/`, or over-long names).
 */
export function parseRemoteHost(value: string | undefined): RemoteHost | 'clear' | undefined {
  if (value === undefined || value === '') return 'clear';
  const at = value.lastIndexOf('@');
  const user = at < 0 ? '' : value.slice(0, at);
  const host = at < 0 ? value : value.slice(at + 1);
  if (!/^[A-Za-z0-9._:%[\]-]{1,255}$/.test(host)) return undefined;
  if (user.length > 128 || /[\u0000- \u007f-\u009f/\\]/.test(user)) return undefined;
  return { user, host };
}

/**
 * Whether `host` (from RemoteHost) names the machine the shell runs on:
 * its hostname (the short name or the full one, in any case), `localhost` or
 * a loopback address. Without a known local hostname nothing matches, so
 * file links stay closed (the safer way, §9).
 */
export function isLocalHost(host: string, localHostname: string | undefined): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  if (!localHostname) return false;
  const l = localHostname.toLowerCase();
  const short = (s: string) => (s.includes(':') ? s : s.split('.')[0]);
  return h === l || short(h) === short(l);
}

export type UserVar = { kind: 'set'; name: string; value: string } | { kind: 'tooLarge'; name: string; bytes: number } | { kind: 'invalid' };

/** `SetUserVar=<name>=<base64>` (WezTerm's form). The value is decoded as UTF-8. */
export function parseUserVar(value: string | undefined): UserVar {
  if (!value) return { kind: 'invalid' };
  const eq = value.indexOf('=');
  if (eq < 1) return { kind: 'invalid' };
  const name = value.slice(0, eq);
  if (name.length > MAX_USER_VAR_NAME || /[\u0000-\u001f\u007f]/.test(name)) return { kind: 'invalid' };
  const b64 = value.slice(eq + 1);
  // Base64 grows the data by a third: refuse before decoding what could never fit.
  if (b64.length > Math.ceil((MAX_USER_VAR_BYTES * 4) / 3) + 8) return { kind: 'tooLarge', name, bytes: Math.floor((b64.length * 3) / 4) };
  const bytes = decodeBase64(b64);
  if (bytes.length > MAX_USER_VAR_BYTES) return { kind: 'tooLarge', name, bytes: bytes.length };
  return { kind: 'set', name, value: utf8.decode(bytes) };
}

export interface NotificationRequest {
  title: string;
  subtitle: string;
  message: string;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * A Notification value: base64 of UTF-8 text (iTerm2's form, which termseq
 * sends). Text that is not base64 of valid UTF-8 without control characters
 * is taken as it is, so a plain `message=hello` still reads.
 */
function notificationText(v: string): string {
  if (v && v.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v)) {
    try {
      const t = strictUtf8.decode(decodeBase64(v));
      if (!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(t)) return t;
    } catch {
      // not text: it was not base64
    }
  }
  return v;
}

/**
 * `Notification=title=<b64>;subtitle=<b64>;message=<b64>`. Keys may come in
 * any order. `image` is ignored. A body with no key at all is the message.
 */
export function parseNotification(value: string | undefined): NotificationRequest | undefined {
  if (!value) return undefined;
  const out: NotificationRequest = { title: '', subtitle: '', message: '' };
  const re = /(?:^|;)(title|subtitle|message|image)=/g;
  const marks: { key: string; start: number; end: number }[] = [];
  for (let m = re.exec(value); m; m = re.exec(value)) marks.push({ key: m[1], start: m.index, end: m.index + m[0].length });
  if (!marks.length) {
    out.message = notificationText(value);
  } else {
    marks.forEach((m, i) => {
      const text = value.slice(m.end, i + 1 < marks.length ? marks[i + 1].start : value.length);
      if (m.key !== 'image') out[m.key as 'title' | 'subtitle' | 'message'] = notificationText(text);
    });
  }
  return out.title || out.subtitle || out.message ? out : undefined;
}

export type AttentionRequest = 'yes' | 'once' | 'fireworks' | 'no';

/** `RequestAttention=yes|once|fireworks|no` (iTerm2 also takes `true`/`false`). */
export function parseAttention(value: string | undefined): AttentionRequest | undefined {
  switch ((value ?? '').toLowerCase()) {
    case 'yes':
    case 'true':
      return 'yes';
    case 'once':
      return 'once';
    case 'fireworks':
      return 'fireworks';
    case 'no':
    case 'false':
      return 'no';
    default:
      return undefined;
  }
}

// ---- annotations (§5.6) -------------------------------------------------------------

/** Where an annotation goes and how long it is. Coordinates are 1-based, in the active area. */
export interface AnnotationRequest {
  text: string;
  /** Cells, 1 to MAX_ANNOTATION_CELLS; undefined: from the start to the end of its line. */
  length: number | undefined;
  /** Both given, or neither (the cursor). */
  x: number | undefined;
  y: number | undefined;
}

const NUMBER = /^\d{1,9}$/;

/**
 * `AddAnnotation=` and `AddHiddenAnnotation=`, in iTerm2's three forms:
 * `message`, `length|message` and `message|length|x|y`. The message may
 * itself hold `|`: the last three fields are taken as numbers only when all
 * three are, and a first field only when it is a number. A message that is
 * empty once controls are removed gives nothing to annotate.
 */
export function parseAnnotation(value: string | undefined): AnnotationRequest | undefined {
  if (!value) return undefined;
  const parts = value.split('|');
  let message = value;
  let length: number | undefined;
  let x: number | undefined;
  let y: number | undefined;
  if (parts.length >= 4 && parts.slice(-3).every((p) => NUMBER.test(p))) {
    message = parts.slice(0, -3).join('|');
    length = Number(parts[parts.length - 3]);
    x = Number(parts[parts.length - 2]);
    y = Number(parts[parts.length - 1]);
    if (x < 1 || y < 1) return undefined;
  } else if (parts.length >= 2 && NUMBER.test(parts[0])) {
    length = Number(parts[0]);
    message = parts.slice(1).join('|');
  }
  const text = cleanAnnotationText(message);
  if (!text) return undefined;
  return { text, length: length === undefined ? undefined : Math.min(MAX_ANNOTATION_CELLS, Math.max(1, length)), x, y };
}
