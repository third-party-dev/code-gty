// Annotations (PLAN-osc1337-osc50-control step 9, §5.6): the parser, tracked
// references on a real libghostty-vt terminal (what survives scrolling,
// reflow, trimming, RIS and the alternate screen), the set and its caps, the
// run geometry, and the session code with the real engine and a fake
// platform, view and sidecar. The page's side is tested in test/webview.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWebviewConfig } from '../../src/core/config';
import type { Disposable, MessageItem, Platform, TerminalView } from '../../src/core/platform';
import { ANNOTATION_MESSAGE_INTERVAL_MS, CreateOptions, SessionHost, TerminalSession } from '../../src/core/session';
import type { Claimed, SidecarClient } from '../../src/core/sidecarClient';
import type { HostEngine } from '../../src/engine/hostEngine';
import { classifyIterm, parseAnnotation } from '../../src/engine/iterm';
import type { AnnotationItem, HostToWebview } from '../../src/shared/messages';
import { AnnotationSet, cleanAnnotationText, MAX_ANNOTATION_CELLS, MAX_ANNOTATION_TEXT, MAX_ANNOTATIONS, placeFromBottom, segmentsInView, trimToInk } from '../../vt/annotations';
import type { Vt } from '../../vt/core';
import { loadVtSync } from '../../vt/loader';
import { Terminal } from '../../vt/terminal';
import { TrackedRef, trackedRefsSupported } from '../../vt/tracked';

const WASM = process.env.GTY_VT_WASM ?? join(__dirname, '..', '..', 'media', 'ghostty-vt.wasm');
const vtModule = new WebAssembly.Module(readFileSync(WASM));
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ESC = '\x1b';
const ST = `${ESC}\\`;
const BEL = '\x07';
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const osc = (body: string) => `${ESC}]1337;${body}${ST}`;

// ---- the parser ---------------------------------------------------------------------------

test('AddAnnotation: the three forms of iTerm2, with | allowed in the message', () => {
  assert.deepEqual(parseAnnotation('termseq note'), { text: 'termseq note', length: undefined, x: undefined, y: undefined });
  assert.deepEqual(parseAnnotation('5|hello'), { text: 'hello', length: 5, x: undefined, y: undefined });
  assert.deepEqual(parseAnnotation('hello|5|12|3'), { text: 'hello', length: 5, x: 12, y: 3 });
  // A | in the message: the first field is a length only when it is a number, the last three only when all are.
  assert.deepEqual(parseAnnotation('a|b'), { text: 'a|b', length: undefined, x: undefined, y: undefined });
  assert.deepEqual(parseAnnotation('a|b|c'), { text: 'a|b|c', length: undefined, x: undefined, y: undefined });
  assert.deepEqual(parseAnnotation('3|a|b'), { text: 'a|b', length: 3, x: undefined, y: undefined });
  assert.deepEqual(parseAnnotation('a|b|2|4|6'), { text: 'a|b', length: 2, x: 4, y: 6 });
  assert.deepEqual(parseAnnotation('a|b|2|4|x'), { text: 'a|b|2|4|x', length: undefined, x: undefined, y: undefined });
  assert.deepEqual(parseAnnotation('héllo wörld ✓'), { text: 'héllo wörld ✓', length: undefined, x: undefined, y: undefined });
});

test('AddAnnotation: lengths are kept within 1 and the cell cap; places start at 1; nothing to say is nothing', () => {
  assert.equal(parseAnnotation('0|x')?.length, 1);
  assert.equal(parseAnnotation(`${MAX_ANNOTATION_CELLS + 500}|x`)?.length, MAX_ANNOTATION_CELLS);
  assert.equal(parseAnnotation('x|2|0|1'), undefined);
  assert.equal(parseAnnotation('x|2|1|0'), undefined);
  for (const v of [undefined, '', '   ', '3|', '3| \u0001 ', '\u0007\u001b', 'x|2|0|0']) assert.equal(parseAnnotation(v), undefined, JSON.stringify(v));
});

