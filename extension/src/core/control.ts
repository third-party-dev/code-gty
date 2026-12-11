// Terminal control: the settings a tab may change for itself, and the layers
// they live in (PLAN-osc1337-osc50-control §4).
//
//   effective(key) = overrides[key] ?? profile[key] ?? settings(key)
//
// `overrides` are the tab's own changes (`gty set`, OSC 50, SetColors...);
// `profile` is the tab's settings profile, resolved from a spec (§6.2).
// `codeGty.colors` merges per colour across the layers. Everything here is
// pure, with no `vscode` or Node imports, so both hosts share it.

import { ANSI_KEYS, normalizeColor } from '../../term/theme';
import { decodeBase64 } from '../shared/base64';
import type { SettingsReader, SettingsSection } from './config';

/** Settings by full key (`codeGty.fontSize`), as in settings.json. */
export type Settings = Record<string, unknown>;

/** The upper layers of a tab's settings (D1). */
export interface SettingsLayers {
  overrides?: Settings;
  profile?: Settings;
}

/** A tab's active settings profile: its spec and what it resolved to. */
export interface ActiveProfile {
  spec: string;
  values: Settings;
}

/** Error codes of the control channel (§7). */
export type ControlError =
  | 'unknownKey'
  | 'notAllowed'
  | 'badValue'
  | 'denied'
  | 'notTrusted'
  | 'noPersist'
  | 'badSettingsFile'
  | 'profileNotFound'
  | 'unsupportedSpec';

export type Failure = { ok: false; error: ControlError; message: string };
export type Result<T> = ({ ok: true } & T) | Failure;

function fail(error: ControlError, message: string): Failure {
  return { ok: false, error, message };
}

// ---- limits (shared with buildWebviewConfig, which clamps to them) ---------

export const LIMITS = {
  lineHeight: [1, 3],
  letterSpacing: [-5, 20],
  cursorWidth: [1, 10],
  scrollback: [0, 1_000_000],
  minimumContrastRatio: [1, 21],
  /** OSC 50 `#+n`/`#-n` steps stay in this range (§5.7); a set must be in it too. */
  fontSize: [6, 72],
} as const satisfies Record<string, readonly [number, number]>;

export function clamp(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
}

/** A CSS font weight as VS Code's settings take it: `normal`, `bold`, or 100..900 in steps of 100 as a string. */
export function isFontWeightString(v: unknown): v is string {
  return typeof v === 'string' && /^(normal|bold|[1-9]00)$/.test(v);
}

// ---- the keys a tab may change (§4.2) ----------------------------------------

export const COLORS_KEY = 'codeGty.colors';

/** Colour names `codeGty.colors` takes (the documented ones). */
export const COLOR_NAMES: readonly string[] = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', 'selectionForeground', ...ANSI_KEYS];

type Check = (v: unknown) => string | undefined;

export interface ControlKey {
  /** The CLI's name. */
  short: string;
  /** The full settings key. */
  key: string;
  section: SettingsSection;
  /** The key within its section. */
  name: string;
  /** Undefined when the value is valid, else why not. */
  check: Check;
}

const range =
  (lo: number, hi: number, integer = false): Check =>
  (v) =>
    typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi && (!integer || Number.isInteger(v))
      ? undefined
      : `must be ${integer ? 'an integer' : 'a number'} from ${lo} to ${hi}`;
const limit = (k: keyof typeof LIMITS, integer = false) => range(LIMITS[k][0], LIMITS[k][1], integer);
const boolean: Check = (v) => (typeof v === 'boolean' ? undefined : 'must be true or false');
const oneOf =
  (...values: string[]): Check =>
  (v) =>
    typeof v === 'string' && values.includes(v) ? undefined : `must be one of ${values.join(', ')}`;
const orNull =
  (c: Check): Check =>
  (v) =>
    v === null ? undefined : c(v);
const fontWeight: Check = (v) =>
  isFontWeightString(v) || (typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 1000) ? undefined : 'must be normal, bold, or a weight from 1 to 1000';
