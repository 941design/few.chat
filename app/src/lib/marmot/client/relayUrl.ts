export function canonicalRelayUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^wss?:\/\//.test(value.trim())) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === 'ws:' || url.protocol === 'wss:') && !url.username && !url.password && !url.hash) {
      return url.href;
    }
  } catch {
    // Ignore malformed entries without losing other valid relays.
  }
}