test('annotation text: controls and bidi marks removed, cut at the cap without splitting a pair', () => {
  assert.equal(cleanAnnotationText('a\u0001b\u007fc\u009fd\ne'), 'a b c d e');
  assert.equal(cleanAnnotationText('x‮y​z⁦w﻿'), 'xyzw');
  assert.equal(cleanAnnotationText('  padded  '), 'padded');
  assert.equal(cleanAnnotationText('a'.repeat(MAX_ANNOTATION_TEXT + 50)).length, MAX_ANNOTATION_TEXT);
  // A pair that straddles the cap is dropped whole.
  const cut = cleanAnnotationText(`${'a'.repeat(MAX_ANNOTATION_TEXT - 1)}\u{1F600}tail`);
  assert.equal(cut, 'a'.repeat(MAX_ANNOTATION_TEXT - 1));
  assert.equal(parseAnnotation('x'.repeat(100000))?.text.length, MAX_ANNOTATION_TEXT);
});

test('the classifier hands AddAnnotation and AddHiddenAnnotation to the session, BEL or ST, split across chunks too', () => {
  for (const key of ['AddAnnotation', 'AddHiddenAnnotation'] as const) {
    const whole = new TextEncoder().encode(`1337;${key}=5|a note${ST}`);
    const c = classifyIterm(whole);
    assert.ok(typeof c === 'object', key);
    assert.deepEqual(c.command, { kind: 'control', key, value: '5|a note' });
    assert.equal(c.terminator, 'st');
    assert.equal(classifyIterm(whole.subarray(0, whole.length - 3)), 'incomplete');
    const bel = classifyIterm(new TextEncoder().encode(`1337;${key}=x${BEL}`));
    assert.ok(typeof bel === 'object' && bel.terminator === 'bel');
  }
});

// ---- tracked references on a real terminal --------------------------------------------------

function terminal(opts: { cols?: number; rows?: number; scrollbackBytes?: number } = {}): { vt: Vt; t: Terminal } {
  const vt = loadVtSync(vtModule);
  return { vt, t: Terminal.create(vt, { cols: opts.cols ?? 20, rows: opts.rows ?? 5, scrollbackLines: 1000, ...(opts.scrollbackBytes ? { scrollbackBytes: opts.scrollbackBytes } : {}) }) };
}

test('tracked references follow their text into history, and reflow with it on a resize', () => {
  const { vt, t } = terminal();
  assert.ok(trackedRefsSupported(vt));
  t.write('l0\r\nl1\r\nMARK\r\nl3');
  const ref = TrackedRef.track(t, 'active', { x: 1, y: 2 })!;
  assert.deepEqual(ref.point('active'), { x: 1, y: 2 });
  for (let i = 0; i < 10; i++) t.write(`\r\nmore${i}`);
  // Off the active area, still the same text of the screen.
  assert.equal(ref.point('active'), undefined);
  assert.deepEqual(ref.point('screen'), { x: 1, y: 2 });
  assert.ok(ref.alive);
  // A long line is cut by a narrower terminal: the reference moves with its character.
  const { t: u } = terminal({ cols: 20 });
  u.write('abcdefghijklmnopqrst0123456789');
  const r2 = TrackedRef.track(u, 'active', { x: 15, y: 0 })!;
  u.resize(10, 5, 9, 18);
  assert.deepEqual(r2.point('screen'), { x: 5, y: 1 });
  u.resize(30, 5, 9, 18);
  assert.deepEqual(r2.point('screen'), { x: 15, y: 0 });
  // Out of the grid: nothing to track.
  assert.equal(TrackedRef.track(u, 'active', { x: 0, y: 99 }), undefined);
  ref.dispose();
  assert.equal(ref.alive, false);
  assert.equal(ref.point('screen'), undefined);
  ref.dispose();
  r2.dispose();
  t.dispose();
  u.dispose();
});

