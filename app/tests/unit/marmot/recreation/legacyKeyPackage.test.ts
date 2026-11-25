// @vitest-environment node
/**
 * AC-REC-5: a kind-30443 key package published by the deployed legacy build (the S2 fixture) is never passed to the
 * library's invite call and classifies its member as waiting for an update. The check fails closed.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@941design/nostr-events/event';
import { createCredential, createKeyPackageEvent, defaultCapabilities, getKeyPackage, marmotRequiredCapabilitiesExtension } from '@941design/marmot-engine/core';
import { defaultCryptoProvider, generateKeyPackage as mlsGenerateKeyPackage, getCiphersuiteImpl, type Capabilities } from '@941design/marmot-engine/mls';
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { createKeyPackageInviter, isCurrentKeyPackageEvent, type InviteGroup } from '@/src/lib/marmot/invitations';
import { createGroupOpQueue } from '@/src/lib/marmot/send';
import { LEGACY_KEY_PACKAGE } from './recreateHelpers';

const legacyOwner = LEGACY_KEY_PACKAGE.pubkey;

function groupWith(invite: InviteGroup['invite']): InviteGroup {
  return { id: 'g', synced: async () => undefined, leaves: () => [], invite } as unknown as InviteGroup;
}

const lookupOf = (candidates: NostrEvent[]) => ({
  lookup: vi.fn(async () => ({ ok: true as const, candidates, relays: ['wss://r'] })),
});

describe('the legacy key package of the S2 fixture (AC-REC-5)', () => {
  it('is not a current-format key package', () => {
    expect(LEGACY_KEY_PACKAGE.kind).toBe(30443);
    expect(isCurrentKeyPackageEvent(LEGACY_KEY_PACKAGE)).toBe(false);
  });

  it('is never passed to group.invite; the member is reported as unsupported-format', async () => {
    const invite = vi.fn(async () => [{ status: 'delivered' }]);
    const inviter = createKeyPackageInviter({ lookup: lookupOf([LEGACY_KEY_PACKAGE]), queue: createGroupOpQueue(), isUsableCandidate: isCurrentKeyPackageEvent });
    const result = await inviter.inviteByPubkey(groupWith(invite as never), legacyOwner);
    expect(result).toEqual({ error: 'no usable key package', reason: 'unsupported-format', attempts: 0 });
    expect(invite).not.toHaveBeenCalled();
  });

  it.each([
    ['an undecodable event', { ...LEGACY_KEY_PACKAGE, content: 'not-base64!' }],
    ['an empty event', { ...LEGACY_KEY_PACKAGE, content: '' }],
    ['an event without tags', { ...LEGACY_KEY_PACKAGE, tags: [], content: 42 as unknown as string }],
  ])('%s is not current either (fail closed)', async (_label, event) => {
    expect(isCurrentKeyPackageEvent(event as NostrEvent)).toBe(false);
    const invite = vi.fn();
    const result = await createKeyPackageInviter({ lookup: lookupOf([event as NostrEvent]), queue: createGroupOpQueue(), isUsableCandidate: isCurrentKeyPackageEvent })
      .inviteByPubkey(groupWith(invite as never), legacyOwner);
    expect(result).toMatchObject({ error: 'no usable key package', reason: 'unsupported-format' });
    expect(invite).not.toHaveBeenCalled();
  });

  it('a throwing predicate rejects the candidate instead of letting it through', async () => {
    const invite = vi.fn();
    const inviter = createKeyPackageInviter({ lookup: lookupOf([LEGACY_KEY_PACKAGE]), queue: createGroupOpQueue(), isUsableCandidate: () => { throw new Error('boom'); } });
    expect(await inviter.inviteByPubkey(groupWith(invite as never), legacyOwner)).toMatchObject({ reason: 'unsupported-format' });
    expect(invite).not.toHaveBeenCalled();
  });

  it('only the rejected candidates are skipped: a usable one is still offered, newest first', async () => {
    const usable = { ...LEGACY_KEY_PACKAGE, id: 'c'.repeat(64), created_at: LEGACY_KEY_PACKAGE.created_at - 5 } as NostrEvent;
    const invite = vi.fn(async (events: NostrEvent[]) => [{ status: 'delivered', events }]);
    const inviter = createKeyPackageInviter({
      lookup: lookupOf([LEGACY_KEY_PACKAGE, usable]), queue: createGroupOpQueue(),
      isUsableCandidate: (event) => event.id === usable.id,
    });
    const result = await inviter.inviteByPubkey(groupWith(invite as never), legacyOwner);
    expect(result).toMatchObject({ keyPackageEventId: usable.id, attempts: 1 });
    expect(invite).toHaveBeenCalledTimes(1);
    expect(invite.mock.calls[0][0].map((event) => event.id)).toEqual([usable.id]);
  });

  it('without the filter the inviter still offers every candidate (existing behaviour)', async () => {
    const invite = vi.fn(async () => [{ status: 'delivered' }]);
    const result = await createKeyPackageInviter({ lookup: lookupOf([LEGACY_KEY_PACKAGE]), queue: createGroupOpQueue() })
      .inviteByPubkey(groupWith(invite as never), legacyOwner);
    expect(result).toMatchObject({ keyPackageEventId: LEGACY_KEY_PACKAGE.id });
    expect(invite).toHaveBeenCalledTimes(1);
  });
});

describe('a key package that DECODES but lacks the Marmot v2 baseline (library codec, real generated packages)', () => {
  const SECRET = 'a1'.repeat(32);

  async function packageEvent(capabilities: Capabilities): Promise<NostrEvent> {
    const impl = await getCiphersuiteImpl('MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519', defaultCryptoProvider);
    const pubkey = getPublicKey(Uint8Array.from(Buffer.from(SECRET, 'hex')));
    // The raw MLS generator: the engine's own generateKeyPackage re-adds the baseline, so it cannot make a package without it.
    const complete = await mlsGenerateKeyPackage({ credential: createCredential(pubkey), capabilities, cipherSuite: impl });
    const template = await createKeyPackageEvent({ keyPackage: complete.publicPackage, identifier: 'd-slot', relays: ['wss://relay.example'] });
    return finalizeEvent(template as never, Uint8Array.from(Buffer.from(SECRET, 'hex'))) as NostrEvent;
  }
  const required = marmotRequiredCapabilitiesExtension().extensionData;
  const baseline = (): Capabilities => {
    const base = defaultCapabilities();
    return { ...base, extensions: [...new Set([...base.extensions, ...(required.extensionTypes ?? [])])], proposals: [...new Set([...base.proposals, ...(required.proposalTypes ?? [])])] };
  };

  it('control: a package advertising the baseline is current', async () => {
    const event = await packageEvent(baseline());
    expect(getKeyPackage(event)).toBeDefined();
    expect(isCurrentKeyPackageEvent(event)).toBe(true);
  });

  it.each([
    ['an extension type', (c: Capabilities): Capabilities => ({ ...c, extensions: c.extensions.filter((type) => type !== (required.extensionTypes ?? [])[0]) })],
    ['a proposal type', (c: Capabilities): Capabilities => ({ ...c, proposals: c.proposals.filter((type) => type !== (required.proposalTypes ?? [])[0]) })],
    ['every proposal type', (c: Capabilities): Capabilities => ({ ...c, proposals: [] })],
  ])('is rejected when it lacks %s of the baseline, though it decodes, and the inviter never offers it', async (_label, strip) => {
    const event = await packageEvent(strip(baseline()));
    expect(getKeyPackage(event)).toBeDefined(); // decodes with the library codec
    expect(isCurrentKeyPackageEvent(event)).toBe(false);
    const invite = vi.fn();
    const result = await createKeyPackageInviter({ lookup: lookupOf([event]), queue: createGroupOpQueue(), isUsableCandidate: isCurrentKeyPackageEvent })
      .inviteByPubkey(groupWith(invite as never), event.pubkey);
    expect(result).toMatchObject({ error: 'no usable key package', reason: 'unsupported-format' });
    expect(invite).not.toHaveBeenCalled();
  });
});
