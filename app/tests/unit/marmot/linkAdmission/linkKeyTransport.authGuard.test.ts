// @vitest-environment node
/**
 * The AUTH signer's guard of one link key's transport (AC-RECV-2): it may sign a kind-22242 response for a relay of the
 * link's relay set on an open transport, and nothing else.
 */
import { describe, expect, it } from 'vitest';
import { isAuthTemplateAllowed, normalizedSet } from '@/src/lib/marmot/linkAdmission/linkKeyTransport';

const approved = normalizedSet(['wss://relay.example', 'wss://Other.Example:443/']);
const auth = (relay?: string, kind = 22242) => ({ kind, tags: relay === undefined ? [['challenge', 'abc']] : [['relay', relay], ['challenge', 'abc']] });

describe('isAuthTemplateAllowed', () => {
  it('accepts a 22242 for an approved relay, in any spelling that normalises to it', () => {
    expect(isAuthTemplateAllowed(auth('wss://relay.example'), approved, false)).toBe(true);
    expect(isAuthTemplateAllowed(auth('wss://relay.example/'), approved, false)).toBe(true);
    expect(isAuthTemplateAllowed(auth('WSS://Relay.Example'), approved, false)).toBe(true);
    expect(isAuthTemplateAllowed(auth('wss://other.example'), approved, false)).toBe(true);
  });

  it('rejects any other kind, even for an approved relay (it cannot sign a publishable event)', () => {
    for (const kind of [1, 0, 1059, 21065, 22241, 22243]) expect(isAuthTemplateAllowed(auth('wss://relay.example', kind), approved, false)).toBe(false);
  });

  it('rejects a 22242 for a relay outside the set, and one with no (or an unusable) relay tag', () => {
    expect(isAuthTemplateAllowed(auth('wss://evil.example'), approved, false)).toBe(false);
    expect(isAuthTemplateAllowed(auth('wss://relay.example.evil'), approved, false)).toBe(false);
    expect(isAuthTemplateAllowed(auth(undefined), approved, false)).toBe(false);
    expect(isAuthTemplateAllowed(auth(''), approved, false)).toBe(false);
    expect(isAuthTemplateAllowed(auth('not a url'), approved, false)).toBe(false);
    expect(isAuthTemplateAllowed({ kind: 22242, tags: [['challenge', 'abc']] }, new Set(), false)).toBe(false);
  });

  it('rejects every template once the transport is closed', () => {
    expect(isAuthTemplateAllowed(auth('wss://relay.example'), approved, true)).toBe(false);
    expect(isAuthTemplateAllowed(auth('wss://relay.example', 1), approved, true)).toBe(false);
  });
});
