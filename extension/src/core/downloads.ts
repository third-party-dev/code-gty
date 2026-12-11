// The two OSC 1337 commands that need the user's consent (PLAN-osc1337-osc50-
// control §5.5): a file a program offers (`File=…;inline=0`) and a link it
// asks to open (`OpenURL=:<base64>`). The parsing and wording are here; the
// session asks the user. Free of `vscode` imports.

import { decodeBase64 } from '../shared/base64';

/** `codeGty.downloads` and `codeGty.openUrl`: ask the user, or refuse. */
export type ConsentMode = 'ask' | 'off';

/** Anything but `off` asks (the default). */
export function consentMode(v: unknown): ConsentMode {
  return v === 'off' ? 'off' : 'ask';
}

/** The longest URL OpenURL shows and opens (the message shows all of it). */
export const MAX_OPEN_URL = 2000;

/** Controls, spaces, and the invisible characters that make a URL read as another. */
const UNSAFE_URL = /[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

/**
 * The URL in `OpenURL=:<base64>` (the text after the first `=`): http or
 * https only, with a host, at most MAX_OPEN_URL characters, and no spaces,
 * controls or bidirectional marks. Undefined for anything else, including
 * the form without the leading `:`.
 */
export function parseOpenUrl(value: string | undefined): string | undefined {
  if (!value || !value.startsWith(':')) return undefined;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64(value.slice(1)));
  } catch {
    return undefined;
  }
  if (!text || text.length > MAX_OPEN_URL || UNSAFE_URL.test(text) || !/^https?:\/\//i.test(text)) return undefined;
  try {
    const u = new URL(text);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return undefined;
  } catch {
    return undefined;
  }
  return text;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * A safe file name from the one a program gave: no directory, no controls or
 * characters Windows refuses, no leading or trailing dots and spaces, at
 * most 128 characters, and a plain `download` when nothing is left.
 */
export function downloadFileName(name: string | undefined): string {
  let n = (name ?? '').split(/[\\/]/).pop() ?? '';
  n = n
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
    .slice(0, 128)
    .replace(/[. ]+$/g, '');
  if (!n || RESERVED.test(n)) return n ? `_${n}` : 'download';
  return n;
}

/** `1.5 MB`, `300 bytes`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} byte${bytes === 1 ? '' : 's'}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
