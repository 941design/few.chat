// @vitest-environment node
/**
 * S10 wiring: the handler the session registers for the admin-channel inbox kind IS the real inbound handler (not the
 * S2 placeholder that resolved and dropped), built over the session's own live group state, the production stores and a
 * session-bound `allowed()`. Run through the real `createGroupSessionMembership` composition root, with only the
 * library client and storage backends of `groupSessionMembership.test.ts` doubled.
 */
import 'fake-indexeddb/auto';
import type { MarmotClient, MarmotGroup } from '@941design/marmot';
import type { Rumor } from '@941design/nostr-events/event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { DAY_MS, clearAllInviteLinks, getInviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, loadAllPendingJoinRequests, putPendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { loadGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import type { AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';

const OWN = 'ab'.repeat(32);
const B = 'b2'.repeat(32);
const M = 'd4'.repeat(32);
const R1 = '11'.repeat(32);
const R2 = '22'.repeat(32);
const GROUP = 'group-1';
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const now = Date.now();

function setup() {
  const jobs = createJobQueue();
  let leased = true;
  const roster = { admins: [OWN, B], members: [OWN, B, M] };
  const group = {
    id: GROUP, name: 'First', get members() { return () => roster.members; }, get admins() { return roster.admins; }, activeAdmins: () => roster.admins,
    relays: ['wss://relay.example'], synced: async () => {},
    rename: async () => {}, abandon: async () => {}, leave: async () => {}, leaves: () => [], invite: vi.fn(), removeMember: vi.fn(), setAdmins: vi.fn(),
    send: vi.fn().mockResolvedValue(undefined),
    pendingIntents: vi.fn().mockResolvedValue([]), publicationOutcomes: vi.fn().mockResolvedValue([]),
    acknowledgePublicationOutcomes: vi.fn().mockResolvedValue(undefined), ownMessageStatus: vi.fn(),
  };
  const invitations = {
    pending: vi.fn(async () => []), accept: async () => group, decline: async () => {},
    outcome: vi.fn<MarmotClient['invitations']['outcome']>().mockResolvedValue({ status: 'unknown' }),
    declineCandidates: vi.fn<MarmotClient['invitations']['declineCandidates']>().mockResolvedValue({ candidates: [], complete: true }),
    deliveries: vi.fn<MarmotClient['invitations']['deliveries']>().mockResolvedValue({ deliveries: [], complete: true }),
    currentIssuance: vi.fn<MarmotClient['invitations']['currentIssuance']>(),
    cleanupDisposition: vi.fn<MarmotClient['invitations']['cleanupDisposition']>(),
  };
  const sender = createGroupRumorSender({ ownPubkey: OWN, tracker: createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } }), guardApplicationPublications: true });
  const deps = {
    handle: { pubkey: OWN, leaseHeld: () => leased, enqueue: jobs.enqueue, client: { groups: { get: async (id: string) => (id === GROUP ? group : undefined), create: async () => group }, invitations, extensions: { sendInboxRumor: async () => ({ status: 'delivered' }) } } },
    transport: { requestWithDeadline: vi.fn() }, defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) }, sender: { ...sender, forgetGroup: vi.fn(sender.forgetGroup) },
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
  } as unknown as GroupSessionMembershipDeps;
  const session = createGroupSessionMembership(deps);
  const deliver = (author: string, message: AdminMessage | Record<string, unknown>, id: string) =>
    session.inboxHandlers.adminChannel({ id, pubkey: author, kind: APP_INBOX_KINDS.adminChannel, content: JSON.stringify(message), created_at: 1, tags: [] } as Rumor, {} as never);
  return { session, deps, group, roster, deliver, jobs, loseLease: () => { leased = false; } };
}

const link = (n: number, maker = B) => ({ nonce: nonce(n), createdAt: now - 1000, expiresAt: now - 1000 + DAY_MS, makerPubkey: maker, privateKey: '77'.repeat(32), relays: ['wss://relay.example'] });

