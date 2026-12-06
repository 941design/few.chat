import { describe, it, expect } from 'vitest';
import { NDKRelayStatus } from '@nostr-dev-kit/ndk';
import { relayStatusFor, relayStatusCategory } from '@/src/lib/relayStatus';

const pool = (entries: Record<string, NDKRelayStatus>) =>
  new Map(Object.entries(entries).map(([k, status]) => [k, { status }]));

describe('relayStatusFor', () => {
  it('reports Connected for a relay stored under the normalized key, configured without the slash', () => {
    const p = pool({ 'wss://relay.damus.io/': NDKRelayStatus.CONNECTED });
    expect(relayStatusFor(p, 'wss://relay.damus.io')).toBe(NDKRelayStatus.CONNECTED);
  });

  it('reports Connected when configured with the slash', () => {
    const p = pool({ 'wss://relay.damus.io/': NDKRelayStatus.CONNECTED });
    expect(relayStatusFor(p, 'wss://relay.damus.io/')).toBe(NDKRelayStatus.CONNECTED);
  });

  it('falls back to the raw key when the pool stores it unnormalized', () => {
    const p = pool({ 'wss://odd.example': NDKRelayStatus.CONNECTED });
    expect(relayStatusFor(p, 'wss://odd.example')).toBe(NDKRelayStatus.CONNECTED);
  });

  it('passes through a genuinely disconnected status', () => {
    const p = pool({ 'wss://relay.damus.io/': NDKRelayStatus.DISCONNECTED });
    expect(relayStatusFor(p, 'wss://relay.damus.io')).toBe(NDKRelayStatus.DISCONNECTED);
  });

  it('returns undefined for relays not in the pool and unnormalizable input without throwing', () => {
    const p = pool({ 'wss://relay.damus.io/': NDKRelayStatus.CONNECTED });
    expect(relayStatusFor(p, 'wss://other.example')).toBeUndefined();
    expect(() => relayStatusFor(p, 'not a url')).not.toThrow();
    expect(relayStatusFor(p, 'not a url')).toBeUndefined();
    expect(relayStatusFor(p, '')).toBeUndefined();
  });
});

describe('relayStatusCategory', () => {
  const expected: Array<[string, NDKRelayStatus, string]> = [
    ['DISCONNECTING', NDKRelayStatus.DISCONNECTING, 'disconnected'],
    ['DISCONNECTED', NDKRelayStatus.DISCONNECTED, 'disconnected'],
    ['RECONNECTING', NDKRelayStatus.RECONNECTING, 'connecting'],
    ['FLAPPING', NDKRelayStatus.FLAPPING, 'connecting'],
    ['CONNECTING', NDKRelayStatus.CONNECTING, 'connecting'],
    ['CONNECTED', NDKRelayStatus.CONNECTED, 'connected'],
    ['AUTH_REQUESTED', NDKRelayStatus.AUTH_REQUESTED, 'connected'],
    ['AUTHENTICATING', NDKRelayStatus.AUTHENTICATING, 'connected'],
    ['AUTHENTICATED', NDKRelayStatus.AUTHENTICATED, 'connected'],
  ];
  it.each(expected)('%s maps to %s', (_n, status, category) => {
    expect(relayStatusCategory(status)).toBe(category);
  });
  it('undefined is disconnected', () => {
    expect(relayStatusCategory(undefined)).toBe('disconnected');
  });
});
