// The effect of the observed termseq tests osc1337_annotation and
// osc1337_annotation_hidden (PLAN-osc1337-osc50-control §5.6, §11 step 9), on
// a real sidecar: a shell prints exactly what termseq.py prints, and what the
// session tells the page, what it shows the user and what is on the screen
// are checked. The look (the dotted underline, the tooltip) is for a person,
// and is tested on the page in test/webview.

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { AnnotationItem, HostToWebview } from '../../src/shared/messages';
import { BIN, RealSession, startRealSession, until } from './realSession';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const skip = !BIN ? 'needs the sidecar' : false;

const pf = (s: string) => s.replaceAll('\\', '\\\\').replaceAll(ESC, '\\033').replaceAll('\x07', '\\007').replaceAll("'", `'\\''`);
const o1337 = (body: string) => `${ESC}]1337;${body}${ST}`;

async function run(sequences: string[], settings: Record<string, unknown> = {}): Promise<RealSession> {
  const script = `stty -echo; printf '${sequences.map(pf).join('')}'; printf 'done\\n'; sleep 10`;
  const s = await startRealSession({
    command: '/bin/sh',
    args: ['-c', script],
    cwd: tmpdir(),
    settings: { 'codeGty.fontFamily': 'Mono, monospace', 'codeGty.fontSize': 13, ...settings },
    metrics: { cellWidth: 9, cellHeight: 18, dpr: 1 },
    cols: 60,
    rows: 12,
  });
  await until(() => /done/.test(s.session.screenText()), 15000, 'the output after the sequences');
  return s;
}

const annotations = (s: RealSession) => s.posts.filter((p): p is Extract<HostToWebview, { type: 'annotations' }> => p.type === 'annotations');
const items = (s: RealSession): AnnotationItem[] => annotations(s).flatMap((p) => p.add ?? []);

// osc1337_annotation: "\n  " + AddAnnotation=termseq note + "annotated text\n"
test('osc1337_annotation: the note is attached to the text that follows, and its message is shown once', { skip }, async () => {
  const s = await run(['\n  ', o1337('AddAnnotation=termseq note'), 'annotated text\n']);
  try {
    assert.deepEqual(items(s).map((i) => [i.text, i.hidden, i.col, i.length]), [['termseq note', false, 2, 58]]);
    assert.equal(s.messages.filter((m) => m.includes('termseq note')).length, 1);
    // Consumed: the screen has the text and none of the sequence.
    assert.match(s.session.screenText(), /^\s*annotated text\s+done\s*$/);
    assert.deepEqual(s.errors, []);
  } finally {
    s.dispose();
  }
});

// osc1337_annotation_hidden
test('osc1337_annotation_hidden: the same mark, and no message', { skip }, async () => {
  const s = await run(['\n  ', o1337('AddHiddenAnnotation=termseq note'), 'annotated text\n']);
  try {
    assert.deepEqual(items(s).map((i) => [i.text, i.hidden]), [['termseq note', true]]);
    assert.deepEqual(s.messages, []);
    assert.match(s.session.screenText(), /^\s*annotated text\s+done\s*$/);
  } finally {
    s.dispose();
  }
});

test('the three forms of both commands, from a shell', { skip }, async () => {
  const s = await run([
    'abcdefghij',
    o1337('AddHiddenAnnotation=whole line'),
    '\r',
    o1337('AddHiddenAnnotation=4|four cells'),
    o1337('AddHiddenAnnotation=placed|3|5|2'),
    o1337('AddHiddenAnnotation=|bar|in the note'),
    o1337('AddHiddenAnnotation=0|zero is one'),
  ]);
  try {
    assert.deepEqual(items(s).map((i) => [i.text, i.col, i.length]), [
      ['whole line', 10, 50],
      ['four cells', 0, 4],
      ['placed', 4, 3],
      ['|bar|in the note', 0, 60],
      ['zero is one', 0, 1],
    ]);
  } finally {
    s.dispose();
  }
});

test('a flood of annotations is capped: 256 kept, the page told what was dropped, nothing shown for hidden ones', { skip }, async () => {
  const seqs: string[] = [];
  for (let i = 0; i < 400; i++) seqs.push(o1337(`AddHiddenAnnotation=note ${i}`), '.\n');
  const s = await run(seqs);
  try {
    assert.equal(items(s).length, 400);
    assert.equal(annotations(s).flatMap((p) => p.remove ?? []).length, 144);
    // A page that comes later is told the 256 that are left, with positions measured from the bottom.
    s.posts.length = 0;
    s.view.send({ type: 'ready' });
    await until(() => items(s).length > 0, 5000, 'the annotations for a new page');
    assert.equal(items(s).length, 256);
    assert.equal(items(s)[0].text, 'note 144');
    assert.deepEqual(s.messages, []);
  } finally {
    s.dispose();
  }
});

test('RIS from a program empties them, and a program on the alternate screen makes none', { skip }, async () => {
  const s = await run([o1337('AddHiddenAnnotation=before'), `${ESC}c`, `${ESC}[?1049h`, o1337('AddHiddenAnnotation=on the alternate screen'), `${ESC}[?1049l`, o1337('AddHiddenAnnotation=after')]);
  try {
    assert.deepEqual(items(s).map((i) => i.text), ['before', 'after']);
    s.posts.length = 0;
    s.view.send({ type: 'ready' });
    await until(() => items(s).length > 0, 5000, 'the annotations for a new page');
    assert.deepEqual(items(s).map((i) => i.text), ['after']);
  } finally {
    s.dispose();
  }
});
