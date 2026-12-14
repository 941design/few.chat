import 'fake-indexeddb/auto';
import { runInviteExpirySweep } from '@/src/lib/marmot/inviteExpirySweep';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  claimOwnerlessInviteLinks, clearAllInviteLinks, clearOwnerlessInviteLinks, clearInviteLinksForGroup, DAY_MS, deleteInviteLink, isExpired,
  expireLinkToStub, getInviteLink, loadAllInviteLinks, incrementInviteLinkUsage, insertLinkRecordIfAbsent,
  legacyInviteLinkOwners, loadInviteLinks, markInviteLinkExpiryAcknowledged, markInviteLinkExpiryNotified,
  pruneExpiredStubs, saveInviteLink, updateInviteLinkLabel, type InviteLink,
} from '@/src/lib/marmot/inviteLinkStorage';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const nonce = '1234'.repeat(8);
const groupId = 'club';
const record = (ownerPubkey?: string): InviteLink => ({
  nonce, groupId, ownerPubkey, makerPubkey: A, createdAt: 1, expiresAt: DAY_MS + 1, usageCount: 0,
  expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: '12'.repeat(32), relays: ['wss://relay.example'],
});

// The fixtures are dated near the epoch; pin the clock inside their stub-retention window.
beforeEach(async () => { vi.spyOn(Date, 'now').mockReturnValue(DAY_MS); await clearAllInviteLinks(); });
afterEach(() => { vi.restoreAllMocks(); });

it('keeps label, usage, expiry flags, stubs and group removal independent for the same nonce', async () => {
  await expect(insertLinkRecordIfAbsent(record(A), undefined, A)).resolves.toBe('inserted');
  await expect(insertLinkRecordIfAbsent(record(B), undefined, B)).resolves.toBe('inserted');
  await Promise.all([
    updateInviteLinkLabel(nonce, 'Other admin', B),
    incrementInviteLinkUsage(nonce, B),
    markInviteLinkExpiryNotified(nonce, undefined, B),
    markInviteLinkExpiryAcknowledged(nonce, undefined, B),
  ]);
  expect(await getInviteLink(nonce, B)).toMatchObject({ label: 'Other admin', usageCount: 1, expiryNotified: true, expiryAcknowledged: true });
  expect(await getInviteLink(nonce, A)).toEqual(record(A));

  await expireLinkToStub(nonce, DAY_MS + 1, undefined, B);
  expect(await getInviteLink(nonce, B)).toMatchObject({ expiredStub: true });
  expect(await getInviteLink(nonce, A)).toEqual(record(A));
  expect(await pruneExpiredStubs(4 * DAY_MS, A)).toBe(0);
  expect(await pruneExpiredStubs(4 * DAY_MS, B)).toBe(1);
  await insertLinkRecordIfAbsent(record(B), undefined, B);
  await clearInviteLinksForGroup(groupId, B);
  expect(await loadInviteLinks(groupId, B)).toEqual([]);
  expect(await loadInviteLinks(groupId, A)).toEqual([record(A)]);
});

it('preserves a named legacy owner when another admin loads and stores the same nonce first', async () => {
  const previous = { ...record(B), label: 'Saved label', usageCount: 3, expiryNotified: true };
  await saveInviteLink(previous);
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  expect(await getInviteLink(nonce, A)).toBeUndefined();
  expect(await getInviteLink(nonce, B)).toEqual(previous);
  await insertLinkRecordIfAbsent(record(A), undefined, A);
  await expect(insertLinkRecordIfAbsent(record(B), undefined, B)).resolves.toBe('exists-same');
  expect(await legacyInviteLinkOwners(groupId)).toEqual(new Map([[nonce, B]]));
  await clearInviteLinksForGroup(groupId, A);
  expect(await getInviteLink(nonce, B)).toEqual(previous);
});

