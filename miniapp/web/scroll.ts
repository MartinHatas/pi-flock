/**
 * The session screen's scrolling (DOM-free: test/miniapp-scroll.test.ts). One page scroll with a sticky top (header and
 * segments) and the fixed compose bar; per segment where it opens and where it was; the Lead segment's new messages
 * followed at the bottom, else counted on a "↓ New messages" pill.
 */

/** This close to the bottom counts as at the bottom (a reply then follows into view). */
export const NEAR_BOTTOM_PX = 80;
/** Further than this from the top (one screen) shows "⤒ Earlier" in the Lead segment. */
export const FAR_FROM_TOP_SCREENS = 1;

export type Place = { y: number; atBottom: boolean };
export type OpenAt = "bottom" | "top" | number;

/** The page is (about) at its bottom. */
export const nearBottom = (y: number, viewport: number, height: number, slack = NEAR_BOTTOM_PX) => y + viewport >= height - slack;

/**
 * Where a segment opens: the Lead at its newest message unless it was left scrolled up (then there); every other
 * segment at its top, or where it was left in this visit.
 */
export function openAt(seg: string, saved: Place | undefined): OpenAt {
  if (seg === "lead") return !saved || saved.atBottom ? "bottom" : saved.y;
  return saved ? saved.y : "top";
}

/** In memory for the app's life: each session's segments' places, and its last segment. */
export class ScrollMemory {
  private readonly places = new Map<string, Place>();
  private readonly segs = new Map<string, string>();
  private key = (sessionId: string, seg: string) => `${sessionId}\n${seg}`;

  save(sessionId: string, seg: string, place: Place): void {
    this.places.set(this.key(sessionId, seg), place);
    this.segs.set(sessionId, seg);
  }

  /** The segment shown last (switching counts, before any scroll). */
  chose(sessionId: string, seg: string): void {
    this.segs.set(sessionId, seg);
  }

  place(sessionId: string, seg: string): Place | undefined {
    return this.places.get(this.key(sessionId, seg));
  }

  lastSegment(sessionId: string): string | undefined {
    return this.segs.get(sessionId);
  }

  /** Where `seg` of this session opens now. */
  openAt(sessionId: string, seg: string): OpenAt {
    return openAt(seg, this.place(sessionId, seg));
  }
}

/**
 * The Lead segment's new messages while it is open: at the bottom they are followed (scrolled into view); scrolled up,
 * they are counted on the pill instead of jumping. Reaching the bottom (or the pill's tap) clears it.
 */
export class NewMessages {
  private readonly counts = new Map<string, number>();

  /** `n` new messages from the lead arrived in the open segment. */
  arrived(sessionId: string, n: number, atBottom: boolean): "follow" | "pill" | "none" {
    if (n <= 0) return "none";
    if (atBottom) {
      this.counts.delete(sessionId);
      return "follow";
    }
    this.counts.set(sessionId, (this.counts.get(sessionId) ?? 0) + n);
    return "pill";
  }

  /** At the bottom (scrolled there, or the pill tapped): true when a pill went. */
  reachedBottom(sessionId: string): boolean {
    return this.counts.delete(sessionId);
  }

  pill(sessionId: string): string | undefined {
    const n = this.counts.get(sessionId) ?? 0;
    return n ? `↓ ${n} new message${n === 1 ? "" : "s"}` : undefined;
  }
}

/**
 * "Load earlier" (or a gap filled) adds bubbles above: the first bubble in view keeps its place. `before`: its key and
 * top before the render; `after`: its top now. The scroll to add (0: nothing moved, or it is gone).
 */
export const anchorShift = (before: { key: string; top: number } | undefined, after: number | undefined) => (before && after !== undefined ? after - before.top : 0);
