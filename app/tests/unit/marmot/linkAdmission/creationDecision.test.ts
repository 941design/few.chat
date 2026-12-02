/**
 * The invite dialog's creation-effect decision (S1). These tests pin the decision function (the per-nonce
 * single-attempt guard input, every precondition) and the persist `allowed()` gate. That the component actually
 * calls decideLinkCreation and assigns the guard is pinned by the source scan in createMakerLink.test.ts.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { decideLinkCreation, isLinkCreationStillAllowed } from '@/src/lib/marmot/linkAdmission/creationDecision';
import { createMakerLink } from '@/src/lib/marmot/linkAdmission/createMakerLink';
import { generateLinkKeyPair, type LinkKeyPublish } from '@/src/lib/marmot/linkAdmission/linkKey';
import * as store from '@/src/lib/marmot/inviteLinkStorage';

const RELAYS = ['wss://r1.example'];
const OWNER = 'ab'.repeat(32);
const ready = {
  isOpen: true, nonce: 'n'.repeat(32), startedNonce: '', npub: 'npub1x', ownerPubkey: OWNER, sessionReady: true,
};

describe('decideLinkCreation', () => {
  it('starts once everything is ready', () => {
    expect(decideLinkCreation(ready)).toEqual({ action: 'start' });
  });

  it.each([
    ['closed', { isOpen: false }],
    ['no nonce', { nonce: '' }],
    ['no npub', { npub: undefined }],
    ['no owner', { ownerPubkey: undefined }],
    ['session not ready', { sessionReady: false }],
  ])('skips when %s', (_name, over) => {
    expect(decideLinkCreation({ ...ready, ...over })).toEqual({ action: 'skip' });
  });

  it('skips when an attempt was already started for this nonce', () => {
    expect(decideLinkCreation({ ...ready, startedNonce: ready.nonce })).toEqual({ action: 'skip' });
  });

  it('a new nonce (dialog reopened) starts again', () => {
    expect(decideLinkCreation({ ...ready, startedNonce: 'old' })).toMatchObject({ action: 'start' });
  });

  it('never carries a URL: the decision output has no link material at all', () => {
    expect(Object.keys(decideLinkCreation(ready)).sort()).toEqual(['action']);
  });
});

describe('isLinkCreationStillAllowed', () => {
  const state = { sessionReady: true, mounted: true, ownerPubkey: OWNER, currentNonce: 'n1' };
  const attempt = { nonce: 'n1', candidateOwnerPubkey: OWNER };

  it('allows while the dialog is open on this nonce, with a ready session and the same account', () => {
    expect(isLinkCreationStillAllowed(state, attempt)).toBe(true);
  });
  it('refuses once the dialog closed (current nonce is empty) or moved to another nonce', () => {
    expect(isLinkCreationStillAllowed({ ...state, currentNonce: '' }, attempt)).toBe(false);
    expect(isLinkCreationStillAllowed({ ...state, currentNonce: 'n2' }, attempt)).toBe(false);
  });
  it('refuses once the component unmounted, even though the nonce still matches (an unseen link is not stored)', () => {
    expect(isLinkCreationStillAllowed({ ...state, mounted: false }, attempt)).toBe(false);
  });
  it('compares the account case-insensitively', () => {
    expect(isLinkCreationStillAllowed({ ...state, ownerPubkey: OWNER.toUpperCase() }, attempt)).toBe(true);
  });
  it('refuses when the session went away or the account changed', () => {
    expect(isLinkCreationStillAllowed({ ...state, sessionReady: false }, attempt)).toBe(false);
    expect(isLinkCreationStillAllowed({ ...state, ownerPubkey: 'cd'.repeat(32) }, attempt)).toBe(false);
  });
});

describe('closing the dialog while the publish retries cleans up the orphan 10050', () => {
  beforeEach(async () => { await store.clearAllInviteLinks(); });

  it('the dialog-bound allowed() refuses, nothing is stored, and a link-key deletion is published', async () => {
    const live = { sessionReady: true, mounted: true, ownerPubkey: OWNER, currentNonce: 'n1' };
    const published: Array<{ kind: number; tags: string[][] }> = [];
    const publish: LinkKeyPublish = async (relays, event) => {
      published.push({ kind: event.kind, tags: event.tags });
      if (event.kind === 10050) live.currentNonce = ''; // the dialog closes while the 10050 is in flight
      return Object.fromEntries(relays.map((r) => [r, { ok: true }]));
    };
    const error = await createMakerLink({
      nonce: 'n1', groupId: 'g', groupName: 'G', ownerPubkey: OWNER, adminNpub: 'npub1x', keyPair: generateLinkKeyPair(),
      relays: RELAYS, createdAt: 1_700_000_000_000, publish,
      persist: (link) => store.insertLinkRecordIfAbsent(link, (c) => isLinkCreationStillAllowed(live, { nonce: 'n1', candidateOwnerPubkey: c.ownerPubkey })),
    }).then(() => undefined, (e: unknown) => e);
    expect((error as { outcome?: string }).outcome).toBe('not-allowed');
    expect(await store.getInviteLink('n1')).toBeUndefined();
    expect(published.map((p) => p.kind)).toEqual([10050, 5]);
  });
});
