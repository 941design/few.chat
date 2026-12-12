// @vitest-environment node
/**
 * Composition of the acceptance core in the real per-account session (S11; AC-RECV-6, AC-RECV-7, AC-ADM-5).
 *
 * The session is built by `createGroupSessionMembership` over fake-indexeddb: the production pending-request, link and
 * seen stores, the session's own tombstone store, and the REAL unread store (read through the hook with
 * `useSyncExternalStore` reduced to its snapshot). Nothing between the entry and the badge is stubbed.
 */
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Rumor } from '@941design/nostr-events/event';
import type { GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';

vi.mock('react', () => ({ useSyncExternalStore: (_s: unknown, g: () => unknown) => g() }));
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k), clear: () => memory.clear() },
  writable: true,
});

const { createGroupSessionMembership } = await import('@/src/lib/marmot/groupSessionMembership');
const { createJobQueue } = await import('@/src/lib/marmot/client/fifo');
const { createGroupRumorSender, createOwnRowTracker } = await import('@/src/lib/marmot/send');
const { saveInviteLink, buildNewInviteLink, insertLinkRecordIfAbsent } = await import('@/src/lib/marmot/inviteLinkStorage');
const { loadAllPendingJoinRequests } = await import('@/src/lib/marmot/joinRequestStorage');
const { JOIN_REQUEST_KIND } = await import('@/src/lib/marmot/joinRequestHandler');
const { useUnreadCounts } = await import('@/src/lib/unreadStore');
const { buildCoAdminLink, CO_ADMIN_MAKER } = await import('./linkAdmission/helpers/coAdminLink');

const ADMIN = 'ab'.repeat(32);
const LINK_PUBKEY = '12'.repeat(32);
const requester = (i: number) => (i + 1).toString(16).padStart(64, 'c');

function startSession(group: string) {
  const jobs = createJobQueue();
  const sender = createGroupRumorSender({ ownPubkey: ADMIN, tracker: createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } }), guardApplicationPublications: true });
  const onJoinRequestsChanged = vi.fn();
  const deps = {
    handle: { pubkey: ADMIN, leaseHeld: () => true, enqueue: jobs.enqueue, client: { groups: { get: async () => undefined, create: async () => undefined }, invitations: { pending: async () => [], accept: async () => undefined, decline: async () => undefined, outcome: async () => ({ status: 'unknown' }), declineCandidates: async () => ({ candidates: [], complete: true }), deliveries: async () => ({ deliveries: [], complete: true }), currentIssuance: vi.fn(), cleanupDisposition: vi.fn() }, extensions: { sendInboxRumor: async () => ({ status: 'delivered' }) } } },
    transport: { requestWithDeadline: vi.fn() }, defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) }, sender: { ...sender, forgetGroup: vi.fn() },
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged, onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
  } as unknown as GroupSessionMembershipDeps;
  return { session: createGroupSessionMembership(deps), jobs, onJoinRequestsChanged, group };
}

const rumor = (id: string, from: string, nonce: string): Rumor => ({ id, pubkey: from, kind: JOIN_REQUEST_KIND, created_at: 1, tags: [], content: JSON.stringify({ type: 'join_request', nonce, name: 'Club', requesterName: 'R' }) });
const badge = (group: string) => useUnreadCounts().joinRequests[group] ?? 0;
const rowsOf = async (group: string): Promise<PendingJoinRequest[]> => (await loadAllPendingJoinRequests(ADMIN)).filter((r) => r.groupId === group);

