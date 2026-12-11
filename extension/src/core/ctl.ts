// The control channel `OSC 1337 ; Gty.Ctl=<base64 JSON> ST` (PLAN-osc1337-osc50-control
// §7): the request and reply shapes, the ops that read and change this tab's
// settings, and saving them (`persist`), which needs a request signed over a
// fresh challenge from this tab (§9.1, sign.ts). A save that is not trusted,
// or not allowed, changes the tab only.
// Pure: the session supplies a `CtlContext`, so both hosts share it and the
// unit tests need no terminal.

import { decodeBase64, encodeBase64 } from '../shared/base64';
import type { WebviewConfig } from '../shared/messages';
import {
  COLORS_KEY,
  CONTROL_KEYS,
  ControlError,
  checkValue,
  ControlKey,
  isPlainObject,
  KeyRef,
  LIMITS,
  lookupKey,
  ProfileResult,
  Result,
  Settings,
  SettingsLayers,
} from './control';
import { CHALLENGE_TTL_MS, ChallengeState, macMessage, Proof, ProofKind, ProofRefusal, readProof, REFUSAL_TEXT } from './sign';

export const CTL_VERSION = 1;
/** The channel's key in OSC 1337 (D4). */
export const CTL_KEY = 'Gty.Ctl';
/** Longest request id echoed back. */
export const MAX_CTL_ID = 128;
/** Longest message in a reply. */
const MAX_MESSAGE = 500;
/** Ignored profile keys named in a reply: how many, and how long each (a file's own key names are not sent back wholesale). */
const MAX_IGNORED = 32;
const MAX_IGNORED_LENGTH = 64;

export type CtlUi = 'vscode' | 'code-server' | 'app' | 'browser';
export type ProgramSettings = 'save' | 'tab' | 'off';
/** Where a save goes: `auto` is the scope the value comes from now (VS Code), or the settings file (native). */
export type PersistScope = 'auto' | 'user' | 'workspace' | 'file';

/** One setting to save: its full key, and its new value from the one saved now (undefined removes it). */
export interface SettingChange {
  key: string;
  change: (current: unknown) => unknown;
}

export type SaveResult = { ok: true; scope: 'user' | 'workspace' | 'file' } | { ok: false; error: ControlError; message: string };
export type MacCheck = 'ok' | 'wrongMac' | 'noLocalSecret' | 'noToken';

/** A request that passed the envelope checks. */
export interface CtlRequest {
  id: string;
  op: string;
  /** The whole JSON object, for the op's own fields. */
  fields: Record<string, unknown>;
}

export type CtlReply =
  | ({ v: 1; id: string; ok: true } & Record<string, unknown>)
  | { v: 1; id: string; ok: false; error: ControlError; message: string; reason?: string; applied?: string };

/** A request that asks to save, as read before its op runs. */
interface SaveRequest {
  scope: PersistScope;
  proof: Proof | undefined;
  /** What taking the proof's challenge found (taken before anything else, valid or not). */
  claim: ChallengeState | undefined;
  fields: Record<string, unknown>;
}

export type CtlDecoded = { ok: true; request: CtlRequest } | { ok: false; id: string | undefined; message: string };

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Reads the value of `Gty.Ctl=`: base64 of a JSON object `{"v":1,"id":…,"op":…}`.
 * When it is refused but an id could be read (the JSON is an object with a
 * usable id), `id` is set and the caller replies; with no id there is nobody
 * to answer, and the caller does not reply (D-6a-1).
 */
export function decodeCtlRequest(value: string | undefined): CtlDecoded {
  if (!value) return { ok: false, id: undefined, message: 'empty request' };
  let doc: unknown;
  try {
    doc = JSON.parse(utf8.decode(decodeBase64(value)));
  } catch {
    return { ok: false, id: undefined, message: 'the request is not base64 of UTF-8 JSON' };
  }
  if (!isPlainObject(doc)) return { ok: false, id: undefined, message: 'the request is not a JSON object' };
  const id = doc.id;
  if (typeof id !== 'string' || !id || id.length > MAX_CTL_ID) return { ok: false, id: undefined, message: `the request has no id (a string of 1 to ${MAX_CTL_ID} characters)` };
  if (doc.v !== CTL_VERSION) return { ok: false, id, message: `unsupported protocol version ${JSON.stringify(doc.v)}; this terminal speaks ${CTL_VERSION}` };
  if (typeof doc.op !== 'string' || !doc.op) return { ok: false, id, message: 'the request has no op' };
  return { ok: true, request: { id, op: doc.op, fields: doc } };
}