const MAX_FONT_FAMILY = 1024;
const fontFamily: Check = (v) =>
  typeof v === 'string' && v.length <= MAX_FONT_FAMILY && !/[\u0000-\u001f\u007f]/.test(v) ? undefined : `must be a font family list of up to ${MAX_FONT_FAMILY} characters`;
const MAX_COLOR = 64;

/** One colour value: `#rgb`, `#rrggbb`, `#rrggbbaa` or `rgb()`/`rgba()`, as the page reads `codeGty.colors`. */
export function checkColor(v: unknown): string | undefined {
  return typeof v === 'string' && v.length <= MAX_COLOR && normalizeColor(v) ? undefined : 'must be a colour such as #rrggbb';
}

const colors: Check = (v) => {
  if (!isPlainObject(v)) return 'must be an object of colours';
  for (const [k, c] of Object.entries(v)) {
    if (!COLOR_NAMES.includes(k)) return `has an unknown colour ${JSON.stringify(k)}`;
    const why = checkColor(c);
    if (why) return `${k} ${why}`;
  }
  return undefined;
};

function key(short: string, section: SettingsSection, name: string, check: Check): ControlKey {
  return { short, key: `${section}.${name}`, section, name, check };
}

const T = 'terminal.integrated';
export const CONTROL_KEYS: readonly ControlKey[] = [
  key('font', 'codeGty', 'fontFamily', orNull(fontFamily)),
  key('size', 'codeGty', 'fontSize', orNull(limit('fontSize'))),
  key('lineHeight', T, 'lineHeight', limit('lineHeight')),
  key('letterSpacing', T, 'letterSpacing', limit('letterSpacing')),
  key('fontWeight', T, 'fontWeight', fontWeight),
  key('fontWeightBold', T, 'fontWeightBold', fontWeight),
  key('cursorStyle', T, 'cursorStyle', oneOf('block', 'line', 'underline')),
  key('cursorBlinking', T, 'cursorBlinking', boolean),
  key('cursorWidth', T, 'cursorWidth', limit('cursorWidth', true)),
  key('drawBoldTextInBrightColors', T, 'drawBoldTextInBrightColors', boolean),
  key('minimumContrastRatio', T, 'minimumContrastRatio', limit('minimumContrastRatio')),
  key('customGlyphs', T, 'customGlyphs', boolean),
  key('scrollback', T, 'scrollback', limit('scrollback', true)),
  key('colors', 'codeGty', 'colors', colors),
  key('highlightCursorLine', 'codeGty', 'highlightCursorLine', boolean),
  key('bell', T, 'enableBell', boolean),
];

const byShort = new Map(CONTROL_KEYS.map((k) => [k.short, k]));
const byKey = new Map(CONTROL_KEYS.map((k) => [k.key, k]));

/** A settings key the tab may change, by full key. */
export function controlKey(fullKey: string): ControlKey | undefined {
  return byKey.get(fullKey);
}

export interface KeyRef {
  key: ControlKey;
  /** For `colors.<name>`: the one colour. */
  color?: string;
}

/** Namespaces of real settings: a key there that is not in the list is refused, not unknown. */
const SETTINGS_NAMESPACES = ['codeGty.', 'terminal.integrated.', 'editor.', 'gty.'];

/**
 * Resolves a CLI key: a short name (`size`), a full key
 * (`codeGty.fontSize`), or one colour (`colors.background`,
 * `codeGty.colors.background`).
 */
export function lookupKey(name: string): Result<KeyRef> {
  const k = byShort.get(name) ?? byKey.get(name);
  if (k) return { ok: true, key: k };
  const m = /^(?:codeGty\.)?colors\.(.+)$/.exec(name);
  if (m) {
    if (COLOR_NAMES.includes(m[1])) return { ok: true, key: byKey.get(COLORS_KEY)!, color: m[1] };
    return fail('unknownKey', `unknown colour ${JSON.stringify(m[1])}; colours: ${COLOR_NAMES.join(', ')}`);
  }
  if (SETTINGS_NAMESPACES.some((p) => name.startsWith(p))) return fail('notAllowed', `${name} cannot be changed from the terminal`);
  return fail('unknownKey', `unknown key ${JSON.stringify(name)}`);
}