test('tracked references go empty with RIS (history and active area) and when the scrollback is trimmed; erasing cells leaves them', () => {
  const { t } = terminal();
  t.write('abc\r\ndef');
  const a = TrackedRef.track(t, 'active', { x: 1, y: 0 })!;
  const b = TrackedRef.track(t, 'active', { x: 1, y: 1 })!;
  // ED 2 and EL erase cells, not the rows: the reference stays (it marks what is printed there next).
  t.write(`${ESC}[2J${ESC}[H${ESC}[2K`);
  assert.ok(a.alive && b.alive);
  t.write(`${ESC}c`);
  assert.equal(a.alive, false);
  assert.equal(b.alive, false);
  assert.equal(a.point('screen'), undefined);

  // CSI 3 J erases the scrollback: a row in it goes, a row on screen stays.
  const { t: u } = terminal();
  u.write('first');
  const inHistory = TrackedRef.track(u, 'active', { x: 0, y: 0 })!;
  for (let i = 0; i < 8; i++) u.write(`\r\nline${i}`);
  const onScreen = TrackedRef.track(u, 'active', { x: 0, y: 4 })!;
  assert.ok(inHistory.alive);
  u.write(`${ESC}[3J`);
  assert.equal(inHistory.alive, false);
  assert.ok(onScreen.alive);

  // A small scrollback byte limit: the oldest rows are cut off, and their references with them.
  const { t: w } = terminal({ cols: 80, scrollbackBytes: 1000 });
  w.write('first');
  const old = TrackedRef.track(w, 'active', { x: 0, y: 0 })!;
  const line = 'y'.repeat(70);
  for (let i = 0; i < 3000; i++) w.write(`\r\n${line}${i}`);
  assert.equal(old.alive, false);
  for (const x of [a, b, inHistory, onScreen, old]) x.dispose();
  for (const x of [t, u, w]) x.dispose();
});

test('a reference made on the alternate screen is not used: the code never makes or reads one there', () => {
  // Pinned for the reasons annotations skip the alternate screen: while it
  // shows, a primary-screen reference answers with its primary coordinates
  // against the alternate screen's size.
  const { t } = terminal();
  t.write('l0\r\nl1\r\nMARK');
  const ref = TrackedRef.track(t, 'active', { x: 0, y: 2 })!;
  t.write(`${ESC}[?1049h`);
  assert.equal(t.altScreen, true);
  t.write(`${ESC}[?1049l`);
  assert.deepEqual(ref.point('screen'), { x: 0, y: 2 });
  ref.dispose();
  t.dispose();
});

// ---- the set ----------------------------------------------------------------------------------

test('AnnotationSet: the oldest goes when the cap is passed, a repeated id replaces, remove and clear free', () => {
  const { t } = terminal({ rows: 10 });
  const set = new AnnotationSet(3);
  const ann = (id: number) => ({ id, col: 0, length: 4, text: `n${id}`, hidden: false });
  const track = (y: number) => TrackedRef.track(t, 'active', { x: 0, y })!;
  assert.deepEqual(set.add(track(0), ann(1)), []);
  assert.deepEqual(set.add(track(1), ann(2)), []);
  assert.deepEqual(set.add(track(2), ann(3)), []);
  assert.deepEqual(set.add(track(3), ann(4)), [1]);
  assert.equal(set.size, 3);
  assert.equal(set.has(1), false);
  assert.deepEqual(set.placed().map((p) => [p.id, p.y]), [[2, 1], [3, 2], [4, 3]]);
  // Same id: replaced, not added; it becomes the newest.
  assert.deepEqual(set.add(track(5), { ...ann(2), text: 'again' }), []);
  assert.equal(set.size, 3);
  assert.deepEqual(set.placed().map((p) => [p.id, p.text]), [[3, 'n3'], [4, 'n4'], [2, 'again']]);
  set.remove([3, 99]);
  assert.equal(set.size, 2);
  set.clear();
  assert.equal(set.size, 0);
  assert.equal(MAX_ANNOTATIONS, 256);
  t.dispose();
});

