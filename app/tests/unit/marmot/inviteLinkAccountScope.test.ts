import 'fake-indexeddb/auto';
import { beforeEach, expect, it } from 'vitest';
import {
  claimOwnerlessInviteLinks, clearAllInviteLinks, clearInviteLinksForGroup, DAY_MS,
  expireLinkToStub, getInviteLink, incrementInviteLinkUsage, insertLinkRecordIfAbsent,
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

beforeEach(clearAllInviteLinks);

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

it('attributes an ownerless legacy copy only once after the roster check succeeds', async () => {
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, A, () => false);
  expect(await getInviteLink(nonce, A)).toBeUndefined();
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  await claimOwnerlessInviteLinks(groupId, A, () => true);
  expect(await getInviteLink(nonce, B)).toEqual(record(B));
  expect(await getInviteLink(nonce, A)).toBeUndefined();
});

it('does not expose a shadowed legacy key after the current copy expires and is pruned', async () => {
  await saveInviteLink(record());
  await insertLinkRecordIfAbsent(record(B), undefined, B);
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  await expireLinkToStub(nonce, DAY_MS + 1, undefined, B);
  expect(await getInviteLink(nonce)).toMatchObject({ expiredStub: true });
  expect(await getInviteLink(nonce)).not.toHaveProperty('privateKey');
  expect(await pruneExpiredStubs(4 * DAY_MS, B)).toBe(1);
  expect(await getInviteLink(nonce, B)).toBeUndefined();
});

it('drops the legacy key if attribution happens after that account already converted the link to a stub', async () => {
  await insertLinkRecordIfAbsent(record(B), undefined, B);
  await expireLinkToStub(nonce, DAY_MS + 1, undefined, B);
  await saveInviteLink(record());
  await claimOwnerlessInviteLinks(groupId, B, () => true);
  expect(await getInviteLink(nonce)).toMatchObject({ expiredStub: true, ownerPubkey: B });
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
