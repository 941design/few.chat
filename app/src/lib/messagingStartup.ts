// Fixed names only. Never include account identifiers, relay URLs or message data.
type Phase = 'requested' | 'identity' | 'groups' | 'dm-subscribed';

/** First occurrence per document, including across Strict Mode mounts and reconnects. */
export function markMessagingStartup(phase: Phase) {
  try {
    const name = 'few:messaging:' + phase;
    if (!performance.getEntriesByName(name, 'mark').length) performance.mark(name);
  } catch {
    // Missing or restricted User Timing support must never interrupt a session.
  }
}

// Give the browser a chance to process input between evaluating a session
// bundle and mounting its providers. Avoid throttled timers in background tabs.
export function yieldBeforeMount<T>(module: T): Promise<T> {
  if (document.hidden) return Promise.resolve(module);
  return new Promise(resolve => setTimeout(() => resolve(module), 0));
}
