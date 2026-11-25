/**
 * In-process serialisation and the per-account Web Lock used by the deprecation writers.
 * The overlay writes themselves are atomic IndexedDB transactions (`groupStorage`), so
 * correctness never depends on a lock being available; the lock only keeps two tabs from
 * doing the same claim work twice.
 */

const tails = new Map<string, Promise<unknown>>();

/** FIFO per key; a rejecting task releases the key. */
export function serialByKey<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(() => undefined, () => undefined);
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return result;
}

type LockManagerLike = {
  request<T>(name: string, options: { signal?: AbortSignal }, callback: () => Promise<T>): Promise<T>;
};

/** Longest wait for another tab's claim to release the lock before this tab runs the (idempotent) claim itself. */
const LOCK_WAIT_MS = 3000;

/**
 * Runs `task` while holding the exclusive Web Lock `few-legacy-claim:<account>` (shared by every
 * tab of the origin) and the in-process queue of that name. Where Web Locks are missing,
 * refuse, or are not granted within `waitMs`, `task` still runs: claiming is idempotent and
 * monotonic by construction, the lock is an optimisation, never a gate (and never an
 * unbounded startup delay).
 *
 * Accepted residual: once the 3 s bound lapses, a lease-less tab's standalone invite-context discard
 * (load / discard / save of the contexts store) is not serialised with a live session's context add in
 * another tab, so the two may interleave and the discard may overwrite a just-added context. Contexts are
 * a re-derivable hint (a re-delivered invite re-adds them); no overlay row is affected.
 */
export function withAccountLock<T>(
  account: string, task: () => Promise<T>, locks?: LockManagerLike, waitMs: number = LOCK_WAIT_MS,
): Promise<T> {
  const name = `few-legacy-claim:${account.toLowerCase()}`;
  const manager = locks ?? (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  return serialByKey(name, async () => {
    if (!manager) return task();
    let started = false;
    const waiting = new AbortController();
    const timer = setTimeout(() => waiting.abort(), waitMs);
    try {
      return await manager.request(name, { signal: waiting.signal }, () => { clearTimeout(timer); started = true; return task(); });
    } catch (error) {
      if (started) throw error;
      return task();
    } finally {
      clearTimeout(timer);
    }
  });
}
