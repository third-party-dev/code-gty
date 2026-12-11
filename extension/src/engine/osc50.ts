// OSC 50 (PLAN-osc1337-osc50-control §5.7): xterm's font operations and
// Konsole's cursor settings, which share the number. libghostty-vt reports
// every OSC 50 as an unknown sequence; the host engine classifies it first,
// answers the query, and hands the rest to the session. Free of `vscode`
// imports.

import { Classified, oscTerminator } from './iterm';

const PREFIX = '50;';

/** The longest OSC 50 held back while waiting for its terminator; longer ones go to libghostty-vt as before. */
export const MAX_OSC50 = 4096;

export const KONSOLE_KEYS = ['CursorShape', 'BlinkingCursorEnabled', 'CustomCursorColor', 'UseCustomCursorColor', 'AnimatingCursorEnabled'] as const;
export type KonsoleKey = (typeof KONSOLE_KEYS)[number];

export type Osc50Command =
  /** `?`: reply with the effective font. */
  | { kind: 'query' }
  /** `[xft:]<family>[:size=<n>]`. */
  | { kind: 'font'; family: string; size?: number }
  /** `#+[n]` / `#-[n]`: size up or down by n (default 1). */
  | { kind: 'step'; delta: number }
  /** `#0` or `#`: back to the font from settings. */
  | { kind: 'default' }
  /** `#<n>`, n ≥ 1: the n-th bundled family. */
  | { kind: 'entry'; index: number }
  /** Konsole: `Key=value[;Key=value…]`, in order; keys not in KONSOLE_KEYS are left out. */
  | { kind: 'konsole'; settings: { key: KonsoleKey; value: string }[] }
  /** A `#…` form xterm does not define: no effect. */
  | { kind: 'invalid' };

const utf8 = new TextDecoder();

/** Parses the body after `50;`. */
export function parseOsc50(body: string): Osc50Command {
  if (body === '?') return { kind: 'query' };
  if (body.startsWith('#')) {
    const rest = body.slice(1);
    if (rest === '' || rest === '0') return { kind: 'default' };
    const step = /^([+-])(\d{0,3})$/.exec(rest);
    if (step) return { kind: 'step', delta: (step[1] === '-' ? -1 : 1) * (step[2] ? Number(step[2]) : 1) };
    if (/^\d{1,3}$/.test(rest)) return { kind: 'entry', index: Number(rest) };
    return { kind: 'invalid' };
  }
  const parts = body.split(';');
  const first = parts[0].slice(0, Math.max(0, parts[0].indexOf('=')));
  if ((KONSOLE_KEYS as readonly string[]).includes(first)) {
    const settings: { key: KonsoleKey; value: string }[] = [];
    for (const p of parts) {
      const eq = p.indexOf('=');
      const key = eq > 0 ? p.slice(0, eq) : '';
      if ((KONSOLE_KEYS as readonly string[]).includes(key)) settings.push({ key: key as KonsoleKey, value: p.slice(eq + 1) });
    }
    return { kind: 'konsole', settings };
  }
  const name = body.replace(/^xft:/i, '');
  const sized = /^(.*):size=(\d+(?:\.\d+)?)$/.exec(name);
  if (sized) return { kind: 'font', family: sized[1], size: Number(sized[2]) };
  return { kind: 'font', family: name };
}

/**
 * For the bytes after `ESC ]`: a complete, properly terminated OSC 50, or
 * 'other' (another OSC, cancelled, aborted, or longer than MAX_OSC50), or
 * 'incomplete' while it could still be one.
 */
export function classifyOsc50(data: Uint8Array): Classified<Osc50Command> | 'other' | 'incomplete' {
  const n = Math.min(data.length, PREFIX.length);
  for (let i = 0; i < n; i++) if (data[i] !== PREFIX.charCodeAt(i)) return 'other';
  if (data.length < PREFIX.length) return 'incomplete';
  const t = oscTerminator(data, PREFIX.length);
  if (t === 'aborted') return 'other';
  if (t === 'incomplete') return data.length > MAX_OSC50 ? 'other' : 'incomplete';
  if (t.end > MAX_OSC50) return 'other';
  return { command: parseOsc50(utf8.decode(data.subarray(PREFIX.length, t.contentEnd))), terminator: t.terminator, length: t.end };
}

/**
 * The reply to `?`: `50;<fontFamily>:size=<fontSize>`. Control characters
 * are left out, so the family cannot end the reply early.
 */
export function fontReply(font: { family: string; size: number }): string {
  const family = font.family.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return `50;${family}:size=${font.size}`;
}