it('copies an ownerless legacy link per account only after the roster check succeeds', async () => {
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, A, () => false);
  expect(await getInviteLink(nonce, A)).toBeUndefined();
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  expect(await getInviteLink(nonce, B)).toEqual(record(B));
  expect(await getInviteLink(nonce, A)).toEqual(record(A));
});

it('does not expose a shadowed legacy key after the current copy expires and is pruned', async () => {
  await saveInviteLink(record());
  await insertLinkRecordIfAbsent(record(B), undefined, B);
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  await expireLinkToStub(nonce, DAY_MS + 1, undefined, B);
  expect(await getInviteLink(nonce, B)).toMatchObject({ expiredStub: true });
  expect(await getInviteLink(nonce, B)).not.toHaveProperty('privateKey');
  expect(await getInviteLink(nonce)).toMatchObject({ expiredStub: true });
  expect(await getInviteLink(nonce)).not.toHaveProperty('privateKey');
  expect(await pruneExpiredStubs(4 * DAY_MS, B)).toBe(1);
  expect(await getInviteLink(nonce, B)).toBeUndefined();
});

it('keeps an account stub instead of re-copying the legacy key when attribution happens after that account expired the link', async () => {
  await insertLinkRecordIfAbsent(record(B), undefined, B);
  await expireLinkToStub(nonce, DAY_MS + 1, undefined, B);
  vi.spyOn(Date, 'now').mockReturnValue(2 * DAY_MS); // the shared row has itself expired by now
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  expect(await getInviteLink(nonce, B)).toMatchObject({ expiredStub: true, ownerPubkey: B });
  expect(await getInviteLink(nonce, B)).not.toHaveProperty('privateKey');
  expect(await getInviteLink(nonce)).toMatchObject({ expiredStub: true });
  expect(await getInviteLink(nonce)).not.toHaveProperty('privateKey');
});

it('keeps cleanup in its group when an older tab writes the same nonce for a different group', async () => {
  const otherGroup = { ...record(B), groupId: 'other group' };
  await insertLinkRecordIfAbsent(otherGroup, undefined, B);
  await saveInviteLink(record(B));
  await clearInviteLinksForGroup(groupId, B);
  expect(await getInviteLink(nonce, B)).toEqual(otherGroup);
  expect(await legacyInviteLinkOwners(groupId)).toEqual(new Map());

  await saveInviteLink(record(B));
  await clearInviteLinksForGroup(otherGroup.groupId, B);
  expect(await getInviteLink(nonce, B)).toEqual(record(B));
});

it('lets another active admin adopt an ownerless legacy row when the first has that nonce for a different group', async () => {
  await saveInviteLink(record());
  await insertLinkRecordIfAbsent({ ...record(A), groupId: 'other group' }, undefined, A);
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  expect(await getInviteLink(nonce, B)).toEqual(record(B));
});

it('gives every verified local admin account its own copy of an ownerless legacy link', async () => {
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  expect(await getInviteLink(nonce, A)).toEqual(record(A));
  expect(await getInviteLink(nonce, B)).toEqual(record(B));
  expect(await loadInviteLinks(groupId, B)).toEqual([record(B)]);
  expect((await legacyInviteLinkOwners(groupId, B)).get(nonce)).toBe(B);
  expect((await legacyInviteLinkOwners(groupId, A)).get(nonce)).toBe(A);

  // Per-account state and removal stay independent; the shared row survives until last-owner cleanup.
  await updateInviteLinkLabel(nonce, 'mine', B);
  await incrementInviteLinkUsage(nonce, B);
  expect(await getInviteLink(nonce, A)).toEqual(record(A));
  await clearInviteLinksForGroup(groupId, A);
  expect(await getInviteLink(nonce, A)).toBeUndefined();
  expect(await getInviteLink(nonce, B)).toMatchObject({ label: 'mine', usageCount: 1 });
  expect(await getInviteLink(nonce)).toEqual(record());
  await clearOwnerlessInviteLinks(groupId);
  expect(await getInviteLink(nonce)).toBeUndefined();
  expect(await getInviteLink(nonce, B)).toMatchObject({ label: 'mine' });
});