/** Checks a value for a key (or one colour of `colors`). */
export function checkValue(ref: KeyRef, value: unknown): Result<{ value: unknown }> {
  const why = ref.color !== undefined ? checkColor(value) : ref.key.check(value);
  if (why) return fail('badValue', `${ref.color !== undefined ? `colors.${ref.color}` : ref.key.short} ${why}`);
  return { ok: true, value: isPlainObject(value) ? { ...value } : value };
}

// ---- overrides ----------------------------------------------------------------

/** The overrides with `name` set to `value` (a new object), or why not. */
export function setOverride(overrides: Settings, name: string, value: unknown): Result<{ overrides: Settings }> {
  const ref = lookupKey(name);
  if (!ref.ok) return ref;
  const checked = checkValue(ref, value);
  if (!checked.ok) return checked;
  const next = { ...overrides };
  if (ref.color !== undefined) next[COLORS_KEY] = { ...colorMap(overrides[COLORS_KEY]), [ref.color]: checked.value };
  else next[ref.key.key] = checked.value;
  return { ok: true, overrides: next };
}

/** The overrides without `name` (one colour, or a whole key). */
export function unsetOverride(overrides: Settings, name: string): Result<{ overrides: Settings }> {
  const ref = lookupKey(name);
  if (!ref.ok) return ref;
  const next = { ...overrides };
  if (ref.color !== undefined) {
    const c = { ...colorMap(overrides[COLORS_KEY]) };
    delete c[ref.color];
    if (Object.keys(c).length) next[COLORS_KEY] = c;
    else delete next[COLORS_KEY];
  } else {
    delete next[ref.key.key];
  }
  return { ok: true, overrides: next };
}

/**
 * The overrides left after switching to a profile with these values: the
 * profile's own keys win, so their overrides go; `codeGty.colors` goes per
 * colour. Overrides for keys the profile does not set stay (§4.1).
 */
export function overridesAfterProfileSwitch(overrides: Settings, profile: Settings): Settings {
  const next = { ...overrides };
  for (const k of Object.keys(profile)) {
    if (k !== COLORS_KEY) {
      delete next[k];
      continue;
    }
    const c = { ...colorMap(next[COLORS_KEY]) };
    for (const name of Object.keys(colorMap(profile[k]))) delete c[name];
    if (Object.keys(c).length) next[COLORS_KEY] = c;
    else delete next[COLORS_KEY];
  }
  return next;
}

// ---- layers -------------------------------------------------------------------

/**
 * A reader that looks in the overrides, then the profile, then the settings.
 * `codeGty.colors` is merged per colour. Without layers, `read` itself.
 */
export function layeredReader(read: SettingsReader, layers?: SettingsLayers): SettingsReader {
  const o = layers?.overrides;
  const p = layers?.profile;
  if (isEmpty(o) && isEmpty(p)) return read;
  return (section, name) => {
    const full = `${section}.${name}`;
    if (full === COLORS_KEY) {
      const base = read(section, name);
      if (!has(o, full) && !has(p, full)) return base;
      return { ...colorMap(base), ...colorMap(p?.[full]), ...colorMap(o?.[full]) };
    }
    if (has(o, full)) return o![full];
    if (has(p, full)) return p![full];
    return read(section, name);
  };
}

/** The layer a key's effective value comes from. */
export function layerOf(layers: SettingsLayers, fullKey: string): 'override' | 'profile' | 'settings' {
  return has(layers.overrides, fullKey) ? 'override' : has(layers.profile, fullKey) ? 'profile' : 'settings';
}

// ---- profiles -----------------------------------------------------------------

