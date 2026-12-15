/**
 * How long a tmux call may take before it is given up (best effort: the pane may be gone). One object, so a test on a
 * loaded machine can raise them (test/approval.test.ts, test/child.test.ts): a fake tmux's shell may start slower than
 * any real call. Its own module: the child's modules use it without importing tmux.ts.
 */
export const TMUX_TIMEOUT = { callMs: 2000, writeMs: 5000 };
