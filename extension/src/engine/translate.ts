// Translations of OSC 1337 and OSC 50 commands into standard sequences
// (PLAN-osc1337-osc50-control D5, §5.2, §5.7): the host engine writes the
// result into both engines in place of the original, so snapshots and
// reattach agree with no new state. Pure and free of `vscode` imports.

/** Cursor shapes, as DECSCUSR names them. */
export type CursorShape = 'block' | 'bar' | 'underline';

/** iTerm2 `CursorShape=n` and Konsole's: 0 block, 1 vertical bar, 2 underline. */
export function parseCursorShape(value: string | undefined): CursorShape | undefined {
  return value === '0' ? 'block' : value === '1' ? 'bar' : value === '2' ? 'underline' : undefined;
}

/** `CSI n SP q`: block 2/1, underline 4/3, bar 6/5 (steady/blinking). */
export function decscusr(shape: CursorShape, blink: boolean): string {
  const steady = shape === 'block' ? 2 : shape === 'underline' ? 4 : 6;
  return `\x1b[${blink ? steady - 1 : steady} q`;
}

/** `CSI 3 J`: erase the scrollback. */
export const CLEAR_SCROLLBACK = '\x1b[3J';

const ST = '\x1b\\';

const hex2 = (n: number) => n.toString(16).padStart(2, '0');

/** `rgb:rr/gg/bb`, the form xterm's colour OSCs take. */
function xrgb(rgb: number): string {
  return `rgb:${hex2((rgb >> 16) & 255)}/${hex2((rgb >> 8) & 255)}/${hex2(rgb & 255)}`;
}

/** `#rrggbb`. */
export function hexColor(rgb: number): string {
  return `#${hex2((rgb >> 16) & 255)}${hex2((rgb >> 8) & 255)}${hex2(rgb & 255)}`;
}

/** OSC 10 (foreground), 11 (background) or 12 (cursor), set; ends with ST. */
export function dynamicColor(code: 10 | 11 | 12, rgb: number): string {
  return `\x1b]${code};${xrgb(rgb)}${ST}`;
}

/** OSC 112: the cursor colour back to its default. */
export const RESET_CURSOR_COLOR = `\x1b]112${ST}`;

/** OSC 4 ; n: palette entry n set. */
export function paletteColor(index: number, rgb: number): string {
  return `\x1b]4;${index};${xrgb(rgb)}${ST}`;
}

// ---- SetColors ----------------------------------------------------------------

const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];

/** The palette index of `black`...`white` (0-7) and `br_black`...`br_white` (8-15). */
export function paletteIndex(key: string): number | undefined {
  const bright = key.startsWith('br_');
  const i = ANSI_NAMES.indexOf(bright ? key.slice(3) : key);
  return i < 0 ? undefined : i + (bright ? 8 : 0);
}

/** Keys the tab's own look uses that need no translation of ours: accepted and ignored. */
const IGNORED_COLOR_KEYS = ['bold', 'link', 'match', 'underline', 'badge'];

export type SetColors =
  /** fg, bg, curbg: OSC 10, 11, 12. */
  | { kind: 'dynamic'; code: 10 | 11 | 12; color: ColorValue }
  /** black...br_white: OSC 4. */
  | { kind: 'palette'; index: number; color: ColorValue }
  /** selbg, selfg, curfg: overrides of `colors.selectionBackground`, `selectionForeground`, `cursorAccent`. */
  | { kind: 'override'; name: 'selectionBackground' | 'selectionForeground' | 'cursorAccent'; color: ColorValue }
  | { kind: 'preset'; name: string }
  /** `tab=<c>`; undefined for `tab=default`. */
  | { kind: 'tab'; color: ColorValue | undefined }
  | { kind: 'ignored' };

/** A colour value: an RGB number, or the current palette entry (`i:N`). */
export type ColorValue = { rgb: number } | { index: number };

/**
 * `RGB`, `RRGGBB`, with an optional colour-space prefix (`cs:` where cs is
 * srgb, rgb or p3; the space is dropped: sRGB), or `i:N`.
 */
export function parseColorValue(v: string): ColorValue | undefined {
  const idx = /^i:(\d{1,3})$/.exec(v);
  if (idx) return Number(idx[1]) <= 255 ? { index: Number(idx[1]) } : undefined;
  const m = /^(?:(?:cs:)?(?:srgb|rgb|p3):)?#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/i.exec(v);
  if (!m) return undefined;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return { rgb: parseInt(h, 16) };
}

/** The body after `SetColors=`: `<key>=<value>`. Undefined when it is not a form this knows. */
export function parseSetColors(value: string | undefined): SetColors | undefined {
  if (!value) return undefined;
  const eq = value.indexOf('=');
  if (eq <= 0) return undefined;
  const key = value.slice(0, eq);
  const v = value.slice(eq + 1);
  if (IGNORED_COLOR_KEYS.includes(key)) return { kind: 'ignored' };
  if (key === 'preset') return v ? { kind: 'preset', name: v } : undefined;
  if (key === 'tab') {
    if (v === 'default') return { kind: 'tab', color: undefined };
    const c = parseColorValue(v);
    return c ? { kind: 'tab', color: c } : undefined;
  }
  const color = parseColorValue(v);
  if (!color) return undefined;
  if (key === 'fg') return { kind: 'dynamic', code: 10, color };
  if (key === 'bg') return { kind: 'dynamic', code: 11, color };
  if (key === 'curbg') return { kind: 'dynamic', code: 12, color };
  if (key === 'selbg') return { kind: 'override', name: 'selectionBackground', color };
  if (key === 'selfg') return { kind: 'override', name: 'selectionForeground', color };
  if (key === 'curfg') return { kind: 'override', name: 'cursorAccent', color };
  const index = paletteIndex(key);
  return index === undefined ? undefined : { kind: 'palette', index, color };
}

/** The RGB of a colour value; `palette` is the engine's current palette for `i:N`. */
export function resolveColor(c: ColorValue, palette: readonly number[]): number | undefined {
  return 'rgb' in c ? c.rgb : palette[c.index];
}
