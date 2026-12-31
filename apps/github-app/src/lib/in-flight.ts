/**
 * The webhook handlers that are still running after their 202 went out.
 *
 * A delivery is acknowledged first and processed in a detached promise, so nothing
 * awaited that work: a SIGTERM during a merge burst killed it mid-flight and the
 * delivery stayed `received` until someone redelivered it by hand. Shutdown now waits
 * for this set (see index.ts).
 */
const inFlight = new Set<Promise<unknown>>();

/** Register detached work so shutdown can wait for it. Returns the same promise. */
export function trackInFlight<T>(work: Promise<T>): Promise<T> {
  inFlight.add(work);
  const done = (): void => {
    inFlight.delete(work);
  };
  work.then(done, done);
  return work;
}

export function inFlightCount(): number {
  return inFlight.size;
}

/**
 * Wait until nothing is in flight, or `graceMs` has passed. Work registered while
 * waiting is waited for too. Resolves true when the set drained.
 */
export async function drainInFlight(graceMs: number): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  while (inFlight.size > 0) {
    const left = deadline - Date.now();
    if (left <= 0) {
      return false;
    }
    await Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise((resolve) => setTimeout(resolve, left)),
    ]);
  }
  return true;
}
