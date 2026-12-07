/**
 * ONE time allowance for everything a single hook invocation may spend waiting on the queue's
 * write lock (the first-contact schema upgrade, the enqueue, the drainer-spawn claim). Each of
 * those sites has a budget of its own, and they used to ADD UP: a SessionEnd that met a held
 * lock at every step reached ~1.8 s, past the ~1.5 s Claude Code allows a hook. A site now
 * waits `min(its own budget, time left on the deadline)`, so the total retry time of a hook is
 * bounded by the deadline however many sites retry. Monotonic, so a wall-clock step cannot
 * stretch it.
 *
 * The bound is on RETRY time. An attempt that has already started still waits at most one
 * busy timeout (100 ms), and the first attempt of every site always happens (the uncontended
 * path is never refused), so the hard ceiling is the deadline plus one busy timeout per site
 * reached after it ran out; in practice the first site to meet a held lock spends the
 * allowance and the hook then gives up (or skips the optional work) at once.
 */
export type Deadline = {
  /** Milliseconds left; 0 once spent, never negative. */
  remaining(): number;
};

/** Total lock-wait allowance of one hook, measured from `createDeadline` (the hook's entry). */
export const HOOK_DEADLINE_MS = 950;

export function createDeadline(totalMs = HOOK_DEADLINE_MS): Deadline {
  const end = performance.now() + totalMs;
  return {
    remaining() {
      return Math.max(0, end - performance.now());
    },
  };
}
