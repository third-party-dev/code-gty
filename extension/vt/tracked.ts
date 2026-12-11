// Tracked grid references: a position in a terminal's grid that follows its
// text. When the text scrolls into history the reference goes with it, a
// resize reflows it with the text around it, and it goes empty when its row
// is erased (RIS, `CSI 3 J` for a row in history) or trimmed from the
// scrollback. A tracked reference belongs to the terminal that made it and
// is not part of a snapshot: an engine restored from one starts with none.
//
// Only the primary screen is meaningful. libghostty-vt answers for the
// active screen, so while the alternate screen shows, a reference made on
// the primary one gives coordinates that mean nothing there: callers check
// `Terminal.altScreen` and neither make nor read references then.

import { E, OK, S, Vt } from './core';
import { Coord, PointSpace, writePoint } from './selection';
import type { Terminal } from './terminal';

/** Whether the loaded libghostty-vt module exports tracked references. */
export function trackedRefsSupported(vt: Vt): boolean {
  const ex = vt.ex as unknown as Record<string, unknown>;
  return ['ghostty_terminal_grid_ref_track', 'ghostty_tracked_grid_ref_point', 'ghostty_tracked_grid_ref_has_value', 'ghostty_tracked_grid_ref_free'].every((n) => typeof ex[n] === 'function');
}

const TAG: Partial<Record<PointSpace, number>> = {
  active: E.GhosttyPointTag.ACTIVE,
  screen: E.GhosttyPointTag.SCREEN,
  history: E.GhosttyPointTag.HISTORY,
};

export class TrackedRef {
  private handle: number;

  private constructor(
    private readonly vt: Vt,
    handle: number,
  ) {
    this.handle = handle;
  }

  /** Tracks the cell at `c` of `space` ('active' or 'screen'); undefined when it is outside the grid. */
  static track(term: Terminal, space: 'active' | 'screen', c: Coord): TrackedRef | undefined {
    const vt = term.vt;
    if (term.isDisposed || !trackedRefsSupported(vt)) return undefined;
    const handle = vt.withScratch((take) => {
      const p = take(S.GhosttyPoint.size);
      vt.u8.fill(0, p, p + S.GhosttyPoint.size);
      writePoint(vt, p, space, c);
      const out = take(4, 4);
      return vt.ex.ghostty_terminal_grid_ref_track(term.handle, p, out) === OK ? vt.dv.getUint32(out, true) : 0;
    });
    return handle ? new TrackedRef(vt, handle) : undefined;
  }

  /** False once its row is gone (erased or trimmed), or after `dispose`. */
  get alive(): boolean {
    return this.handle !== 0 && this.vt.ex.ghostty_tracked_grid_ref_has_value(this.handle) === 1;
  }

  /** Where the cell is now, in `space`; undefined if it is gone or not in that space (history, say, for 'active'). */
  point(space: 'active' | 'screen' | 'history'): Coord | undefined {
    if (!this.handle) return undefined;
    const vt = this.vt;
    return vt.withScratch((take) => {
      const out = take(S.GhosttyPointCoordinate.size, 4);
      if (vt.ex.ghostty_tracked_grid_ref_point(this.handle, TAG[space]!, out) !== OK) return undefined;
      return { x: vt.dv.getUint16(out + S.GhosttyPointCoordinate.f.x, true), y: vt.dv.getUint32(out + S.GhosttyPointCoordinate.f.y, true) };
    });
  }

  dispose(): void {
    if (!this.handle) return;
    this.vt.ex.ghostty_tracked_grid_ref_free(this.handle);
    this.handle = 0;
  }
}