/** The text after `Gty.Ctl=` for a reply. */
export function encodeCtlReply(reply: CtlReply): string {
  return encodeBase64(new TextEncoder().encode(JSON.stringify(reply)));
}

export function okReply(id: string, fields: Record<string, unknown> = {}): CtlReply {
  // v, id and ok come first (they are the envelope); a field cannot replace them.
  const r = { v: 1, id, ok: true, ...fields };
  r.v = 1;
  r.id = id;
  r.ok = true;
  return r as CtlReply;
}

export function errorReply(id: string, error: ControlError, message: string, extra: { reason?: string; applied?: string } = {}): CtlReply {
  const m = message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message;
  return { v: 1, id, ok: false, error, message: m, ...extra };
}

// ---- keys ------------------------------------------------------------------------

/** One key of `get`: the CLI name, the full key, the value the tab uses, and where it comes from. */
export interface KeyInfo {
  key: string;
  short: string;
  value: unknown;
  layer: 'override' | 'profile' | 'settings' | 'default';
}

/**
 * Keys `get` can read besides the §4.2 list (D-6a-4): policy settings that
 * hold no secret and no command line. `set` and `unset` refuse them.
 */
const READ_ONLY_KEYS: readonly { short: string; name: string; fallback: unknown }[] = [
  { short: 'osc52', name: 'osc52', fallback: 'write' },
  { short: 'notifications', name: 'notifications', fallback: 'unfocused' },
  { short: 'images', name: 'images', fallback: true },
  { short: 'progress', name: 'progress', fallback: true },
  { short: 'programSettings', name: 'programSettings', fallback: 'save' },
  { short: 'settingsProfile', name: 'settingsProfile', fallback: '' },
];

function readOnlyKey(name: string): (typeof READ_ONLY_KEYS)[number] | undefined {
  return READ_ONLY_KEYS.find((k) => k.short === name || `codeGty.${k.name}` === name);
}

/** What `get` and `set` do with the host's settings and the tab's state. */
export interface CtlContext {
  info: { version: string; ui: CtlUi; os: string };
  /** `codeGty.programSettings`. */
  programSettings(): ProgramSettings;
  /** The page config the tab uses: every layer applied. */
  config(): WebviewConfig;
  layers(): SettingsLayers;
  /** Where the user's settings set this full key: undefined when it is not set (the default). */
  inspect(fullKey: string): 'user' | 'workspace' | 'file' | undefined;
  /** A `codeGty.*` setting by its name inside the section. */
  readSetting(name: string, fallback: unknown): unknown;
  /** Changes overrides together, all or nothing (the session's own). */
  changeOverrides(sets: [string, unknown][], unsets?: string[]): Result<object>;
  clearOverrides(): void;
  switchProfile(spec: string): Promise<ProfileResult>;
  /** The tab's active settings profile spec. */
  activeProfile(): string | undefined;
  /** The names in `codeGty.settingsProfiles`. */
  profileNames(): string[];
  /** Whether `changeOverrides` would accept these, without changing anything. */
  checkOverrides(sets: [string, unknown][], unsets?: string[]): Result<object>;
  /** A new challenge for this tab (§9.1). */
  issueChallenge(): string;
  /** Uses up a challenge a request names, and says whether it was this tab's and still good. */
  takeChallenge(challenge: string): ChallengeState;
  /** Checks a MAC over `message`: the session's token, or the local secret on the host's machine. */
  verifyMac(kind: ProofKind, message: string, mac: string): Promise<MacCheck>;
  /** Saves settings, in order, to `scope`; or says why it cannot. */
  saveSettings(changes: SettingChange[], scope: PersistScope): Promise<SaveResult>;
  /** After `codeGty.settingsProfile` is saved: the tab's profile is the one it follows (RIS returns to it). */
  followSavedProfile(): void;
}

/** The value the tab uses for a §4.2 key (what the page is given, in the setting's own terms). */
function effective(cfg: WebviewConfig, k: ControlKey): unknown {
  switch (k.short) {
    case 'font':
      return cfg.fontFamily;
    case 'size':
      return cfg.fontSize;
    case 'cursorStyle':
      return cfg.cursorStyle === 'bar' ? 'line' : cfg.cursorStyle;
    case 'cursorBlinking':
      return cfg.cursorBlink;
    case 'bell':
      return cfg.enableBell;
    case 'colors':
      return cfg.colors;
    default:
      return (cfg as unknown as Record<string, unknown>)[k.name];
  }
}