beforeEach(async () => {
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

describe('session composition registers the real admin-channel inbound handler (N-S2)', () => {
  it('is the inbound handler, not the placeholder: an admin author\'s link-created is stored for the session account', async () => {
    const { session, group, deliver, jobs } = setup();
    await session.syncOverlay(group as unknown as MarmotGroup);
    expect(session.inboxHandlers.adminChannel).toBe(session.adminInbound.handler);

    await deliver(B, { type: 'link-created', groupId: GROUP, link: link(1) }, 'r1');

    expect(await getInviteLink(nonce(1), OWN)).toMatchObject({ groupId: GROUP, ownerPubkey: OWN, makerPubkey: B });
    await session.dispose();
    jobs.dispose();
  });

  it('a group the session does not hold at all (no live group, no overlay row) is dropped: nothing applies, the handler resolves', async () => {
    const { session, deliver, jobs } = setup();
    await deliver(B, { type: 'link-created', groupId: 'group-never-held', link: link(1) }, 'r1');
    expect(await getInviteLink(nonce(1), OWN)).toBeUndefined();
    await session.dispose();
    jobs.dispose();
  });

  it('a group held in the overlay but not attached yet REJECTS (the library redelivers) and applies once it attaches', async () => {
    const first = setup();
    await first.session.syncOverlay(first.group as unknown as MarmotGroup); // the overlay row now exists, as after a restart
    await first.session.dispose();
    first.jobs.dispose();

    const { session, group, deliver, jobs } = setup(); // new session: the group is held but not in `live`
    await expect(deliver(B, { type: 'link-created', groupId: GROUP, link: link(1) }, 'r1')).rejects.toThrow(/not attached/);
    expect(await getInviteLink(nonce(1), OWN)).toBeUndefined();

    await session.syncOverlay(group as unknown as MarmotGroup); // attach
    await deliver(B, { type: 'link-created', groupId: GROUP, link: link(1) }, 'r1'); // the redelivery
    expect(await getInviteLink(nonce(1), OWN)).toMatchObject({ groupId: GROUP, makerPubkey: B });
    await session.dispose();
    jobs.dispose();
  });

  it('a held overlay row flagged unloadable never attaches, so it is dropped (not rejected for redelivery)', async () => {
    const first = setup();
    await first.session.syncOverlay(first.group as unknown as MarmotGroup);
    await first.session.dispose();
    first.jobs.dispose();
    const row = await loadGroup(GROUP, OWN);
    await saveGroup({ ...row!, accountPubkey: OWN, unloadable: true });

    const { session, deliver, jobs } = setup();
    await expect(deliver(B, { type: 'link-created', groupId: GROUP, link: link(1) }, 'r1')).resolves.toBeUndefined();
    expect(await getInviteLink(nonce(1), OWN)).toBeUndefined();
    await session.dispose();
    jobs.dispose();
  });

  it('parks a member\'s message and releases it through the session\'s reevaluateParked after a promotion', async () => {
    const { session, group, roster, deliver, jobs } = setup();
    await session.syncOverlay(group as unknown as MarmotGroup);
    await deliver(M, { type: 'link-created', groupId: GROUP, link: link(2, M) }, 'r2');
    expect(await getInviteLink(nonce(2), OWN)).toBeUndefined();
    expect(await session.parkingStore.listForGroup(GROUP)).toHaveLength(1);

    // The first sync queued its own re-evaluation: let it finish under the old roster, or it could apply the message
    // itself after the promotion below and leave the direct call nothing to apply.
    await jobs.idle();
    roster.admins = [OWN, B, M];
    expect(await session.adminInbound.reevaluateParked(GROUP)).toEqual({ applied: 1, rejected: 0, kept: 0 });
    expect(await getInviteLink(nonce(2), OWN)).toMatchObject({ makerPubkey: M });
    expect(await session.parkingStore.listForGroup(GROUP)).toEqual([]);
    await session.dispose();
    jobs.dispose();
  });

  it('request-resolved approved keeps the pending row stored (hidden by its tombstone) and tells the UI', async () => {
    const { session, deps, group, deliver, jobs } = setup();
    await session.syncOverlay(group as unknown as MarmotGroup);
    await putPendingJoinRequest(OWN, { pubkeyHex: R1, nonce: nonce(3), groupId: GROUP, receivedAt: now, eventId: 'row-1' });

    await deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(3), requester: R1, outcome: 'approved' }, 'r3');

    // Approved: the row is hidden by its tombstone, not deleted (AC-ADM-3 hide-then-restore); the UI is told to re-read.
    expect((await loadAllPendingJoinRequests(OWN)).map((r) => r.eventId)).toEqual(['row-1']);
    expect(deps.onJoinRequestsChanged).toHaveBeenCalledWith(GROUP);
    expect(await session.tombstoneStore.isApproved(GROUP, nonce(3), R1)).toBe(true);
    await session.dispose();
    jobs.dispose();
  });

  it('request-resolved denied removes exactly the (groupId, nonce, requester) row through the production consumer and tells the UI', async () => {
    const { session, deps, group, deliver, jobs } = setup();
    await session.syncOverlay(group as unknown as MarmotGroup);
    await putPendingJoinRequest(OWN, { pubkeyHex: R1, nonce: nonce(3), groupId: GROUP, receivedAt: now, eventId: 'row-a' });
    await putPendingJoinRequest(OWN, { pubkeyHex: R2, nonce: nonce(3), groupId: GROUP, receivedAt: now, eventId: 'row-b' });
    await putPendingJoinRequest(OWN, { pubkeyHex: R1, nonce: nonce(3), groupId: 'other-group', receivedAt: now, eventId: 'row-c' });
    vi.mocked(deps.onJoinRequestsChanged).mockClear();

    await deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(3), requester: R1, outcome: 'denied' }, 'r3');

    expect((await loadAllPendingJoinRequests(OWN)).map((r) => r.eventId).sort()).toEqual(['row-b', 'row-c']);
    expect(deps.onJoinRequestsChanged).toHaveBeenCalledWith(GROUP);
    expect(await session.tombstoneStore.isDenied(GROUP, nonce(3), R1)).toBe(true);
    await session.dispose();
    jobs.dispose();
  });

  it('writes nothing once the session lost its lease or was disposed (session-bound allowed())', async () => {
    const { session, group, deliver, loseLease, jobs } = setup();
    await session.syncOverlay(group as unknown as MarmotGroup);
    loseLease();
    await expect(deliver(B, { type: 'link-created', groupId: GROUP, link: link(4) }, 'r4')).rejects.toMatchObject({ code: 'disposed' });
    await expect(deliver(B, { type: 'link-deleted', groupId: GROUP, nonce: nonce(5) }, 'r5')).rejects.toMatchObject({ code: 'disposed' });
    expect(await getInviteLink(nonce(4), OWN)).toBeUndefined();
    expect(await session.tombstoneStore.isDeleted(GROUP, nonce(5))).toBe(false);
    await session.dispose();
    jobs.dispose();
  });
});
