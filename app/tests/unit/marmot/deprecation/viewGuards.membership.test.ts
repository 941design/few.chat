// @vitest-environment node
/**
 * AC-VIEW-2 (membership half): invite, remove member, rename, change admins, cancel invitation, approve join
 * request and leave, called directly on the session for a DEPRECATED group, are refused with the typed error and
 * leave no overlay write and no publish on the recording transport, even though the library handle exists (the
 * guard reads the stored row, it does not rely on a missing handle). Each fails when `refuseDeprecated` is removed.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore } from 'idb-keyval';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership } from '@/src/lib/marmot/groupSessionMembership';
import type { GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { loadAllGroups, saveGroup } from '@/src/lib/marmot/groupStorage';
import { createRecordingGroup } from '../../helpers/recordingGroup';

const OWN = 'ab'.repeat(32);
const PEER = 'cd'.repeat(32);
const GROUP_ID = 'group-view-guards';

async function reset() {
  await clear(createStore('few-groups-meta', 'groups'));
}

async function setup(deprecated: boolean) {
  await reset();
  const recording = createRecordingGroup(GROUP_ID, OWN);
  const jobs = createJobQueue();
  const tracker = createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } });
  const sender = createGroupRumorSender({ ownPubkey: OWN, tracker, guardApplicationPublications: true });
  const invitations = {
    pending: async () => [], accept: async () => recording.group, decline: async () => {},
    outcome: async () => ({ status: 'unknown' }), declineCandidates: async () => ({ candidates: [], complete: true }),
    deliveries: async () => ({ deliveries: [], complete: true }), currentIssuance: vi.fn(), cleanupDisposition: vi.fn(),
  };
  const onGroupsChanged = vi.fn();
  const deps = {
    handle: {
      pubkey: OWN, leaseHeld: () => true, enqueue: jobs.enqueue,
      client: { groups: { get: async (id: string) => id === GROUP_ID ? recording.group : undefined, create: async () => recording.group }, invitations, extensions: recording.inbox },
    },
    transport: recording.transport, defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) }, sender,
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged, onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
  } as unknown as GroupSessionMembershipDeps;
  await saveGroup({
    id: GROUP_ID, name: 'Group', memberPubkeys: [OWN, PEER], relays: [], createdAt: 1, accountPubkey: OWN, adminPubkeys: [OWN],
    ...(deprecated ? { deprecated: { reason: 'legacy' as const, at: 5 } } : {}),
  });
  return { session: createGroupSessionMembership(deps), recording, onGroupsChanged, tracker };
}

const actions: Array<[string, (s: Awaited<ReturnType<typeof setup>>['session']) => Promise<unknown>]> = [
  ['invite', (s) => s.invite(GROUP_ID, PEER)],
  ['remove member', (s) => s.removeMember(GROUP_ID, PEER)],
  ['rename', (s) => s.rename(GROUP_ID, 'Other name')],
  ['change admins', (s) => s.grantAdmin(GROUP_ID, PEER)],
  ['cancel invitation', (s) => s.cancelInvitation(GROUP_ID, { account: PEER, inviteeRef: 'r', operationRef: 'o', candidateId: 'c' } as never)],
  ['approve join request', (s) => s.approveJoinRequest({ groupId: GROUP_ID, eventId: 'e', nonce: 'n', pubkeyHex: PEER } as never)],
  ['leave', (s) => s.leave(GROUP_ID)],
];

describe('membership actions refuse a deprecated group', () => {
  beforeEach(reset);

  it.each(actions)('%s', async (_name, run) => {
    const { session, recording, onGroupsChanged, tracker } = await setup(true);
    const before = JSON.stringify(await loadAllGroups());
    await expect(run(session)).rejects.toMatchObject({ code: 'group-deprecated', groupId: GROUP_ID });
    expect(recording.published).toEqual([]);
    expect(onGroupsChanged).not.toHaveBeenCalled();
    expect(JSON.stringify(await loadAllGroups())).toBe(before);
    tracker.dispose();
  });

  it('the same rename on a live row reaches the library (the guard is what refused above)', async () => {
    const { session, recording, tracker } = await setup(false);
    await session.rename(GROUP_ID, 'Other name').catch(() => undefined);
    expect(recording.published).toContain('group.rename');
    tracker.dispose();
  });
});
