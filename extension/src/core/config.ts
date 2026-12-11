// The terminal page's configuration from settings, shared by the VS Code
// extension (its configuration) and the native app (a settings file with the
// same keys), so the same settings mean the same thing in both.

import { defaultPassThrough, fullScreenPassThrough, Platform } from '../shared/keys';
import type { WebviewConfig } from '../shared/messages';
import { clamp, isFontWeightString, layeredReader, LIMITS, SettingsLayers } from './control';

/** Bundled in media/fonts and declared in media/webview.css. Keep in sync with package.json. */
export const BUNDLED_FONT = "'IosevkaTerm Nerd Font Mono', monospace";
/** Families the page always has, wherever it runs (the default first). */
export const BUNDLED_FAMILIES = ['IosevkaTerm Nerd Font Mono', 'JetBrainsMono Nerd Font Mono'];

export type SettingsSection = 'terminal.integrated' | 'codeGty' | 'editor';

/** A setting's value, or undefined when not set (and without a default of its own). */
export type SettingsReader = (section: SettingsSection, key: string) => unknown;

/**
 * The page's config. With `layers`, a tab's settings profile and overrides
 * are read before the settings themselves (./control.ts).
 */
export function buildWebviewConfig(settings: SettingsReader, platform: Platform, layers?: SettingsLayers): WebviewConfig {
  const read = layeredReader(settings, layers);
  const reader = (section: SettingsSection) => ({
    get: <T>(key: string, fallback?: T): T => (read(section, key) ?? fallback) as T,
  });
  const t = reader('terminal.integrated');
  const g = reader('codeGty');
  const editor = reader('editor');
  const sendKeys = t.get<boolean>('sendKeybindingsToShell', false);
  const cursor = t.get<string>('cursorStyle', 'block');
  // A blank codeGty.fontFamily (what clearing the field in the Settings UI
  // leaves behind) means the bundled default; only null follows VS Code's font.
  const gtyFont = g.get<string | null>('fontFamily');
  const fontFamily =
    gtyFont === null
      ? t.get<string>('fontFamily') || editor.get<string>('fontFamily') || BUNDLED_FONT
      : gtyFont?.trim() || BUNDLED_FONT;
  const rightClickDefault = platform === 'windows' ? 'copyPaste' : platform === 'mac' ? 'selectWord' : 'default';
  const weight = (v: unknown, fallback: string) => (typeof v === 'number' ? String(v) : isFontWeightString(v) ? v : fallback);
  return {
    fontFamily,
    fontSize: g.get<number | null>('fontSize') || t.get<number>('fontSize') || editor.get<number>('fontSize') || 14,
    lineHeight: clamp(t.get<number>('lineHeight', 1), ...LIMITS.lineHeight),
    letterSpacing: clamp(t.get<number>('letterSpacing', 0), ...LIMITS.letterSpacing),
    fontWeight: weight(t.get('fontWeight'), 'normal'),
    fontWeightBold: weight(t.get('fontWeightBold'), 'bold'),
    cursorStyle: cursor === 'line' ? 'bar' : cursor === 'underline' ? 'underline' : 'block',
    cursorBlink: t.get<boolean>('cursorBlinking', false),
    cursorWidth: clamp(t.get<number>('cursorWidth', 1), ...LIMITS.cursorWidth),
    scrollback: clamp(t.get<number>('scrollback', 1000), ...LIMITS.scrollback),
    drawBoldTextInBrightColors: t.get<boolean>('drawBoldTextInBrightColors', true),
    minimumContrastRatio: clamp(t.get<number>('minimumContrastRatio', 4.5), ...LIMITS.minimumContrastRatio),
    customGlyphs: t.get<boolean>('customGlyphs', true),
    highlightCursorLine: g.get<boolean>('highlightCursorLine', false),
    wordSeparators: t.get<string>('wordSeparators', ' ()[]{}\',"`─‘’“”|'),
    kittyKeyboard: g.get<boolean>('kittyKeyboard', true),
    images: g.get<boolean>('images', true),
    copyOnSelection: t.get<boolean>('copyOnSelection', false),
    rightClickBehavior: (t.get<string>('rightClickBehavior') ?? rightClickDefault) as WebviewConfig['rightClickBehavior'],
    macOptionIsMeta: t.get<boolean>('macOptionIsMeta', false),
    enableBell: t.get<boolean>('enableBell', false) || t.get<boolean>('enableVisualBell', false),
    passThroughKeys: [...defaultPassThrough(platform, sendKeys), ...g.get<string[]>('passThroughKeys', [])],
    fullScreenPassThroughKeys: g.get<boolean>('keysToFullScreenPrograms', true)
      ? [...fullScreenPassThrough(platform), ...g.get<string[]>('passThroughKeys', [])]
      : undefined,
    shellKeys: g.get<string[]>('shellKeys', []),
    sendKeybindingsToShell: sendKeys,
    allowChords: t.get<boolean>('allowChords', true),
    linkModifier: editor.get<string>('multiCursorModifier') === 'ctrlCmd' ? 'alt' : 'ctrlCmd',
    colors: g.get<Record<string, string>>('colors', {}),
    platform,
    accessibility: editor.get<string>('accessibilitySupport') === 'on',
  };
}