test('AnnotationSet: prune drops the ones whose row is gone; placed gives the column the text is in now', () => {
  const { t } = terminal({ cols: 20 });
  const set = new AnnotationSet();
  t.write('abcdefghijklmnopqrst0123456789');
  set.add(TrackedRef.track(t, 'active', { x: 15, y: 0 })!, { id: 1, col: 15, length: 3, text: 'one', hidden: false });
  t.write(`${ESC}[2;1H`);
  set.add(TrackedRef.track(t, 'active', { x: 2, y: 3 })!, { id: 2, col: 2, length: 3, text: 'two', hidden: true });
  t.resize(10, 5, 9, 18);
  // Reflowed: the first moved to column 5 of the next row.
  assert.deepEqual(set.placed().map((p) => [p.id, p.col, p.y]), [[1, 5, 1], [2, 2, 4]]);
  assert.deepEqual(set.prune(), []);
  t.write(`${ESC}c`);
  assert.deepEqual(set.prune(), [1, 2]);
  assert.equal(set.size, 0);
  t.dispose();
});

// ---- run geometry -------------------------------------------------------------------------------

test('segmentsInView: a run on one row, a run that wraps, what is above or below the view', () => {
  const p = (id: number, y: number, col: number, length: number) => ({ id, y, col, length, text: `t${id}`, hidden: false });
  const segs = segmentsInView([p(1, 12, 3, 4), p(2, 13, 8, 15), p(3, 2, 0, 5), p(4, 40, 0, 5)], 10, 5, 10);
  assert.deepEqual(
    segs.map((s) => [s.id, s.y, s.start, s.end]),
    [
      [1, 2, 3, 6],
      // 15 cells from column 8 of row 13: 2 on this row, 10 on the next, 3 after that.
      [2, 3, 8, 9],
      [2, 4, 0, 9],
    ],
  );
  // The part of a wrapping run that is above the view is not drawn, the part inside is.
  assert.deepEqual(segmentsInView([p(5, 9, 6, 25)], 10, 5, 10).map((s) => [s.y, s.start, s.end]), [[0, 0, 9], [1, 0, 9], [2, 0, 0]]);
  // A column past the width (after a resize) is the last column.
  assert.deepEqual(segmentsInView([p(6, 0, 50, 1)], 10, 5, 0).map((s) => [s.start, s.end]), [[9, 9]]);
});

test('trimToInk: cut at the last cell with something in it; wide characters take two; empty runs go', () => {
  // Row 2 holds two wide characters, each followed by its spacer cell (shown as a space here).
  const rows = ['ab c     ', '         ', '日 本 '];
  const ink = (y: number, x: number) => {
    const ch = rows[y][x];
    if (!ch || ch === ' ') return 0;
    return y === 2 ? 2 : 1;
  };
  const seg = (y: number, start: number, end: number) => ({ id: 1, y, start, end, text: 't' });
  assert.deepEqual(trimToInk([seg(0, 0, 8)], ink).map((s) => [s.start, s.end]), [[0, 3]]);
  assert.deepEqual(trimToInk([seg(0, 5, 8)], ink), []);
  assert.deepEqual(trimToInk([seg(1, 0, 8)], ink), []);
  assert.deepEqual(trimToInk([seg(2, 0, 8)], ink).map((s) => [s.start, s.end]), [[0, 3]]);
  // A wide character at the end of the run keeps its second cell only if the run has it.
  assert.deepEqual(trimToInk([seg(2, 0, 2)], ink).map((s) => [s.start, s.end]), [[0, 2]]);
});

// ---- a session ---------------------------------------------------------------------------------

class FakeView implements TerminalView {
  active = true;
  visible = true;
  title = '';
  posts: HostToWebview[] = [];
  private onMsg: ((raw: unknown) => void) | undefined;
  post(msg: HostToWebview): void {
    this.posts.push(msg);
  }
  reveal(): void {}
  dispose(): void {}
  onMessage(fn: (raw: unknown) => void): Disposable {
    this.onMsg = fn;
    return { dispose: () => undefined };
  }
  onViewState(): Disposable {
    return { dispose: () => undefined };
  }
  onDispose(): Disposable {
    return { dispose: () => undefined };
  }
  send(msg: unknown): void {
    this.onMsg?.(msg);
  }
}