describe('session composition of the acceptance core', () => {
  let n = 0;
  const fresh = async () => {
    const group = `g-core-${++n}`;
    const nonce = `nonce-core-${n}`;
    const link = buildNewInviteLink({ groupId: group, nonce, createdAt: Date.now(), ownerPubkey: ADMIN });
    await insertLinkRecordIfAbsent(link, undefined, ADMIN);
    return { ...startSession(group), group, nonce };
  };
  beforeAll(() => { memory.clear(); });

  it('AC-RECV-7: the admin\'s badge rises by exactly one per created row on EVERY entry, and not on replay or rejection', async () => {
    const t = await fresh();
    const { acceptViaLinkKey, acceptForwarded, inboxHandler } = t.session.joinRequestAcceptance;
    expect(badge(t.group)).toBe(0);
    await inboxHandler(rumor('legacy-1', requester(1), t.nonce), {} as never);
    expect(badge(t.group)).toBe(1);
    expect(await acceptViaLinkKey({ eventId: 'key-1', requester: requester(2), nonce: t.nonce }, LINK_PUBKEY)).toMatchObject({ outcome: 'accepted' });
    expect(badge(t.group)).toBe(2);
    expect(await acceptForwarded({ eventId: 'fwd-1', requester: requester(3), nonce: t.nonce }, LINK_PUBKEY)).toMatchObject({ outcome: 'accepted' });
    expect(badge(t.group)).toBe(3);
    // Redelivery (same rumor id), a second rumor of a pending requester, and an unknown nonce: no badge movement.
    await inboxHandler(rumor('legacy-1', requester(1), t.nonce), {} as never);
    await acceptViaLinkKey({ eventId: 'key-1b', requester: requester(2), nonce: t.nonce }, LINK_PUBKEY);
    await acceptForwarded({ eventId: 'fwd-x', requester: requester(4), nonce: 'unknown-nonce' }, LINK_PUBKEY);
    expect(badge(t.group)).toBe(3);
    expect((await rowsOf(t.group)).map((r) => r.eventId).sort()).toEqual(['fwd-1', 'key-1', 'legacy-1']);
    expect(t.onJoinRequestsChanged).toHaveBeenCalledTimes(3);
    await t.session.dispose(); t.jobs.dispose();
  });

  it('the legacy inbox handler of the session IS the core\'s entry: a tombstone written to the session\'s own store suppresses all three entries', async () => {
    const t = await fresh();
    const { acceptViaLinkKey, acceptForwarded, inboxHandler } = t.session.joinRequestAcceptance;
    const expiresAt = Date.now() + 86_400_000;
    await t.session.tombstoneStore.add({ kind: 'denied', groupId: t.group, nonce: t.nonce, requester: requester(1), expiresAt });
    await t.session.tombstoneStore.add({ kind: 'approved', groupId: t.group, nonce: t.nonce, requester: requester(2), expiresAt });
    await inboxHandler(rumor('d-legacy', requester(1), t.nonce), {} as never);
    expect(await acceptViaLinkKey({ eventId: 'd-key', requester: requester(1), nonce: t.nonce }, LINK_PUBKEY)).toMatchObject({ reason: 'tombstoned' });
    // An approval no confirmation timer backs (none armed: it did not arrive through the admin channel) is SETTLED: the
    // request is not stored hidden (a hidden row would outlive the tombstone, AC-ADM-11) and rings nothing.
    expect(await acceptForwarded({ eventId: 'a-fwd', requester: requester(2), nonce: t.nonce }, LINK_PUBKEY)).toMatchObject({ reason: 'tombstoned' });
    expect(await rowsOf(t.group)).toEqual([]);
    expect(await t.session.visiblePendingRequests(t.group)).toEqual([]);
    expect(badge(t.group)).toBe(0);
    // A different requester on the same link still appears (AC-ADM-5).
    expect(await acceptViaLinkKey({ eventId: 'other', requester: requester(3), nonce: t.nonce }, LINK_PUBKEY)).toMatchObject({ outcome: 'accepted' });
    expect(badge(t.group)).toBe(1);
    await t.session.dispose(); t.jobs.dispose();
  });

  it('a deleted-link tombstone suppresses every requester on that link', async () => {
    const t = await fresh();
    await t.session.tombstoneStore.add({ kind: 'deleted', groupId: t.group, nonce: t.nonce, expiresAt: Date.now() + 86_400_000 });
    expect(await t.session.joinRequestAcceptance.acceptForwarded({ eventId: 'x', requester: requester(9), nonce: t.nonce })).toMatchObject({ reason: 'tombstoned' });
    expect(badge(t.group)).toBe(0);
    await t.session.dispose(); t.jobs.dispose();
  });

  it('AC-RECV-7: a co-admin who is NOT the link maker gets a pending row and badge +1 through the link-key and the legacy entry', async () => {
    const group = `g-core-co-${++n}`;
    const nonce = `nonce-core-co-${n}`;
    const link = buildCoAdminLink({ nonce, groupId: group, receiverPubkey: ADMIN });
    expect(link.makerPubkey).toBe(CO_ADMIN_MAKER);
    expect(link.ownerPubkey).toBe(ADMIN);
    await saveInviteLink(link);
    const t = startSession(group);
    const { acceptViaLinkKey, inboxHandler } = t.session.joinRequestAcceptance;
    expect(await acceptViaLinkKey({ eventId: 'co-key', requester: requester(1), nonce }, LINK_PUBKEY)).toMatchObject({ outcome: 'accepted' });
    expect(badge(group)).toBe(1);
    expect((await rowsOf(group)).map((r) => r.eventId)).toEqual(['co-key']);
    await inboxHandler(rumor('co-legacy', requester(2), nonce), {} as never);
    expect(badge(group)).toBe(2);
    expect((await rowsOf(group)).map((r) => r.eventId).sort()).toEqual(['co-key', 'co-legacy']);
    await t.session.dispose(); t.jobs.dispose();
  });

  it('a tombstoned redelivery purges the rung row and the session decrements the badge (onRetracted wiring)', async () => {
    const t = await fresh();
    const { acceptViaLinkKey } = t.session.joinRequestAcceptance;
    expect(await acceptViaLinkKey({ eventId: 'rung-1', requester: requester(1), nonce: t.nonce }, LINK_PUBKEY)).toMatchObject({ outcome: 'accepted' });
    expect(badge(t.group)).toBe(1);
    await t.session.tombstoneStore.add({ kind: 'denied', groupId: t.group, nonce: t.nonce, requester: requester(1), expiresAt: Date.now() + 86_400_000 });
    expect(await acceptViaLinkKey({ eventId: 'rung-1b', requester: requester(1), nonce: t.nonce }, LINK_PUBKEY)).toMatchObject({ reason: 'tombstoned' });
    expect(await rowsOf(t.group)).toEqual([]);
    expect(badge(t.group)).toBe(0);
    await t.session.dispose(); t.jobs.dispose();
  });

  it('a link record owned by ANOTHER local account is unknown to this session (ownPubkey scoping), on every entry', async () => {
    const group = `g-core-other-${++n}`;
    const nonce = `nonce-core-other-${n}`;
    await saveInviteLink(buildCoAdminLink({ nonce, groupId: group, receiverPubkey: 'ef'.repeat(32) }));
    const t = startSession(group);
    const { acceptViaLinkKey, acceptForwarded, inboxHandler } = t.session.joinRequestAcceptance;
    expect(await acceptViaLinkKey({ eventId: 'o-key', requester: requester(1), nonce }, LINK_PUBKEY)).toMatchObject({ outcome: 'rejected', reason: 'unknown-link' });
    expect(await acceptForwarded({ eventId: 'o-fwd', requester: requester(2), nonce }, LINK_PUBKEY)).toMatchObject({ reason: 'unknown-link' });
    await inboxHandler(rumor('o-legacy', requester(3), nonce), {} as never);
    expect(await rowsOf(group)).toEqual([]);
    expect(badge(group)).toBe(0);
    await t.session.dispose(); t.jobs.dispose();
  });
});
