// Font-list helpers shared by the page (which checks the fonts) and the tests.

/** CSS generic families: always available, so never reported missing. */
const GENERIC = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
]);

/**
 * The font families a CSS font-family list names, unquoted, without the
 * generic families: "'Fira Code', Menlo, monospace" => ['Fira Code', 'Menlo'].
 */
export function namedFamilies(list: string): string[] {
  const out: string[] = [];
  for (const m of list.matchAll(/\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,]+)\s*(?:,|$)/g)) {
    let name = m[1].trim();
    const quoted = /^(["']).*\1$/s.test(name);
    if (quoted) name = name.slice(1, -1).replace(/\\(.)/g, '$1');
    else name = name.replace(/\s+/g, ' ');
    if (name && (quoted || !GENERIC.has(name.toLowerCase()))) out.push(name);
  }
  return out;
}

/** A family name as a quoted CSS string. */
export function quoteFamily(name: string): string {
  return `"${name.replace(/["\\]/g, '\\$&')}"`;
}
