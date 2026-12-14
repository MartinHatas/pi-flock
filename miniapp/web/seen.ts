/**
 * MA-13: a child shown in the app is seen, as the TUI's dashboard marks it (DX-3): after SEEN_DWELL_MS on its screen,
 * never on a swipe past. DOM-free (test/miniapp-seen*.test.ts); app.ts calls `show` on every render.
 */

export const SEEN_DWELL_MS = 1500;

type Shown = { sessionId: string; child: string };
type Options = {
  send: (sessionId: string, child: string) => void;
  /** rv-58: checked as it is sent (Telegram has the app active, the session can act): no, and nothing goes. */
  may?: (sessionId: string) => boolean;
  ms?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/**
 * rv-58: the child a render shows that may count as looked at: its screen, the app visible and active in Telegram
 * (another Mini App tab deactivates it without hiding the document), its session able to act.
 */
export function seenTarget(route: { view: string; id?: string; child?: string }, env: { visible: boolean; active: boolean; blocked: (id: string) => string | undefined }): Shown | undefined {
  if (route.view !== "child" || !route.id || !route.child || !env.visible || !env.active || env.blocked(route.id)) return undefined;
  return { sessionId: route.id, child: route.child };
}

export class SeenDwell {
  private readonly o: Required<Options>;
  private key?: string;
  private timer?: unknown;
  /** rv-58: the unread (its newest event's time) already sent for in this visit: a later one is new. */
  private sentFor?: number;
  /** The newest unread shown, sent for when the dwell ends. */
  private latest?: number;

  constructor(options: Options) {
    this.o = {
      may: () => true,
      ms: SEEN_DWELL_MS,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      ...options,
    };
  }

  /**
   * The child screen shown now (undefined: none, or it can't count: seenTarget), and its `unreadAt` (undefined: the TUI
   * has it seen; an older Pi's plain flag: 0).
   */
  show(at: Shown | undefined, unreadAt: number | undefined): void {
    const key = at ? `${at.sessionId}\n${at.child}` : undefined;
    if (key !== this.key) {
      this.stop();
      this.key = key;
      this.sentFor = undefined;
    }
    if (!at) return;
    if (unreadAt === undefined) {
      this.stop();
      this.sentFor = undefined;
      return;
    }
    this.latest = unreadAt;
    if ((this.sentFor !== undefined && unreadAt <= this.sentFor) || this.timer !== undefined) return;
    this.timer = this.o.setTimer(() => {
      this.timer = undefined;
      // Rechecked now: deactivated, hidden or blocked since it was armed: nothing goes (the next render arms again).
      if (!this.o.may(at.sessionId)) return;
      this.sentFor = this.latest;
      this.o.send(at.sessionId, at.child);
    }, this.o.ms);
  }

  private stop(): void {
    if (this.timer !== undefined) this.o.clearTimer(this.timer);
    this.timer = undefined;
  }
}
