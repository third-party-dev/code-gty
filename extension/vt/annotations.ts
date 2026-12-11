// Annotations (OSC 1337 AddAnnotation, AddHiddenAnnotation; PLAN-osc1337-osc50-control
// §5.6): a note on a run of cells that stays with its text. The host engine
// and the webview's mirror each keep their own set, made of tracked grid
// references (tracked.ts), because the references belong to one terminal and
// are not part of a snapshot.
//
// The limits are what keeps a program's output from using memory: at most
// MAX_ANNOTATIONS per tab (the oldest is dropped for a new one), each text at
// most MAX_ANNOTATION_TEXT characters, each run at most MAX_ANNOTATION_CELLS.

import type { Terminal } from './terminal';
import { TrackedRef } from './tracked';

export const MAX_ANNOTATIONS = 256;
/** UTF-16 code units, after controls are removed. */
export const MAX_ANNOTATION_TEXT = 1024;
export const MAX_ANNOTATION_CELLS = 4096;

export interface Annotation {
  /** Chosen by the host; the webview uses the host's, so the host can remove one. */
  id: number;
  /** The column the run starts in. */
  col: number;
  /** Cells in the run, counted along the rows from `col`, wrapping at the right edge. */
  length: number;
  text: string;
  /** AddHiddenAnnotation: the same mark and tooltip, but no message was shown. */
  hidden: boolean;
}

/** An annotation and the screen row (history and active area together, from the top) it starts on. */
export interface PlacedAnnotation extends Annotation {
  y: number;
}

/** Removes controls and anything that can disguise text, trims, and cuts the text at the cap (never inside a surrogate pair). */
export function cleanAnnotationText(s: string): string {
  let t = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').trim();
  if (t.length > MAX_ANNOTATION_TEXT) {
    let end = MAX_ANNOTATION_TEXT;
    const last = t.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    t = t.slice(0, end);
  }
  return t;
}

interface Entry extends Annotation {
  ref: TrackedRef;
}

export class AnnotationSet {
  private readonly entries = new Map<number, Entry>();

  constructor(private readonly max = MAX_ANNOTATIONS) {}

  get size(): number {
    return this.entries.size;
  }

  has(id: number): boolean {
    return this.entries.has(id);
  }

  /** Adds an annotation (a repeated id replaces the earlier one). Returns the ids dropped to stay within the cap. */
  add(ref: TrackedRef, a: Annotation): number[] {
    this.entries.get(a.id)?.ref.dispose();
    this.entries.delete(a.id);
    this.entries.set(a.id, { ...a, ref });
    const dropped: number[] = [];
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value!;
      this.entries.get(oldest)!.ref.dispose();
      this.entries.delete(oldest);
      dropped.push(oldest);
    }
    return dropped;
  }

  remove(ids: Iterable<number>): void {
    for (const id of ids) {
      this.entries.get(id)?.ref.dispose();
      this.entries.delete(id);
    }
  }

  /** Drops the annotations whose row is gone (erased or trimmed from the scrollback). Returns their ids. */
  prune(): number[] {
    const gone: number[] = [];
    for (const [id, e] of this.entries) {
      if (!e.ref.alive) {
        e.ref.dispose();
        this.entries.delete(id);
        gone.push(id);
      }
    }
    return gone;
  }

  /**
   * Where each one is now, oldest first, with the column it is in now (a
   * resize reflows the text, so it is not always the column it began in).
   * Those with no position (not on the primary screen) are left out.
   */
  placed(): PlacedAnnotation[] {
    const out: PlacedAnnotation[] = [];
    for (const e of this.entries.values()) {
      const p = e.ref.point('screen');
      if (p) out.push({ id: e.id, col: p.x, length: e.length, text: e.text, hidden: e.hidden, y: p.y });
    }
    return out;
  }

  clear(): void {
    for (const e of this.entries.values()) e.ref.dispose();
    this.entries.clear();
  }

  dispose(): void {
    this.clear();
  }
}

/** The part of a run on one viewport row: inclusive columns. */
export interface Segment {
  id: number;
  y: number;
  start: number;
  end: number;
  text: string;
}

/**
 * The parts of the runs that are in view, row by row. `offset` is the screen
 * row the viewport starts at. A run that does not fit on its first row goes
 * on along the next ones, `cols` cells to a row.
 */
export function segmentsInView(placed: readonly PlacedAnnotation[], cols: number, rows: number, offset: number): Segment[] {
  const out: Segment[] = [];
  for (const a of placed) {
    const first = Math.min(a.col, cols - 1);
    const lastRow = a.y + Math.floor((first + a.length - 1) / cols);
    if (lastRow < offset || a.y >= offset + rows) continue;
    for (let y = Math.max(a.y, offset); y <= Math.min(lastRow, offset + rows - 1); y++) {
      const k = y - a.y;
      const start = k === 0 ? first : 0;
      const end = Math.min(cols - 1, first + a.length - 1 - k * cols);
      if (end >= start) out.push({ id: a.id, y: y - offset, start, end, text: a.text });
    }
  }
  return out;
}

/**
 * Cuts each segment back to its last cell with something in it (`ink` says how many
 * columns the cell at a row and column fills: 0 for an empty one, 2 for a wide
 * character), so a run that reaches to the end of the line marks the text, not the
 * empty cells after it. A segment with nothing in it is dropped.
 */
export function trimToInk(segments: readonly Segment[], ink: (y: number, x: number) => number): Segment[] {
  const out: Segment[] = [];
  for (const s of segments) {
    for (let x = s.end; x >= s.start; x--) {
      const w = ink(s.y, x);
      if (w > 0) {
        out.push({ ...s, end: Math.max(x, Math.min(s.end, x + w - 1)) });
        break;
      }
    }
  }
  return out;
}

/** An annotation as the host sends it: where it is measured from the bottom row of the screen. */
export type AnnotationFromBottom = Annotation & { fromBottom: number };

/**
 * Makes the mirror's own references for annotations the host described.
 * `anchor` is a reference to the bottom row of the screen taken when the
 * description arrived (and is freed here): rows are counted up from where it
 * is now, so the result is right even when the terminal has scrolled, or
 * restored more history, since. Items whose row is gone are dropped.
 */
export function placeFromBottom(term: Terminal, anchor: TrackedRef, items: readonly AnnotationFromBottom[], set: AnnotationSet, cols: number): void {
  const bottom = anchor.point('screen');
  anchor.dispose();
  if (!bottom) return;
  for (const i of items) {
    const y = bottom.y - i.fromBottom;
    if (y < 0) continue;
    const col = Math.min(i.col, cols - 1);
    const ref = TrackedRef.track(term, 'screen', { x: col, y });
    if (ref) set.add(ref, { id: i.id, col, length: Math.min(Math.max(1, i.length), MAX_ANNOTATION_CELLS), text: cleanAnnotationText(i.text), hidden: !!i.hidden });
  }
}
