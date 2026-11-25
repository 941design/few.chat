// @vitest-environment node
/**
 * AC-VIEW-5 / AC-VIEW-6 / AC-VIEW-3 / AC-VIEW-7 view rules: a deprecated group contributes no DM membership,
 * raises no unread counter and no join-request notification, and its notice and delete offer follow the
 * eligible-recreator and lease rules. Each test fails when its production rule is reverted.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionHistory, type GroupSessionHistory } from '@/src/lib/marmot/groupSessionHistory';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { joinRequestStorePorts, JOIN_REQUEST_KIND } from '@/src/lib/marmot/joinRequestHandler';
import { isAllowedDmSender, selectDmMembership } from '@/src/lib/walledGarden';
import { isEligibleRecreator } from '@/src/lib/marmot/deprecation';
import { addableGroupsForContact } from '@/src/lib/contacts';
import type { Group } from '@/src/types';
import { deprecatedGroupView } from '@/src/components/groups/deprecatedGroupView';
import { clearJoinRequestGroup, useUnreadCounts } from '@/src/lib/unreadStore';
import { _resetPendingOwnSends } from '@/src/lib/pendingOwnSends';
import { BOB, historyEntry, installLocalStorage, nextGroupId, SELF } from '../handlers/realApp';
import { createRecordingGroup } from '../../helpers/recordingGroup';

vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() }));

const DEPRECATED = { reason: 'legacy' as const, at: 5 };
const FORMER = 'ee'.repeat(32);
const LIVE_MEMBER = 'dd'.repeat(32);
const row = (memberPubkeys: string[], extra: object = {}) => ({ memberPubkeys, ...extra });

describe('DM membership (AC-VIEW-5)', () => {
  const overlay = [row([FORMER], { deprecated: DEPRECATED }), row([LIVE_MEMBER])];

  it('a deprecated row contributes no member while this tab waits for the lease', () => {
    const groups = selectDmMembership(overlay, [], false);
    expect(groups).toEqual([row([LIVE_MEMBER])]);
    expect(isAllowedDmSender(FORMER, groups, new Set(), SELF)).toBe(false);
    expect(isAllowedDmSender(LIVE_MEMBER, groups, new Set(), SELF)).toBe(true);
  });

  it('a former member reachable only through a deprecated group stays reachable through knownPeers, and not otherwise', () => {
    const groups = selectDmMembership(overlay, [], false);
    expect(isAllowedDmSender(FORMER, groups, new Set([FORMER]), SELF)).toBe(true);
    expect(isAllowedDmSender(FORMER, groups, new Set([LIVE_MEMBER]), SELF)).toBe(false);
  });

  it('a lease holder uses the live roster, which has no handle for a deprecated group', () => {
    const live = [{ members: () => [LIVE_MEMBER] }];
    expect(isAllowedDmSender(FORMER, selectDmMembership(overlay, live, true), new Set(), SELF)).toBe(false);
  });
});

describe('unread counters and notifications (AC-VIEW-6)', () => {
  let sessions: GroupSessionHistory[];
  beforeEach(() => { installLocalStorage(); _resetPendingOwnSends(); sessions = []; });
  afterEach(async () => { for (const session of sessions) await session.dispose(); });

  async function receivePeerMessage(isGroupDeprecated: (id: string) => boolean) {
    const groupId = nextGroupId();
    const group = { id: groupId, members: () => [SELF, BOB], admins: [SELF], pendingIntents: async () => [], send: vi.fn() } as unknown as MarmotGroup;
    const jobs: Array<() => Promise<void>> = [];
    const session = createGroupSessionHistory({
      pubkey: SELF, leaseHeld: () => true, onLegacyPublications: vi.fn(), groupOf: async (id) => id === groupId ? group : undefined,
      enqueue: (job) => { jobs.push(job); }, getActiveGroupId: () => null, sendOwnProfile: async () => undefined,
      onChatChanged: vi.fn(), onReactionsChanged: vi.fn(), onPollsChanged: vi.fn(), onProfilesChanged: vi.fn(), heldGroupIds: () => [groupId],
      isGroupDeprecated,
    });
    sessions.push(session);
    await session.history.append(historyEntry(groupId, { eventId: 'peer-message', account: BOB }));
    return useUnreadCounts().counts[groupId] ?? 0;
  }

  it('a peer message raises the counter of a live group', async () => {
    expect(await receivePeerMessage(() => false)).toBe(1);
  });

  it('a peer message raises no counter for a deprecated group', async () => {
    expect(await receivePeerMessage(() => true)).toBe(0);
  });

  async function receiveJoinRequest(isGroupDeprecated: (id: string) => boolean) {
    const groupId = 'group-1';
    clearJoinRequestGroup(groupId);
    const recording = createRecordingGroup(groupId, SELF);
    const jobs = createJobQueue();
    const tracker = createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } });
    const spies = [
      vi.spyOn(joinRequestStorePorts.inviteLinks, 'get').mockResolvedValue({ groupId, muted: false, createdAt: Date.now(), expiresAt: Date.now() + 100000 } as never),
      vi.spyOn(joinRequestStorePorts.seen, 'has').mockResolvedValue(false),
      vi.spyOn(joinRequestStorePorts.seen, 'add').mockResolvedValue(),
      vi.spyOn(joinRequestStorePorts.requests, 'loadAll').mockResolvedValue([]),
      vi.spyOn(joinRequestStorePorts.requests, 'save').mockResolvedValue(),
    ];
    const deps = {
      handle: { pubkey: SELF, leaseHeld: () => true, enqueue: jobs.enqueue, client: { groups: { get: async () => undefined }, invitations: { pending: async () => [], accept: async () => recording.group, decline: async () => undefined, outcome: async () => ({ status: 'unknown' }), declineCandidates: async () => ({ candidates: [], complete: true }), deliveries: async () => ({ deliveries: [], complete: true }), currentIssuance: vi.fn(), cleanupDisposition: vi.fn() }, extensions: recording.inbox } },
      transport: recording.transport, defaultRelays: ['wss://relay.example'], history: { purge: async () => undefined },
      sender: createGroupRumorSender({ ownPubkey: SELF, tracker, guardApplicationPublications: true }),
      attachGroup: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
      isGroupDeprecated,
    } as unknown as GroupSessionMembershipDeps;
    const session = createGroupSessionMembership(deps);
    await session.inboxHandlers.joinRequest({ kind: JOIN_REQUEST_KIND, id: 'rumor', pubkey: BOB, content: JSON.stringify({ type: 'join_request', nonce: 'n', name: 'name' }) } as never, {} as never);
    const raised = useUnreadCounts().joinRequests[groupId] ?? 0;
    await session.dispose();
    jobs.dispose(); tracker.dispose();
    for (const spy of spies) spy.mockRestore();
    return raised;
  }

  it('a join request raises the counter of a live group', async () => {
    expect(await receiveJoinRequest(() => false)).toBe(1);
  });

  it('a join request raises no counter for a deprecated group', async () => {
    expect(await receiveJoinRequest(() => true)).toBe(0);
  });
});

describe('notice and delete offer (AC-VIEW-3, AC-VIEW-7)', () => {
  const ADMIN = 'aa'.repeat(32);
  const MEMBER = 'bb'.repeat(32);
  const base = { deprecated: DEPRECATED, memberPubkeys: [ADMIN, MEMBER] };

  it('a live row has no deprecated view', () => {
    expect(deprecatedGroupView({ memberPubkeys: [ADMIN] }, ADMIN, true)).toBeUndefined();
  });

  it('eligible recreators (admins known) get the recreate sentence, other members do not', () => {
    const known = { ...base, adminPubkeys: [ADMIN] };
    expect(deprecatedGroupView(known, ADMIN, true)?.sentences).toEqual(['unavailable', 'recreatable']);
    expect(deprecatedGroupView(known, MEMBER, true)?.sentences).toEqual(['unavailable']);
    expect(deprecatedGroupView(known, null, true)?.sentences).toEqual(['unavailable']);
  });

  it('with admins unknown every listed member is an eligible recreator, a stranger is not', () => {
    expect(deprecatedGroupView(base, MEMBER, true)?.sentences).toEqual(['unavailable', 'recreatable']);
    expect(deprecatedGroupView({ ...base, adminPubkeys: [] }, MEMBER, true)?.sentences).toEqual(['unavailable', 'recreatable']);
    expect(deprecatedGroupView(base, 'cc'.repeat(32), true)?.sentences).toEqual(['unavailable']);
  });

  it('eligibility is case-insensitive and needs an account', () => {
    expect(isEligibleRecreator({ memberPubkeys: [ADMIN] }, ADMIN.toUpperCase())).toBe(true);
    expect(isEligibleRecreator({ memberPubkeys: [ADMIN] }, undefined)).toBe(false);
  });

  it('a malformed (non-string) key in the lists neither throws nor makes anyone eligible', () => {
    const junk = [42, null, { toLowerCase: () => ADMIN }] as unknown as string[];
    expect(isEligibleRecreator({ adminPubkeys: [...junk, ADMIN], memberPubkeys: [] }, ADMIN)).toBe(true);
    expect(isEligibleRecreator({ adminPubkeys: junk, memberPubkeys: [ADMIN] }, ADMIN)).toBe(false);
    expect(isEligibleRecreator({ memberPubkeys: junk }, ADMIN)).toBe(false);
  });

  it('only the tab holding the lease is offered the delete action; a waiting tab is not', () => {
    expect(deprecatedGroupView(base, ADMIN, true)?.deleteOffered).toBe(true);
    expect(deprecatedGroupView(base, ADMIN, false)?.deleteOffered).toBe(false);
  });
});

describe('invite affordance (AC-VIEW-2)', () => {
  it('a deprecated group is never offered as a group to add a contact to', () => {
    const group = (id: string, extra: Partial<Group> = {}) => ({ id, name: id, memberPubkeys: [], relays: [], createdAt: 1, ...extra }) as Group;
    const groups = [group('live'), group('old', { deprecated: DEPRECATED })];
    expect(addableGroupsForContact(groups, FORMER, new Set(['live', 'old'])).map((g) => g.id)).toEqual(['live']);
  });
});
