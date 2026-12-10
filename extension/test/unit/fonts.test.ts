import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedFamilies, quoteFamily } from '../../src/shared/fonts';
import { parseWebviewMessage } from '../../src/shared/messages';

test('namedFamilies lists the named families, unquoted, without generics', () => {
  assert.deepEqual(namedFamilies("'IosevkaTerm Nerd Font Mono', monospace"), ['IosevkaTerm Nerd Font Mono']);
  assert.deepEqual(namedFamilies('"Fira Code",  Menlo ,DejaVu   Sans Mono, ui-monospace, monospace'), ['Fira Code', 'Menlo', 'DejaVu Sans Mono']);
  assert.deepEqual(namedFamilies('monospace'), []);
  assert.deepEqual(namedFamilies(''), []);
  assert.deepEqual(namedFamilies("'A, B', C,"), ['A, B', 'C']);
  // Quoted, a generic name is a family name.
  assert.deepEqual(namedFamilies('"monospace"'), ['monospace']);
  assert.deepEqual(namedFamilies('"Odd \\"Name\\""'), ['Odd "Name"']);
});

test('quoteFamily escapes quotes and backslashes', () => {
  assert.equal(quoteFamily('Fira Code'), '"Fira Code"');
  assert.equal(quoteFamily('a"b\\c'), '"a\\"b\\\\c"');
});

test('fontMissing messages are validated', () => {
  assert.deepEqual(parseWebviewMessage({ type: 'fontMissing', fontFamily: 'Foo, monospace' }), { type: 'fontMissing', fontFamily: 'Foo, monospace' });
  assert.equal(parseWebviewMessage({ type: 'fontMissing' }), undefined);
  assert.equal(parseWebviewMessage({ type: 'fontMissing', fontFamily: 'x'.repeat(1001) }), undefined);
});