/**
 * The values a profile object applies: only the keys in §4.2 with valid
 * values (colours one by one). `ignored` names the rest, for the reply.
 */
export function profileValues(obj: unknown): { values: Settings; ignored: string[] } {
  const values: Settings = {};
  const ignored: string[] = [];
  if (!isPlainObject(obj)) return { values, ignored };
  for (const [k, v] of Object.entries(obj)) {
    const ck = byKey.get(k);
    if (!ck) {
      ignored.push(k);
    } else if (k === COLORS_KEY) {
      if (!isPlainObject(v)) {
        ignored.push(k);
        continue;
      }
      const c: Record<string, string> = {};
      for (const [name, value] of Object.entries(v)) {
        if (COLOR_NAMES.includes(name) && !checkColor(value)) c[name] = value as string;
        else ignored.push(`${k}.${name}`);
      }
      if (Object.keys(c).length) values[k] = c;
    } else if (ck.check(v)) {
      ignored.push(k);
    } else {
      values[k] = v;
    }
  }
  return { values, ignored };
}

/** A profile kept in a checkpoint, checked again on the way back in. */
export function restoreProfile(raw: unknown): ActiveProfile | undefined {
  if (!isPlainObject(raw) || typeof raw.spec !== 'string' || !raw.spec) return undefined;
  return { spec: raw.spec, values: profileValues(raw.values).values };
}

export type ProfileSpec =
  | { kind: 'none' }
  | { kind: 'name'; name: string }
  | { kind: 'path'; path: string }
  | { kind: 'pointer'; path: string; pointer: string[] }
  | { kind: 'inline'; text: string }
  | Failure;

/** Largest profile file or inline profile (§6.2). */
export const MAX_PROFILE_BYTES = 1024 * 1024;

/**
 * Parses a profile spec (§6.2): empty, a name, or `PREFIX:rest` where the
 * prefix is `^[A-Z][A-Z0-9_]*`. Does not read anything.
 */
export function parseProfileSpec(spec: string): ProfileSpec {
  if (spec === '') return { kind: 'none' };
  const m = /^([A-Z][A-Z0-9_]*):/.exec(spec);
  if (!m) return { kind: 'name', name: spec };
  const rest = spec.slice(m[0].length);
  switch (m[1]) {
    case 'NAME':
      return { kind: 'name', name: rest };
    case 'SETTINGS_PATH':
      return isAbsolutePath(rest) ? { kind: 'path', path: rest } : fail('badValue', `SETTINGS_PATH needs an absolute path, not ${JSON.stringify(rest)}`);
    case 'SETTINGS_PTR': {
      // Split at the last ':' so Windows drive letters stay in the path.
      const at = rest.lastIndexOf(':');
      if (at < 0) return fail('badValue', 'SETTINGS_PTR needs <path>:<pointer>');
      const path = rest.slice(0, at);
      const pointer = parsePointer(rest.slice(at + 1).replace(/%3A/gi, ':'));
      if (!isAbsolutePath(path)) return fail('badValue', `SETTINGS_PTR needs an absolute path, not ${JSON.stringify(path)}`);
      if (!pointer) return fail('badValue', `${JSON.stringify(rest.slice(at + 1))} is not a JSON Pointer (it starts with / and escapes ~ as ~0, / as ~1, : as %3A)`);
      return { kind: 'pointer', path, pointer };
    }
    case 'SETTINGS_INLINE': {
      const bytes = decodeBase64(rest);
      if (bytes.length > MAX_PROFILE_BYTES) return fail('badValue', 'SETTINGS_INLINE is larger than 1 MiB');
      try {
        return { kind: 'inline', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
      } catch {
        return fail('badValue', 'SETTINGS_INLINE is not base64 of UTF-8 text');
      }
    }
    default:
      return fail('unsupportedSpec', `profile spec prefix ${m[1]}: is not supported`);
  }
}

/** An absolute path on any OS: `/…`, `C:\…` or `C:/…`, or a UNC path `\\server\share…`. */
export function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]+\\/.test(p);
}

