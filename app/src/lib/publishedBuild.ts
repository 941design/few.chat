/**
 * The id of the build currently published at this origin (`/version.json`, written by `make build`).
 * Shared by the update checker and the incompatible-wipe build guard so both read it the same way.
 *
 * The response is untrusted input: only a non-empty string `version` is accepted. The request goes to our own
 * origin, carries no credentials and no identifiers, and bypasses every cache.
 */

const PUBLISHED_BUILD_TIMEOUT_MS = 5_000;

interface PublishedBuildOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Aborting it cancels the request and yields `null`. */
  signal?: AbortSignal;
}

/** The published build id, or `null` on every failure (network, non-OK, malformed body, timeout). Never throws. */
export async function fetchPublishedBuildId(options: PublishedBuildOptions = {}): Promise<string | null> {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanup: (() => void) | undefined;
  // The race also bounds a fetch/body read that ignores the abort signal.
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => { controller.abort(); resolve(null); }, options.timeoutMs ?? PUBLISHED_BUILD_TIMEOUT_MS);
    const external = options.signal;
    if (external) {
      const onAbort = () => { controller.abort(); resolve(null); };
      if (external.aborted) onAbort();
      else external.addEventListener('abort', onAbort, { once: true });
      cleanup = () => external.removeEventListener('abort', onAbort);
    }
  });
  async function read(): Promise<string | null> {
    try {
      const res = await doFetch(`/version.json?t=${Date.now()}`, {
        cache: 'no-store', credentials: 'omit', signal: controller.signal,
      });
      if (!res.ok) {
        // An unread body keeps the connection open (it never reaches network-idle), so drain it.
        await res.body?.cancel();
        return null;
      }
      const data: unknown = await res.json();
      const version = (data as { version?: unknown } | null)?.version;
      return typeof version === 'string' && version !== '' ? version : null;
    } catch {
      return null;
    }
  }
  try {
    return await Promise.race([read(), timedOut]);
  } finally {
    clearTimeout(timer);
    cleanup?.();
  }
}