class FakeSidecar {
  readonly persistent = true;
  spawned = 0;
  checkpoints: { id: number; meta: Record<string, unknown> }[] = [];
  claimed: Claimed | undefined;
  allocateId(): number {
    return 7;
  }
  spawnSession(): void {
    this.spawned++;
  }
  input(): void {}
  resize(): void {}
  ack(): void {}
  kill(): void {}
  forget(): void {}
  queryProcess(): void {}
  decode(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
  checkpoint(id: number, _position: number, meta: object): void {
    this.checkpoints.push({ id, meta: JSON.parse(JSON.stringify(meta)) });
  }
  claim(): Promise<Claimed | undefined> {
    return Promise.resolve(this.claimed);
  }
}

async function start(settings: Record<string, unknown> = {}, opts: { sidecar?: FakeSidecar; options?: CreateOptions; cols?: number; rows?: number } = {}) {
  const sidecar = opts.sidecar ?? new FakeSidecar();
  const messages: string[] = [];
  const read = (section: string, key: string) => settings[`${section}.${key}`];
  const log = { info: () => undefined, warn: () => undefined, error: (m: string) => void messages.push(`ERROR ${m}`) };
  const platform: Platform = {
    os: 'linux',
    setting: <T>(key: string, fallback: T) => (read('codeGty', key) ?? fallback) as T,
    terminalSetting: <T>(key: string, fallback: T) => (read('terminal.integrated', key) ?? fallback) as T,
    webviewConfig: (layers) => buildWebviewConfig(read, 'linux', layers),
    workspaceName: 'ws',
    log,
    clipboard: { readText: async () => '', writeText: async () => undefined },
    windowFocused: () => true,
    colorScheme: () => 'dark',
    showMessage: <T extends MessageItem>(_l: 'info' | 'warning', text: string) => {
      messages.push(text);
      return Promise.resolve<T | undefined>(undefined);
    },
    progress: () => ({ report: () => undefined, done: () => undefined }),
    openLink: async () => undefined,
    setTabColor: () => undefined,
    hostname: () => 'dev-box',
    requestAttention: () => undefined,
  };
  const host: SessionHost = {
    platform,
    extensionVersion: 'test',
    log,
    sidecar: async () => sidecar as unknown as SidecarClient,
    vtModule: () => vtModule,
    planLaunch: () => ({ shell: { command: '/bin/sh', args: [] }, env: {}, cwd: '/', shellIntegration: false }),
    onSessionFocused: () => undefined,
    onSessionClosed: () => undefined,
    onSequence: () => undefined,
    onStatusChanged: () => undefined,
    reopen: () => undefined,
    shuttingDown: false,
  };
  const view = new FakeView();
  const session = new TerminalSession(host, view, 1, opts.options ?? {}, !!opts.options?.claim);
  view.send({ type: 'ready' });
  view.send({ type: 'resize', cols: opts.cols ?? 40, rows: opts.rows ?? 10, cellWidth: 9, cellHeight: 18 });
  for (let i = 0; i < 200 && !(session.id !== 0 && (sidecar.spawned > 0 || sidecar.claimed)); i++) await tick();
  await tick();
  const engine = () => (session as unknown as { engine: HostEngine }).engine;
  const annotationPosts = () => view.posts.filter((p): p is Extract<HostToWebview, { type: 'annotations' }> => p.type === 'annotations');
  return {
    session,
    view,
    sidecar,
    messages,
    engine,
    annotationPosts,
    feed: (text: string) => session.onOutput(bytes(text)),
    close: () => {
      session.kill();
      view.dispose();
    },
  };
}

const items = (s: { annotationPosts(): Extract<HostToWebview, { type: 'annotations' }>[] }): AnnotationItem[] => s.annotationPosts().flatMap((p) => p.add ?? []);

test('AddAnnotation marks from the cursor to the end of the line, and the page is told in stream order', async () => {
  const s = await start();
  s.feed(`line one\r\nab ${osc('AddAnnotation=termseq note')}annotated text`);
  assert.deepEqual(items(s), [{ id: 1, fromBottom: 8, col: 3, length: 37, text: 'termseq note', hidden: false }]);
  // After the output that came before it, before the output that came after it.
  const kinds = s.view.posts.map((p) => (p.type === 'output' ? `output:${Buffer.from(p.data).toString('latin1')}` : p.type === 'annotations' ? 'annotations' : ''));
  const at = kinds.indexOf('annotations');
  assert.ok(at > 0);
  assert.ok(kinds.slice(0, at).some((k) => k.includes('ab ')));
  assert.ok(kinds.slice(at).some((k) => k.includes('annotated text')));
  assert.ok(!kinds.slice(0, at).some((k) => k.includes('annotated text')));
  // The sequence is consumed: nothing of it reaches the screen.
  assert.equal(s.engine().screenText().trim(), 'line one\nab annotated text');
  s.close();
});

test('AddAnnotation shows its message once; AddHiddenAnnotation shows none; at most one a second; none when notifications are off', async () => {
  const s = await start();
  s.feed(`x${osc('AddAnnotation=first note')}`);
  await tick();
  assert.deepEqual(s.messages, [`${s.session.title}: first note`]);
  // Within the interval: marked, but not announced.
  s.feed(`y${osc('AddAnnotation=second note')}`);
  await tick();
  assert.equal(s.messages.length, 1);
  assert.equal(items(s).length, 2);
  s.feed(`z${osc('AddHiddenAnnotation=hidden note')}`);
  await tick();
  assert.equal(s.messages.length, 1);
  assert.deepEqual(items(s).map((i) => [i.text, i.hidden]), [['first note', false], ['second note', false], ['hidden note', true]]);
  // Real time: the interval passes.
  await sleep(ANNOTATION_MESSAGE_INTERVAL_MS + 100);
  s.feed(`w${osc('AddAnnotation=third note')}`);
  await tick();
  assert.deepEqual(s.messages.map((m) => m.replace(`${s.session.title}: `, '')), ['first note', 'third note']);
  s.close();

  const off = await start({ 'codeGty.notifications': 'off' });
  off.feed(`x${osc('AddAnnotation=quiet')}`);
  await tick();
  assert.deepEqual(off.messages, []);
  assert.equal(items(off).length, 1);
  off.close();
});

test('AddAnnotation forms 2 and 3: a length, and a place (1-based, in the active area)', async () => {
  const s = await start();
  s.feed(`\x1b[3;5H${osc('AddHiddenAnnotation=6|with length')}`);
  s.feed(osc('AddHiddenAnnotation=placed|4|10|2'));
  assert.deepEqual(items(s), [
    { id: 1, fromBottom: 7, col: 4, length: 6, text: 'with length', hidden: true },
    { id: 2, fromBottom: 8, col: 9, length: 4, text: 'placed', hidden: true },
  ]);
  // Outside the screen (40 x 10), no text, a place of 0: nothing made.
  s.feed(osc('AddHiddenAnnotation=x|1|41|1'));
  s.feed(osc('AddHiddenAnnotation=x|1|1|11'));
  s.feed(osc('AddHiddenAnnotation=x|1|0|1'));
  s.feed(osc('AddHiddenAnnotation='));
  s.feed(osc('AddHiddenAnnotation'));
  assert.equal(items(s).length, 2);
  // The last column and row are inside.
  s.feed(osc('AddHiddenAnnotation=corner|1|40|10'));
  assert.deepEqual(items(s).at(-1), { id: 3, fromBottom: 0, col: 39, length: 1, text: 'corner', hidden: true });
  s.close();
});

test('AddAnnotation on the alternate screen does nothing; after it the primary screen takes them again', async () => {
  const s = await start();
  s.feed(`${ESC}[?1049h`);
  s.feed(`hi${osc('AddAnnotation=alt note')}`);
  await tick();
  assert.deepEqual(items(s), []);
  assert.deepEqual(s.messages, []);
  s.feed(`${ESC}[?1049l`);
  s.feed(osc('AddHiddenAnnotation=primary note'));
  assert.deepEqual(items(s).map((i) => i.text), ['primary note']);
  s.close();
});

test('a program cannot grow the host: 256 annotations at most, the oldest dropped and the page told', async () => {
  const s = await start();
  for (let i = 0; i < MAX_ANNOTATIONS; i++) s.feed(osc(`AddHiddenAnnotation=n${i}`));
  assert.equal(s.annotationPosts().filter((p) => p.remove).length, 0);
  s.feed(osc('AddHiddenAnnotation=one more'));
  s.feed(osc('AddHiddenAnnotation=and another'));
  const removed = s.annotationPosts().flatMap((p) => p.remove ?? []);
  assert.deepEqual(removed, [1, 2]);
  assert.equal(items(s).length, MAX_ANNOTATIONS + 2);
  // A new webview is told about the 256 that are left, not the dropped ones.
  s.view.posts.length = 0;
  s.view.send({ type: 'ready' });
  await tick();
  const resent = items(s);
  assert.equal(resent.length, MAX_ANNOTATIONS);
  assert.deepEqual([resent[0].text, resent.at(-1)!.text], ['n2', 'and another']);
  // Long text is cut, many cells are capped.
  s.view.posts.length = 0;
  s.feed(osc(`AddHiddenAnnotation=${MAX_ANNOTATION_CELLS * 3}|${'t'.repeat(MAX_ANNOTATION_TEXT * 4)}`));
  const big = items(s)[0];
  assert.equal(big.text.length, MAX_ANNOTATION_TEXT);
  assert.equal(big.length, MAX_ANNOTATION_CELLS);
  s.close();
});

test('a webview made for a running session is told where the annotations are now, scrolled into history or not', async () => {
  const s = await start({}, { rows: 5 });
  s.feed(`top${osc('AddHiddenAnnotation=in history')}`);
  for (let i = 0; i < 12; i++) s.feed(`\r\nrow${i}`);
  s.feed(`\r\nnear${osc('AddHiddenAnnotation=2|on screen')}`);
  const live = items(s);
  assert.deepEqual(live.map((i) => [i.text, i.fromBottom]), [['in history', 4], ['on screen', 0]]);
  // Another webview: the same two, measured from the bottom of the screen as it is now.
  s.view.posts.length = 0;
  s.view.send({ type: 'ready' });
  await tick();
  const kinds = s.view.posts.map((p) => p.type);
  assert.deepEqual(kinds.filter((k) => ['attach', 'annotations'].includes(k)), ['attach', 'annotations']);
  assert.deepEqual(items(s).map((i) => [i.text, i.fromBottom, i.col, i.length]), [['in history', 13, 3, 37], ['on screen', 0, 4, 2]]);
  // Scrolled further: the distance grows with the rows below it.
  s.feed('\r\nmore\r\nmore');
  s.view.posts.length = 0;
  s.view.send({ type: 'ready' });
  await tick();
  assert.deepEqual(items(s).map((i) => i.fromBottom), [15, 2]);
  s.close();
});

test('RIS drops them all; a resize keeps them with their text', async () => {
  const s = await start({}, { cols: 40, rows: 5 });
  s.feed(`0123456789${'abcdefghij'.repeat(2)}${osc('AddHiddenAnnotation=3|late')}`);
  s.view.send({ type: 'resize', cols: 20, rows: 5, cellWidth: 9, cellHeight: 18 });
  await tick();
  s.view.posts.length = 0;
  s.view.send({ type: 'ready' });
  await tick();
  // 30 characters were printed, at column 30 of a 40-column row: after the narrowing the cursor row wrapped.
  assert.equal(items(s).length, 1);
  assert.equal(items(s)[0].text, 'late');
  s.feed(`${ESC}c`);
  s.view.posts.length = 0;
  s.view.send({ type: 'ready' });
  await tick();
  assert.deepEqual(items(s), []);
  // New ones work after it.
  s.feed(osc('AddHiddenAnnotation=after reset'));
  assert.deepEqual(items(s).map((i) => i.text), ['after reset']);
  s.close();
});

test('annotations are not in the checkpoint, and a claimed tab starts without them', async () => {
  const a = await start();
  a.feed(`x${osc('AddHiddenAnnotation=secret note')}`);
  a.session.checkpointNow();
  const meta = a.sidecar.checkpoints.at(-1)!.meta;
  assert.ok(!JSON.stringify(meta).includes('secret note'));
  assert.ok(!Object.keys(meta).some((k) => /annot/i.test(k)));
  a.close();
  const sidecar = new FakeSidecar();
  sidecar.claimed = { cols: 40, rows: 10, pid: 1, exact: false, exited: false, meta: meta as Claimed['meta'], data: bytes('x') };
  const b = await start({}, { sidecar, options: { claim: 7 } });
  b.view.posts.length = 0;
  b.view.send({ type: 'ready' });
  await tick();
  assert.deepEqual(items(b), []);
  b.feed(osc('AddHiddenAnnotation=fresh'));
  assert.deepEqual(items(b).map((i) => i.text), ['fresh']);
  b.close();
});

test('no webview, no message: the annotation is kept for the one that comes', async () => {
  const s = await start();
  // A view that is not ready (its panel was destroyed): nothing is posted.
  (s.session as unknown as { webviewReady: boolean }).webviewReady = false;
  s.view.posts.length = 0;
  s.feed(`abc${osc('AddHiddenAnnotation=waiting')}`);
  assert.deepEqual(s.annotationPosts(), []);
  (s.session as unknown as { webviewReady: boolean }).webviewReady = true;
  s.view.send({ type: 'ready' });
  await tick();
  assert.deepEqual(items(s).map((i) => i.text), ['waiting']);
  s.close();
});

test('the host and a mirror that replays its messages agree where every annotation is, through scrolling, a resize, RIS and a late mirror', async () => {
  const s = await start({}, { cols: 30, rows: 6 });
  const hostSet = () => (s.session as unknown as { annotations: AnnotationSet }).annotations;
  const place = (set: AnnotationSet) => set.placed().map((p) => [p.id, p.y, p.col, p.length, p.text]);
  /** A mirror: its own terminal fed the forwarded bytes, and its own set made from the messages. */
  const mirror = (from: number) => {
    const vt = loadVtSync(vtModule);
    const t = Terminal.create(vt, { cols: 30, rows: 6, scrollbackLines: 1000 });
    const set = new AnnotationSet();
    let seen = from;
    return {
      set,
      sync: () => {
        for (const p of s.view.posts.slice(seen)) {
          if (p.type === 'output') t.write(p.data);
          else if (p.type === 'resized') t.resize(p.cols, p.rows, 9, 18);
          else if (p.type === 'annotations') {
            if (p.remove) set.remove(p.remove);
            if (p.add) placeFromBottom(t, TrackedRef.track(t, 'active', { x: 0, y: t.rows - 1 })!, p.add, set, t.cols);
          }
        }
        seen = s.view.posts.length;
      },
    };
  };
  const m = mirror(0);
  s.feed('plain\r\nabc defg');
  s.feed(osc('AddHiddenAnnotation=first'));
  s.feed('\r\nsecond line here');
  s.feed(osc('AddHiddenAnnotation=4|second'));
  m.sync();
  assert.deepEqual(place(m.set), place(hostSet()));
  assert.equal(m.set.size, 2);
  // Scrolling into history.
  for (let i = 0; i < 20; i++) s.feed(`\r\nrow ${i}`);
  s.feed(osc('AddHiddenAnnotation=in the middle'));
  m.sync();
  assert.deepEqual(place(m.set), place(hostSet()));
  // A resize at a point in the stream reflows the text in both.
  s.view.send({ type: 'resize', cols: 14, rows: 6, cellWidth: 9, cellHeight: 18 });
  await tick();
  s.feed(osc('AddHiddenAnnotation=after resize'));
  m.sync();
  assert.deepEqual(place(m.set), place(hostSet()));
  assert.equal(m.set.size, 4);
  // RIS empties both.
  s.feed(`${ESC}c`);
  m.sync();
  assert.deepEqual(m.set.prune().length, 4);
  hostSet().prune();
  assert.deepEqual(place(hostSet()), []);
  s.close();
});