export interface ProfileSources {
  /** `codeGty.settingsProfiles`. */
  profiles: unknown;
  /** Reads a file on the terminal's machine. Without it, file specs fail. */
  readText?(path: string): Promise<string>;
}

export type ProfileResult = Result<{ spec: string; values: Settings; ignored: string[] }>;

/** Resolves a spec to the settings it applies. An empty spec resolves to no values. */
export async function resolveProfileSpec(spec: string, sources: ProfileSources): Promise<ProfileResult> {
  const parsed = parseProfileSpec(spec);
  if ('ok' in parsed) return parsed;
  const done = (obj: unknown): ProfileResult => ({ ok: true, spec, ...profileValues(obj) });
  switch (parsed.kind) {
    case 'none':
      return { ok: true, spec, values: {}, ignored: [] };
    case 'name': {
      const all = sources.profiles;
      if (!isPlainObject(all) || !Object.prototype.hasOwnProperty.call(all, parsed.name) || !isPlainObject(all[parsed.name])) {
        return fail('profileNotFound', `no settings profile named ${JSON.stringify(parsed.name)} in codeGty.settingsProfiles`);
      }
      return done(all[parsed.name]);
    }
    case 'inline': {
      let obj: unknown;
      try {
        obj = parseJsonc(parsed.text);
      } catch (e) {
        return fail('badValue', `SETTINGS_INLINE is not JSON: ${(e as Error).message}`);
      }
      return isPlainObject(obj) ? done(obj) : fail('badValue', 'SETTINGS_INLINE is not a JSON object');
    }
    case 'path':
    case 'pointer': {
      if (!sources.readText) return fail('badSettingsFile', 'settings files cannot be read here');
      let text: string;
      try {
        text = await sources.readText(parsed.path);
      } catch (e) {
        return fail('badSettingsFile', `cannot read ${parsed.path}: ${(e as Error).message}`);
      }
      if (text.length > MAX_PROFILE_BYTES) return fail('badSettingsFile', `${parsed.path} is larger than 1 MiB`);
      let doc: unknown;
      try {
        doc = parseJsonc(text);
      } catch (e) {
        // The parser's message quotes the text near the error: a file's contents are never sent back (§9).
        const at = /position (\d+)/.exec((e as Error).message);
        return fail('badSettingsFile', `${parsed.path} is not JSON${at ? ` (at position ${at[1]})` : ''}`);
      }
      const obj = parsed.kind === 'pointer' ? resolvePointer(doc, parsed.pointer) : doc;
      if (obj === undefined) return fail('badSettingsFile', `nothing at that pointer in ${parsed.path}`);
      return isPlainObject(obj) ? done(obj) : fail('badSettingsFile', `not a JSON object${parsed.kind === 'pointer' ? ' at that pointer' : ''} in ${parsed.path}`);
    }
  }
}

// ---- naming and choosing profiles (§6.3) ---------------------------------------

/** Whether a spec is a snapshot (`SETTINGS_INLINE:`), which is never read again. */
export function isInlineSpec(spec: string): boolean {
  const p = parseProfileSpec(spec);
  return !('ok' in p) && p.kind === 'inline';
}

/** The spec that names a `codeGty.settingsProfiles` entry: `NAME:` only where the name looks like a prefix. */
export function specForName(name: string): string {
  return /^[A-Z][A-Z0-9_]*:/.test(name) ? `NAME:${name}` : name;
}

/**
 * What a tab shows for its profile (the window title, the tab): the name, a
 * file's own name (with the pointer for a part of a file), or `inline`.
 */
export function profileLabel(spec: string): string {
  const p = parseProfileSpec(spec);
  if ('ok' in p) return spec;
  const base = (path: string) => path.split(/[\\/]/).pop() || path;
  switch (p.kind) {
    case 'none':
      return '';
    case 'name':
      return p.name;
    case 'path':
      return base(p.path);
    case 'pointer':
      return `${base(p.path)}#/${p.pointer.join('/')}`;
    case 'inline':
      return 'inline';
  }
}