function colorsOf(s: Settings | undefined): Record<string, unknown> {
  const c = s?.[COLORS_KEY];
  return isPlainObject(c) ? c : {};
}

function layerFor(ctx: CtlContext, ref: KeyRef): KeyInfo['layer'] {
  const { overrides, profile } = ctx.layers();
  const full = ref.key.key;
  const own = (s: Settings | undefined) => !!s && Object.prototype.hasOwnProperty.call(s, full);
  if (ref.key.key === COLORS_KEY) {
    const sub = (s: Settings | undefined) => (ref.color === undefined ? Object.keys(colorsOf(s)).length > 0 : Object.prototype.hasOwnProperty.call(colorsOf(s), ref.color));
    if (sub(overrides)) return 'override';
    if (sub(profile)) return 'profile';
    if (ref.color !== undefined) return ctx.config().colors[ref.color] === undefined ? 'default' : 'settings';
    return ctx.inspect(full) ? 'settings' : 'default';
  }
  if (own(overrides)) return 'override';
  if (own(profile)) return 'profile';
  return ctx.inspect(full) ? 'settings' : 'default';
}

function info(ctx: CtlContext, ref: KeyRef): KeyInfo {
  const cfg = ctx.config();
  if (ref.color !== undefined) {
    return { key: `${COLORS_KEY}.${ref.color}`, short: `colors.${ref.color}`, value: cfg.colors[ref.color] ?? null, layer: layerFor(ctx, ref) };
  }
  return { key: ref.key.key, short: ref.key.short, value: effective(cfg, ref.key), layer: layerFor(ctx, ref) };
}

function readOnlyInfo(ctx: CtlContext, k: (typeof READ_ONLY_KEYS)[number]): KeyInfo {
  const full = `codeGty.${k.name}`;
  return { key: full, short: k.short, value: ctx.readSetting(k.name, k.fallback), layer: ctx.inspect(full) ? 'settings' : 'default' };
}

// ---- the ops -----------------------------------------------------------------------

const fail = (error: ControlError, message: string): Result<never> => ({ ok: false, error, message });
const asReply = (id: string, r: { ok: false; error: ControlError; message: string }): CtlReply => errorReply(id, r.error, r.message);

/**
 * Whether the request asks to save, and where: `persist` (true, `user`,
 * `workspace` or `file`), or a `proof` alone (D-6a-6). Undefined: not a save.
 */
function persistRequested(f: Record<string, unknown>, claim: ChallengeState | undefined): Result<{ save: SaveRequest | undefined }> {
  const p = f.persist;
  if (p !== undefined && p !== false && p !== true && p !== 'user' && p !== 'workspace' && p !== 'file') {
    return fail('badValue', 'persist must be true, "user", "workspace" or "file"');
  }
  const proof = readProof(f.proof);
  if (proof === 'malformed') return fail('badValue', 'proof must be {"kind": "local" or "token", "challenge": …, "mac": …}');
  if ((p === undefined || p === false) && !proof) return { ok: true, save: undefined };
  const scope: PersistScope = p === 'user' || p === 'workspace' || p === 'file' ? p : 'auto';
  return { ok: true, save: { scope, proof, claim, fields: f } };
}

/** A save that is not trusted: the tab has the change, and `reason` says why it was not saved (§7). */
function refusedReply(id: string, reason: ProofRefusal): CtlReply {
  return errorReply(id, 'notTrusted', `applied to this tab; not saved: ${REFUSAL_TEXT[reason]}`, { reason, applied: 'tab' });
}

function deniedReply(id: string): CtlReply {
  return errorReply(id, 'denied', 'codeGty.programSettings is "off": programs cannot change this terminal');
}

/** `codeGty.programSettings: "tab"`: the tab has the change, and nothing is saved (§9). */
function tabOnlyReply(id: string): CtlReply {
  return errorReply(id, 'denied', 'applied to this tab; not saved: codeGty.programSettings is "tab", so nothing is saved', { applied: 'tab' });
}

/**
 * Whether a save may go ahead: allowed by `codeGty.programSettings`, signed,
 * over a challenge this tab issued that is still good, with a MAC that
 * matches. Undefined when it may; else the reply (the caller applies the
 * change to the tab only).
 */
