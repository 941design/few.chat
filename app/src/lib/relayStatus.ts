import { NDKRelayStatus, tryNormalizeRelayUrl } from '@nostr-dev-kit/ndk';

/**
 * Look up the pool entry for a configured relay URL.
 *
 * NDK keys `pool.relays` by the *normalized* URL (e.g. trailing slash), so a
 * URL as configured by the user ("wss://relay.example") would miss. Normalize
 * with the same helper NDK uses; fall back to the raw key; tolerate
 * unnormalizable input (returns undefined → caller shows Disconnected).
 */
export function relayStatusFor<S>(
  pool: { get(url: string): { status: S } | undefined },
  url: string,
): S | undefined {
  const normalized = tryNormalizeRelayUrl(url);
  const relay = (normalized ? pool.get(normalized) : undefined) ?? pool.get(url);
  return relay?.status;
}

export type RelayStatusCategory = 'connected' | 'connecting' | 'disconnected';

/**
 * Collapse NDK's relay status enum into a display category.
 * AUTH_REQUESTED/AUTHENTICATING/AUTHENTICATED (6..8) are states of a socket that
 * is open and working (NIP-42), so they count as connected.
 */
export function relayStatusCategory(status: NDKRelayStatus | undefined): RelayStatusCategory {
  if (status === undefined) return 'disconnected';
  if (status >= NDKRelayStatus.CONNECTED) return 'connected';
  if (
    status === NDKRelayStatus.CONNECTING ||
    status === NDKRelayStatus.RECONNECTING ||
    status === NDKRelayStatus.FLAPPING
  ) return 'connecting';
  return 'disconnected';
}