/** One line of the Switch Settings Profile quick pick. */
export interface ProfilePick {
  label: string;
  description?: string;
  /** What choosing it does: switch to `spec` (empty: none), or ask for a file. */
  action: 'switch' | 'file';
  spec: string;
}

/**
 * The quick pick of **Switch Settings Profile…**: the names in
 * `codeGty.settingsProfiles` (objects only), then None and From File…. The
 * active spec is marked.
 */
export function profilePicks(profiles: unknown, active: string | undefined): ProfilePick[] {
  const names = isPlainObject(profiles) ? Object.keys(profiles).filter((n) => n && isPlainObject(profiles[n])) : [];
  const mark = (spec: string): string | undefined => (spec === (active ?? '') ? 'active' : undefined);
  const picks: ProfilePick[] = names.map((n) => ({ label: n, description: mark(specForName(n)), action: 'switch', spec: specForName(n) }));
  picks.push({ label: 'None', description: mark('') ?? 'use the settings', action: 'switch', spec: '' });
  picks.push({ label: 'From File…', action: 'file', spec: '' });
  return picks;
}

// ---- JSON Pointer (RFC 6901) --------------------------------------------------

/** A pointer's reference tokens, or undefined if it is not a pointer. `''` is the whole document. */
export function parsePointer(pointer: string): string[] | undefined {
  if (pointer === '') return [];
  if (!pointer.startsWith('/')) return undefined;
  const tokens = pointer.slice(1).split('/');
  if (tokens.some((t) => /~(?![01])/.test(t))) return undefined;
  return tokens.map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** The value at a pointer, or undefined when there is none. */
export function resolvePointer(doc: unknown, tokens: string[]): unknown {
  let cur = doc;
  for (const t of tokens) {
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(t) || Number(t) >= cur.length) return undefined;
      cur = cur[Number(t)];
    } else if (isPlainObject(cur) && Object.prototype.hasOwnProperty.call(cur, t)) {
      cur = cur[t];
    } else {
      return undefined;
    }
  }
  return cur;
}

// ---- JSONC --------------------------------------------------------------------

/**
 * Parses JSON with comments (`//`, `/* *\/`) and trailing commas, as VS Code
 * reads settings.json. Throws a SyntaxError like JSON.parse; positions in
 * its message match the original text.
 */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  const n = text.length;
  /** Index in `out` of a comma after a value, followed so far only by whitespace and comments. */
  let comma = -1;
  /** The last character emitted that is not whitespace (strings count as '"'). */
  let prev = '';
  if (text.charCodeAt(0) === 0xfeff) {
    out = ' ';
    i = 1;
  }
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      comma = -1;
      prev = '"';
    } else if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      const end = nl < 0 ? n : nl;
      out += ' '.repeat(end - i);
      i = end;
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) throw new SyntaxError(`Unterminated comment at position ${i}`);
      out += text.slice(i, close + 2).replace(/[^\n]/g, ' ');
      i = close + 2;
    } else {
      if ((c === '}' || c === ']') && comma >= 0) out = `${out.slice(0, comma)} ${out.slice(comma + 1)}`;
      if (!/\s/.test(c)) {
        // Only a comma after a value can be trailing: `[,]` and `,,` stay errors.
        comma = c === ',' && prev !== '' && !'[{,:'.includes(prev) ? out.length : -1;
        prev = c;
      }
      out += c;
      i++;
    }
  }
  return JSON.parse(out);
}

// ---- helpers ------------------------------------------------------------------

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function has(o: Settings | undefined, k: string): boolean {
  return !!o && Object.prototype.hasOwnProperty.call(o, k);
}

function isEmpty(o: Settings | undefined): boolean {
  return !o || Object.keys(o).length === 0;
}

function colorMap(v: unknown): Record<string, unknown> {
  return isPlainObject(v) ? v : {};
}