async function refusal(id: string, save: SaveRequest, ctx: CtlContext): Promise<CtlReply | undefined> {
  if (ctx.programSettings() !== 'save') return tabOnlyReply(id);
  const { proof, claim } = save;
  if (!proof) return refusedReply(id, 'notSigned');
  if (claim !== 'ok') return refusedReply(id, claim ?? 'unknownChallenge');
  const mac = await ctx.verifyMac(proof.kind, macMessage(proof.kind, proof.challenge, save.fields), proof.mac);
  return mac === 'ok' ? undefined : refusedReply(id, mac);
}

/** What saving `sets` and `unsets` writes: one change per key (colours merge into `codeGty.colors`). */
function settingChanges(sets: [string, unknown][], unsets: string[]): Result<{ changes: SettingChange[]; keys: string[] }> {
  const changes: SettingChange[] = [];
  const keys: string[] = [];
  const add = (name: string, value: { set: unknown } | undefined): Result<object> => {
    const ref = lookupKey(name);
    if (!ref.ok) return ref;
    let v: unknown;
    if (value) {
      const checked = checkValue(ref, value.set);
      if (!checked.ok) return checked;
      v = checked.value;
    }
    const color = ref.color;
    const key = ref.key.key;
    if (!keys.includes(key)) keys.push(key);
    changes.push({
      key,
      change:
        color === undefined
          ? () => v
          : (current) => {
              const next: Record<string, unknown> = { ...(isPlainObject(current) ? current : {}) };
              if (value) next[color] = v;
              else delete next[color];
              return Object.keys(next).length ? next : undefined;
            },
    });
    return { ok: true };
  };
  for (const [name, value] of sets) {
    const r = add(name, { set: value });
    if (!r.ok) return r;
  }
  for (const name of unsets) {
    const r = add(name, undefined);
    if (!r.ok) return r;
  }
  return { ok: true, changes, keys };
}

/**
 * A change that asks to be saved (§4.3): checked first (errors win, and
 * change nothing), then saved if trusted, after which the tab's overrides
 * for those keys go so it follows the setting again. Not trusted, not
 * allowed or not possible: the tab gets the change, and the reply says why.
 * `fields`: the op's usual reply fields, read after the change.
 */
async function persistChange(id: string, ctx: CtlContext, save: SaveRequest, sets: [string, unknown][], unsets: string[], fields: () => Record<string, unknown>): Promise<CtlReply> {
  const checked = ctx.checkOverrides(sets, unsets);
  if (!checked.ok) return asReply(id, checked);
  const plan = settingChanges(sets, unsets);
  if (!plan.ok) return asReply(id, plan);
  const toTab = (reply: CtlReply): CtlReply => {
    const r = ctx.changeOverrides(sets, unsets);
    return r.ok ? reply : asReply(id, r);
  };
  const refused = await refusal(id, save, ctx);
  if (refused) return toTab(refused);
  const saved = await ctx.saveSettings(plan.changes, save.scope);
  if (!saved.ok) return toTab(errorReply(id, saved.error, `applied to this tab; not saved: ${saved.message}`, { applied: 'tab' }));
  // Saved: the tab follows the setting again (§4.3).
  const r = ctx.changeOverrides([], [...sets.map(([n]) => n), ...unsets]);
  if (!r.ok) return asReply(id, r);
  return okReply(id, { ...fields(), ...savedFields(ctx, plan.keys, saved.scope) });
}

/** `saved` and `scope`, and `shadowedBy: "profile"` when the tab's profile still sets one of the keys (§4.3). */
function savedFields(ctx: CtlContext, keys: string[], scope: string): Record<string, unknown> {
  const profile = ctx.layers().profile;
  const shadowed = !!profile && keys.some((k) => Object.prototype.hasOwnProperty.call(profile, k));
  return { saved: keys, scope, ...(shadowed ? { shadowedBy: 'profile' } : {}) };
}

/**
 * Runs one request. Queries answer whatever `codeGty.programSettings` says;
 * `off` refuses a change with `denied` before anything is looked at.
 * Resolves later only for `profile` (it may read a file).
 */