it('does not re-copy an ownerless legacy link whose stub retention has already passed', async () => {
  await saveInviteLink(record());
  vi.spyOn(Date, 'now').mockReturnValue(10 * DAY_MS);
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  expect(await getInviteLink(nonce, A)).toBeUndefined();
});

it('keeps a removed ownerless legacy link removed for that account across later claims, until the shared row is past retention', async () => {
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  await deleteInviteLink(nonce, A);
  await claimOwnerlessInviteLinks(groupId, A, () => true);

  expect(await loadInviteLinks(groupId, A)).toEqual([]);
  const gate = await getInviteLink(nonce, A);
  expect(gate).toMatchObject({ expiredStub: true });
  expect(isExpired(gate!, Date.now())).toBe(true);
  expect(gate).not.toHaveProperty('privateKey');
  expect(await getInviteLink(nonce, B)).toEqual(record(B));
  expect(await getInviteLink(nonce)).toEqual(record());

  // The stub is pruned exactly when the claim would stop copying the shared row, so it cannot come back after pruning.
  expect(await pruneExpiredStubs(DAY_MS + 1 + 2 * DAY_MS, A)).toBe(1);
  vi.spyOn(Date, 'now').mockReturnValue(DAY_MS + 1 + 2 * DAY_MS);
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  expect(await getInviteLink(nonce, A)).toBeUndefined();
});

it('raises no expiry notification for a removed link and never copies a nonce the caller knows was deleted', async () => {
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  await deleteInviteLink(nonce, A);
  await runInviteExpirySweep(10 * DAY_MS, () => true, () => true, A);
  const stub = await getInviteLink(nonce, A);
  expect(stub).toMatchObject({ removed: true, expiryNotified: true, expiryAcknowledged: true });
  expect((await loadAllInviteLinks(A)).filter((l) => isExpired(l, 10 * DAY_MS) && !(l.expiryNotified && l.expiryAcknowledged))).toEqual([]);
  expect((await legacyInviteLinkOwners(groupId, A)).get(nonce)).toBeUndefined();

  await clearAllInviteLinks();
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, B, () => true, (n) => n === nonce);
  expect(await getInviteLink(nonce, B)).toBeUndefined();
});

it('keeps a still-live shared ownerless row keyed when one account holds an earlier-expiring stub, so another account gets a live copy', async () => {
  const sharedExpiry = 5 * DAY_MS;
  const shared = { ...record(), expiresAt: sharedExpiry };
  // Claim site: A already expired its own (earlier-expiring) copy while the shared row is still live.
  await insertLinkRecordIfAbsent(record(A), undefined, A);
  await expireLinkToStub(nonce, DAY_MS + 1, undefined, A);
  await saveInviteLink(shared);
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  expect(await getInviteLink(nonce)).toEqual(shared);
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  expect(await getInviteLink(nonce, B)).toEqual({ ...shared, ownerPubkey: B });

  // Expiry site: A's copy expires while the shared row is still live; the shared row keeps its key.
  await clearAllInviteLinks();
  await saveInviteLink(shared);
  await insertLinkRecordIfAbsent(record(A), undefined, A);
  vi.spyOn(Date, 'now').mockReturnValue(2 * DAY_MS);
  await expireLinkToStub(nonce, 2 * DAY_MS, undefined, A);
  expect(await getInviteLink(nonce, A)).toMatchObject({ expiredStub: true });
  expect(await getInviteLink(nonce)).toEqual(shared);
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  expect(await getInviteLink(nonce, B)).toEqual({ ...shared, ownerPubkey: B });

  // Once the shared row has itself expired it is stubbed with its own expiry.
  await expireLinkToStub(nonce, 6 * DAY_MS, undefined, B);
  expect(await getInviteLink(nonce)).toMatchObject({ expiredStub: true, expiresAt: sharedExpiry });
  expect(await getInviteLink(nonce)).not.toHaveProperty('privateKey');
});
