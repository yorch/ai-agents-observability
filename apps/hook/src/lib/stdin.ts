/** Give up when nothing has arrived for this long... */
const STDIN_IDLE_MS = 100;
/** ...or when the whole read has taken this long (a large payload is written in many pieces). */
const STDIN_TOTAL_MS = 2_000;
/**
 * A tool result (an image, a large file) is routinely over 1 MB, and an event keeps only
 * its byte counts, so the cap guards against a runaway writer, not against real payloads.
 */
export const MAX_STDIN_BYTES = 16 * 1024 * 1024;

export type StdinResult =
  | { kind: 'ok'; text: string }
  | { kind: 'empty' }
  | { kind: 'timeout' }
  | { kind: 'overflow' }
  | { kind: 'error' };

// Streams stdin, enforcing an idle timeout, a total timeout AND a hard byte cap.
// Critically:
//   * cancels the underlying read on timeout/overflow so it can't keep draining;
//   * clears the timeout on the fast path so the orphan timer doesn't hold the
//     event loop open past the <10ms budget (this is the common case — most
//     hook payloads drain in well under a millisecond);
//   * distinguishes "empty stdin" from "timeout" from "error" so the caller
//     can decide whether to enqueue, drop, or surface — see hook-entry.ts.
export async function readStdinBounded(): Promise<StdinResult> {
  const reader = Bun.stdin.stream().getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  let overflowed = false;

  const cancel = (reason: string) =>
    reader.cancel(reason).catch(() => {
      // Cancel failures are non-fatal — caller has already gotten what we have.
    });

  // One timer, re-armed only when it fires after bytes arrived, so a chunk costs nothing.
  const startedAt = performance.now();
  let lastByteAt = startedAt;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise<'timeout'>((resolve) => {
    const arm = (ms: number): void => {
      timeoutHandle = setTimeout(() => {
        const now = performance.now();
        const left = Math.min(
          STDIN_IDLE_MS - (now - lastByteAt),
          STDIN_TOTAL_MS - (now - startedAt),
        );
        if (left <= 1) {
          resolve('timeout');
        } else {
          arm(left);
        }
      }, ms);
    };
    arm(STDIN_IDLE_MS);
  });

  try {
    while (true) {
      const next = await Promise.race([reader.read(), timer]);
      if (next === 'timeout') {
        timedOut = true;
        await cancel('timeout');
        break;
      }
      if (next.done) {
        break;
      }
      lastByteAt = performance.now();
      if (next.value.byteLength > MAX_STDIN_BYTES - total) {
        overflowed = true;
        await cancel('byte-cap');
        break;
      }
      chunks.push(next.value);
      total += next.value.byteLength;
    }
  } catch {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    await cancel('read-error');
    return { kind: 'error' };
  }

  if (timeoutHandle !== undefined) {
    clearTimeout(timeoutHandle);
  }

  if (overflowed) {
    return { kind: 'overflow' };
  }
  // A host that sent its payload but never closed the pipe times out too: hand over what
  // came, and let the JSON parse decide whether it was complete.
  if (timedOut && total === 0) {
    return { kind: 'timeout' };
  }
  if (total === 0) {
    return { kind: 'empty' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { kind: 'ok', text: new TextDecoder('utf-8').decode(merged) };
}