export function handleCtl(req: CtlRequest, ctx: CtlContext): CtlReply | Promise<CtlReply> {
  const { id, op, fields: f } = req;
  const off = ctx.programSettings() === 'off';
  // A challenge is used up by the first request that names it, whatever becomes of the request (§9.1).
  const named = (f.proof as { challenge?: unknown } | null | undefined)?.challenge;
  const claim = typeof named === 'string' && named.length <= 64 ? ctx.takeChallenge(named) : undefined;
  switch (op) {
    case 'hello':
      return okReply(id, {
        version: ctx.info.version,
        ui: ctx.info.ui,
        os: ctx.info.os,
        persist: ctx.info.ui === 'vscode' || ctx.info.ui === 'code-server' ? ['user', 'workspace'] : ['file'],
        keys: CONTROL_KEYS.map((k) => ({ short: k.short, key: k.key })),
      });
    case 'challenge':
      // Only for signing a save: none when nothing can be saved.
      if (off) return deniedReply(id);
      if (ctx.programSettings() === 'tab') return errorReply(id, 'denied', 'codeGty.programSettings is "tab": nothing is saved, so there is no challenge to sign');
      return okReply(id, { challenge: ctx.issueChallenge(), ttlMs: CHALLENGE_TTL_MS });
    case 'get':
      return get(id, f, ctx);
    case 'set':
      return off ? deniedReply(id) : set(id, f, ctx, claim);
    case 'unset':
      return off ? deniedReply(id) : unset(id, f, ctx, claim);
    case 'font':
      return off && fontChanges(f) ? deniedReply(id) : font(id, f, ctx, claim);
    case 'profile':
      return off && f.spec !== undefined ? deniedReply(id) : profile(id, f, ctx, claim);
    default:
      return errorReply(id, 'badValue', `unknown op ${JSON.stringify(op.slice(0, 40))}`);
  }
}

function get(id: string, f: Record<string, unknown>, ctx: CtlContext): CtlReply {
  if (f.key === undefined) return okReply(id, { values: CONTROL_KEYS.map((k) => info(ctx, { key: k })) });
  if (typeof f.key !== 'string') return errorReply(id, 'badValue', 'key must be a string');
  const ref = lookupKey(f.key);
  if (ref.ok) return okReply(id, { ...info(ctx, ref) });
  const ro = readOnlyKey(f.key);
  if (ro) return okReply(id, { ...readOnlyInfo(ctx, ro) });
  return asReply(id, ref);
}

/** A key for `set` or `unset`: a §4.2 key, never a read-only one. */
function changeable(key: unknown): Result<{ ref: KeyRef }> {
  if (typeof key !== 'string' || !key) return fail('badValue', 'key must be a string');
  const ro = readOnlyKey(key);
  if (ro) return fail('notAllowed', `${key} can be read but not changed from the terminal`);
  const ref = lookupKey(key);
  return ref.ok ? { ok: true, ref } : ref;
}

function set(id: string, f: Record<string, unknown>, ctx: CtlContext, claim: ChallengeState | undefined): CtlReply | Promise<CtlReply> {
  const k = changeable(f.key);
  if (!k.ok) return asReply(id, k);
  if (!('value' in f)) return errorReply(id, 'badValue', 'set needs a value');
  const persist = persistRequested(f, claim);
  if (!persist.ok) return asReply(id, persist);
  const name = k.ref.color !== undefined ? `colors.${k.ref.color}` : k.ref.key.key;
  if (persist.save) return persistChange(id, ctx, persist.save, [[name, f.value]], [], () => ({ ...info(ctx, k.ref) }));
  const r = ctx.changeOverrides([[name, f.value]]);
  if (!r.ok) return asReply(id, r);
  return okReply(id, { ...info(ctx, k.ref) });
}

function unset(id: string, f: Record<string, unknown>, ctx: CtlContext, claim: ChallengeState | undefined): CtlReply | Promise<CtlReply> {
  const persist = persistRequested(f, claim);
  if (!persist.ok) return asReply(id, persist);
  if (f.all !== undefined && f.all !== true && f.all !== false) return errorReply(id, 'badValue', 'all must be true or false');
  if (f.all === true) {
    if (f.key !== undefined) return errorReply(id, 'badValue', 'unset takes a key or all, not both');
    // Removing every setting a tab may change is not something to do from one command.
    if (persist.save) return errorReply(id, 'badValue', 'unset all is for this tab only: unset keys one by one to remove them from settings');
    const removed = Object.keys(ctx.layers().overrides ?? {}).length;
    ctx.clearOverrides();
    return okReply(id, { all: true, removed });
  }
  const k = changeable(f.key);
  if (!k.ok) return asReply(id, k);
  const name = k.ref.color !== undefined ? `colors.${k.ref.color}` : k.ref.key.key;
  if (persist.save) return persistChange(id, ctx, persist.save, [], [name], () => ({ ...info(ctx, k.ref) }));
  const r = ctx.changeOverrides([], [name]);
  if (!r.ok) return asReply(id, r);
  return okReply(id, { ...info(ctx, k.ref) });
}

