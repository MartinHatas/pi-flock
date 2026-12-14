/**
 * MA-13: a child shown in the app is seen, as the TUI's dashboard marks it (DX-3): after SEEN_DWELL_MS on its screen,
 * never on a swipe past. DOM-free (test/miniapp-seen.test.ts); app.ts calls `show` on every render.
 */

export const SEEN_DWELL_MS = 1500;

type Shown = { sessionId: string; child: string };
type Options = {
  send: (sessionId: string, child: string) => void;
  ms?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

export class SeenDwell {
  private readonly o: Required<Options>;
  private key?: string;
  private timer?: unknown;
  /** Sent for this visit's unread (again once the snapshot says seen and new events come). */
  private sent = false;

  constructor(options: Options) {
    this.o = {
      ms: SEEN_DWELL_MS,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      ...options,
    };
  }

  /** The child screen shown now (undefined: none, or the app hidden), and whether the TUI has it unread. */
  show(at: Shown | undefined, unread: boolean): void {
    const key = at ? `${at.sessionId}\n${at.child}` : undefined;
    if (key !== this.key) {
      this.stop();
      this.key = key;
      this.sent = false;
    }
    if (!at) return;
    if (!unread) {
      this.stop();
      this.sent = false;
      return;
    }
    if (this.sent || this.timer !== undefined) return;
    this.timer = this.o.setTimer(() => {
      this.timer = undefined;
      this.sent = true;
      this.o.send(at.sessionId, at.child);
    }, this.o.ms);
  }

  private stop(): void {
    if (this.timer !== undefined) this.o.clearTimer(this.timer);
    this.timer = undefined;
  }
}