/** Whether a `font` request changes anything (without fields it only reads). */
function fontChanges(f: Record<string, unknown>): boolean {
  return f.family !== undefined || f.size !== undefined || f.step !== undefined || f.persist !== undefined || f.proof !== undefined;
}

function font(id: string, f: Record<string, unknown>, ctx: CtlContext, claim: ChallengeState | undefined): CtlReply | Promise<CtlReply> {
  const { family, size, step } = f;
  if (family !== undefined && typeof family !== 'string') return errorReply(id, 'badValue', 'family must be a string');
  if (size !== undefined && (typeof size !== 'number' || !Number.isFinite(size))) return errorReply(id, 'badValue', 'size must be a number');
  const span = LIMITS.fontSize[1] - LIMITS.fontSize[0];
  if (step !== undefined && (typeof step !== 'number' || !Number.isInteger(step) || Math.abs(step) > span)) return errorReply(id, 'badValue', `step must be an integer from -${span} to ${span}`);
  if (size !== undefined && step !== undefined) return errorReply(id, 'badValue', 'font takes a size or a step, not both');
  const persist = persistRequested(f, claim);
  if (!persist.ok) return asReply(id, persist);
  // As OSC 50 (D-3-11, D-3-12): family and size are checked together; an empty family is only allowed beside a size.
  const sets: [string, unknown][] = [];
  if (family) sets.push(['font', family]);
  else if (family === '' && size === undefined && step === undefined) return errorReply(id, 'badValue', 'family is empty');
  if (size !== undefined) sets.push(['size', size]);
  else if (typeof step === 'number' && step !== 0) {
    sets.push(['size', Math.min(LIMITS.fontSize[1], Math.max(LIMITS.fontSize[0], ctx.config().fontSize + step))]);
  }
  const fields = () => {
    const cfg = ctx.config();
    return {
      family: cfg.fontFamily,
      size: cfg.fontSize,
      familyLayer: layerFor(ctx, { key: CONTROL_KEYS[0] }),
      sizeLayer: layerFor(ctx, { key: CONTROL_KEYS[1] }),
    };
  };
  if (persist.save) {
    if (!sets.length) return errorReply(id, 'badValue', 'nothing to save: give a family, a size or a step');
    return persistChange(id, ctx, persist.save, sets, [], fields);
  }
  if (sets.length) {
    const r = ctx.changeOverrides(sets);
    if (!r.ok) return asReply(id, r);
  }
  return okReply(id, fields());
}

/** The key `gty profile … --persist` saves (§6.3). */
export const PROFILE_SETTING = 'codeGty.settingsProfile';

function profile(id: string, f: Record<string, unknown>, ctx: CtlContext, claim: ChallengeState | undefined): CtlReply | Promise<CtlReply> {
  const persist = persistRequested(f, claim);
  if (!persist.ok) return asReply(id, persist);
  if (f.spec === undefined) {
    if (persist.save) return errorReply(id, 'badValue', 'nothing to save: give a spec');
    return okReply(id, { spec: ctx.activeProfile() ?? '', names: ctx.profileNames() });
  }
  if (typeof f.spec !== 'string') return errorReply(id, 'badValue', 'spec must be a string');
  const spec = f.spec;
  const save = persist.save;
  // The switch is the tab's part, saved or not; an unknown name or unreadable file changes nothing and is the reply.
  return ctx.switchProfile(spec).then(async (r) => {
    if (!r.ok) return asReply(id, r);
    const ignored = r.ignored.slice(0, MAX_IGNORED).map((n) => (n.length > MAX_IGNORED_LENGTH ? `${n.slice(0, MAX_IGNORED_LENGTH)}…` : n));
    const fields = { spec, ignored, ...(r.ignored.length > MAX_IGNORED ? { ignoredMore: r.ignored.length - MAX_IGNORED } : {}) };
    if (!save) return okReply(id, fields);
    const refused = await refusal(id, save, ctx);
    if (refused) return refused;
    const saved = await ctx.saveSettings([{ key: PROFILE_SETTING, change: () => spec }], save.scope);
    if (!saved.ok) return errorReply(id, saved.error, `applied to this tab; not saved: ${saved.message}`, { applied: 'tab' });
    ctx.followSavedProfile();
    return okReply(id, { ...fields, saved: [PROFILE_SETTING], scope: saved.scope });
  });
}
