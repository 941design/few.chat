import 'fake-indexeddb/auto';
import type { DeclineCandidate, MarmotClient, MarmotGroup, PublicationOutcome } from '@941design/marmot';
import { describe, it, expect, vi } from 'vitest';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { createSponsorDeclineMarkerStore, pendingDirectInviteMarkerStore, recordPendingDirectInvite } from '@/src/lib/marmot/pendingDirectInviteStorage';
import { loadGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import * as groupStorage from '@/src/lib/marmot/groupStorage';
import * as outbound from '@/src/lib/marmot/outboundJoinRequests';
import * as inviteLinks from '@/src/lib/marmot/inviteLinkStorage';
import { createStore, get, set } from 'idb-keyval';
import { joinRequestStorePorts, JOIN_REQUEST_KIND } from '@/src/lib/marmot/joinRequestHandler';
import { loadMessages } from '@/src/lib/marmot/chatPersistence';
import { loadPolls, savePoll, releasePollPurgeMark } from '@/src/lib/marmot/pollPersistence';
import { loadPendingDirectInviteMarkers } from '@/src/lib/marmot/pendingDirectInviteStorage';
import { loadMemberProfiles, mergeMemberProfile } from '@/src/lib/marmot/groupStorage';
import { createIdbInviteContextPort } from '@/src/lib/marmot/inviteContextIdbPort';
import type { GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';

function setup(own = 'ab'.repeat(32)) {
  const jobs = createJobQueue();
  let leased = true;
  const group = {
    id: 'group-1', name: 'First', members: () => [own], activeAdmins: () => [own], relays: ['wss://relay.example'], synced: async () => {},
    rename: vi.fn(async (name: string) => { group.name = name; }), abandon: vi.fn(async () => {}), leave: vi.fn(async () => {}),
    leaves: () => [], invite: vi.fn(), removeMember: vi.fn(), setAdmins: vi.fn(),
    send: vi.fn<MarmotGroup['send']>().mockResolvedValue(undefined),
    pendingIntents: vi.fn<MarmotGroup['pendingIntents']>().mockResolvedValue([]),
    publicationOutcomes: vi.fn<MarmotGroup['publicationOutcomes']>().mockResolvedValue([]),
    acknowledgePublicationOutcomes: vi.fn<MarmotGroup['acknowledgePublicationOutcomes']>().mockResolvedValue(undefined),
    ownMessageStatus: vi.fn<MarmotGroup['ownMessageStatus']>(),
  };
  const pending = vi.fn(async () => []);
  const invitations = {
    pending, accept: async () => group, decline: async () => {},
    outcome: vi.fn<MarmotClient['invitations']['outcome']>().mockResolvedValue({ status: 'unknown' }),
    declineCandidates: vi.fn<MarmotClient['invitations']['declineCandidates']>().mockResolvedValue({ candidates: [], complete: true }),
    deliveries: vi.fn<MarmotClient['invitations']['deliveries']>().mockResolvedValue({ deliveries: [], complete: true }),
    currentIssuance: vi.fn<MarmotClient['invitations']['currentIssuance']>(),
    cleanupDisposition: vi.fn<MarmotClient['invitations']['cleanupDisposition']>(),
  };
  const sender = createGroupRumorSender({
    ownPubkey: own,
    tracker: createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } }),
    guardApplicationPublications: true,
  });
  const deps = {
    handle: { pubkey: own, leaseHeld: () => leased, enqueue: jobs.enqueue, client: { groups: { get: async (id: string) => id === group.id ? group : undefined, create: async () => group }, invitations, extensions: { sendInboxRumor: async () => ({ status: 'delivered' }) } } },
    transport: { requestWithDeadline: vi.fn() }, defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) }, sender: { ...sender, forgetGroup: vi.fn(sender.forgetGroup) },
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
  } as unknown as GroupSessionMembershipDeps;
  return { session: createGroupSessionMembership(deps), deps, group, invitations, pending, jobs, loseLease: () => { leased = false; } };
}

describe('group session membership composition', () => {
  it.each([
    { cause: 'stale', otherOwner: true },
    { cause: 'removal', otherOwner: true },
    { cause: 'absent without another owner', otherOwner: false },
  ])('purges account state for $cause while respecting other overlays', async ({ cause, otherOwner }) => {
    const { session, deps, group, jobs } = setup();
    group.id = `purge-${cause}`;
    const own = deps.handle.pubkey;
    const other = 'cd'.repeat(32);
    const row = { id: group.id, name: 'Group', memberPubkeys: [], relays: [], createdAt: 1 };
    await saveGroup({ ...row, accountPubkey: own });
    if (otherOwner) await saveGroup({ ...row, accountPubkey: other });
    await set(`few:messages:${group.id}`, [{ id: 'message', content: 'keep' }]);
    releasePollPurgeMark(group.id);
    await savePoll({ id: 'poll', groupId: group.id, title: 'Question', options: [], pollType: 'singlechoice', creatorPubkey: other, createdAt: 1, closed: false });
    await mergeMemberProfile(group.id, { pubkeyHex: other, nickname: 'Bob', avatar: null, updatedAt: '2026-01-01' });
    await inviteLinks.saveInviteLink({ nonce: group.id, groupId: group.id, createdAt: 1, expiresAt: Date.now() + 100000, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false });
    await recordPendingDirectInvite(group.id, other, 'ref');
    const sponsor = createSponsorDeclineMarkerStore(own);
    const invitee = 'ef'.repeat(32);
    await sponsor.record(group.id, invitee, 'owed-ref');
    await sponsor.markDeclined(group.id, 'owed-ref');
    await sponsor.setPhase(group.id, invitee, 'owed-ref', 'announce-pending');
    await sponsor.record(group.id, invitee, 'next-ref');
    await sponsor.recordAnnouncementDigest(group.id, 'candidate', 'digest');
    await session.contexts.add({ rumorId: `own-${group.id}`, sender: other, groupId: group.id, name: 'Own' });
    const otherContext = { rumorId: `other-${group.id}`, sender: own, groupId: group.id, name: 'Other', receivedAt: Date.now() };
    const otherPort = createIdbInviteContextPort(other);
    await otherPort.save([otherContext as never]);
    expect(session.contexts.snapshot().filter((c) => c.groupId === group.id)).toHaveLength(1);
    expect((await loadMessages(group.id)).messages).toHaveLength(1);
    expect(await loadPolls(group.id)).toHaveLength(1);
    expect(await loadMemberProfiles(group.id)).toHaveLength(1);
    expect(await inviteLinks.loadInviteLinks(group.id)).toHaveLength(1);
    expect(await loadPendingDirectInviteMarkers(group.id)).toHaveLength(2);
    if (cause === 'removal') {
      group.members = () => [other];
      deps.handle.client.groups.get = vi.fn().mockResolvedValueOnce(group).mockResolvedValue(undefined);
    } else {
      deps.handle.client.groups.get = vi.fn().mockResolvedValue(undefined);
    }
    await session.purger.purgeLocalGroup(group.id);
    expect(deps.history.purge).toHaveBeenCalledWith(group.id);
    expect(deps.sender.forgetGroup).toHaveBeenCalledWith(group.id);
    expect(group.abandon).toHaveBeenCalledTimes(cause === 'removal' ? 1 : 0);
    expect(await loadGroup(group.id, own)).toBeUndefined();
    expect(await loadGroup(group.id, other)).toEqual(otherOwner ? { ...row, accountPubkey: other } : undefined);
    expect((await loadMessages(group.id)).messages).toHaveLength(otherOwner ? 1 : 0);
    expect(await loadPolls(group.id)).toHaveLength(otherOwner ? 1 : 0);
    expect(await loadMemberProfiles(group.id)).toHaveLength(otherOwner ? 1 : 0);
    expect(await inviteLinks.loadInviteLinks(group.id)).toHaveLength(otherOwner ? 1 : 0);
    expect(await loadPendingDirectInviteMarkers(group.id)).toHaveLength(otherOwner ? 1 : 0);
    expect(await sponsor.listDeclined()).toEqual([]);
    expect(await sponsor.getAnnouncementDigest(group.id, 'candidate')).toBeUndefined();
    expect(session.contexts.snapshot().filter((c) => c.groupId === group.id)).toEqual([]);
    expect(await otherPort.load()).toEqual([otherContext]);
    await session.dispose(); jobs.dispose();
  });

  it('retains shared data and the retry overlay if checking other owners fails', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'ownership-check-failure';
    await saveGroup({ id: group.id, accountPubkey: deps.handle.pubkey, name: 'Retry', memberPubkeys: [], relays: [], createdAt: 1 });
    await set(`few:messages:${group.id}`, [{ id: 'keep' }]);
    deps.handle.client.groups.get = vi.fn().mockResolvedValue(undefined);
    const check = vi.spyOn(groupStorage, 'hasOtherGroupOwner').mockRejectedValueOnce(new Error('storage unavailable'));
    try {
      await expect(session.purger.purgeLocalGroup(group.id)).rejects.toMatchObject({ failures: [{ step: 'other-owner' }] });
      expect((await loadMessages(group.id)).messages).toHaveLength(1);
      expect(await loadGroup(group.id, deps.handle.pubkey)).toMatchObject({ name: 'Retry' });
      expect(deps.history.purge).toHaveBeenCalledWith(group.id);
    } finally {
      check.mockRestore(); await session.dispose(); jobs.dispose();
    }
  });

  it('seeds before routing pre-start dispositions and creates and renames an overlay', async () => {
    const { session, deps, group, pending, jobs } = setup();
    session.onInboxDisposition({ kind: 'pending' });
    expect(pending).not.toHaveBeenCalled();
    await session.start();
    await jobs.idle();
    expect(pending).toHaveBeenCalled();
    expect(deps.onInvitationsChanged).toHaveBeenCalledWith([]);
    await session.create('First');
    await jobs.idle();
    expect(deps.attachGroup).toHaveBeenCalledWith(group);
    expect(deps.onJoined).toHaveBeenCalledTimes(1);
    expect(deps.onJoined).toHaveBeenCalledWith(group.id);
    await session.create('First');
    await jobs.idle();
    expect(deps.onJoined).toHaveBeenCalledTimes(1);
    expect((await loadGroup(group.id, deps.handle.pubkey))?.name).toBe('First');
    await session.rename(group.id, 'Renamed');
    await jobs.idle();
    expect((await loadGroup(group.id, deps.handle.pubkey))?.name).toBe('Renamed');
    session.dispose(); jobs.dispose();
  });

  it('skips unchanged overlays and refreshes persisted or live admin changes', async () => {
    const write = vi.spyOn(groupStorage, 'saveGroup');
    const { session, deps, group, jobs } = setup();
    group.id = 'overlay-refresh';
    const own = deps.handle.pubkey;
    const row = { id: group.id, accountPubkey: own, name: group.name, memberPubkeys: [own], relays: group.relays, createdAt: 1, adminPubkeys: [own] };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const componentChanged = { type: 'applied', kind: 'componentChanged' } as Parameters<typeof session.onGroupNotification>[1];

    try {
      await saveGroup(row);
      write.mockClear();
      await session.syncListed([group as never]);
      expect(session.listLiveGroups()).toEqual([group]);
      session.onGroupNotification(group as never, componentChanged);
      await jobs.idle();
      expect(write).not.toHaveBeenCalled();
      expect(deps.onGroupsChanged).not.toHaveBeenCalled();

      group.activeAdmins = () => [own, 'cd'.repeat(32)];
      session.onGroupNotification(group as never, componentChanged);
      await jobs.idle();
      expect(deps.onGroupsChanged).toHaveBeenCalledTimes(1);
      // The admin change is also persisted as the overlay's adminPubkeys snapshot.
      expect(write).toHaveBeenCalledTimes(1);
      expect(await loadGroup(group.id, own)).toMatchObject({ adminPubkeys: [own, 'cd'.repeat(32)].sort() });
      write.mockClear();

      group.name = 'Renamed';
      session.onGroupNotification(group as never, componentChanged);
      await jobs.idle();
      expect(write).toHaveBeenCalledTimes(1);
      expect(await loadGroup(group.id, own)).toMatchObject({ name: 'Renamed' });
      expect(deps.onGroupsChanged).toHaveBeenCalledTimes(2);

      session.onGroupNotification(group as never, componentChanged);
      await jobs.idle();
      expect(write).toHaveBeenCalledTimes(1);
      expect(deps.onGroupsChanged).toHaveBeenCalledTimes(2);

      session.onGroupNotification(group as never, {
        type: 'own-change-lost', intentId: 'intent',
        change: { type: 'admin', account: own, admin: true }, reason: 'concurrent-change',
      });
      await jobs.idle();
      expect(warn).toHaveBeenCalledWith('[membership] own-change-lost', group.id, 'admin', 'concurrent-change');
      expect(deps.onGroupsChanged).toHaveBeenCalledTimes(3);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      write.mockRestore();
      warn.mockRestore();
      await session.dispose();
      jobs.dispose();
    }
  });

  it('snapshots the library admin list on sync, keeps the last non-empty list when the current one is empty, and leaves pre-epic rows live (AC-STATE-2/3)', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'admin-snapshot';
    const own = deps.handle.pubkey;
    const other = 'CD'.repeat(32);
    try {
      // Pre-epic row: no adminPubkeys, no deprecated.
      await saveGroup({ id: group.id, accountPubkey: own, name: group.name, memberPubkeys: [own], relays: group.relays, createdAt: 1 });
      await session.syncListed([group as never]);
      const first = await loadGroup(group.id, own);
      expect(first).toMatchObject({ adminPubkeys: [own], name: 'First' });
      expect(first?.deprecated).toBeUndefined();

      group.activeAdmins = () => [other, own];
      await session.syncListed([group as never]);
      expect((await loadGroup(group.id, own))?.adminPubkeys).toEqual([own, other.toLowerCase()].sort());

      group.activeAdmins = () => [own];
      await session.syncListed([group as never]);
      expect((await loadGroup(group.id, own))?.adminPubkeys).toEqual([own]);

      // AC-STATE-2: an empty current admin list never overwrites the last known non-empty snapshot.
      group.activeAdmins = () => [];
      await session.syncListed([group as never]);
      expect((await loadGroup(group.id, own))?.adminPubkeys).toEqual([own]);
    } finally {
      session.dispose(); jobs.dispose();
    }
  });

  it('sync never reverts preserved fields that storage gained between its load and its save', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'preserved-race';
    const own = deps.handle.pubkey;
    const other = 'cd'.repeat(32);
    try {
      await saveGroup({ id: group.id, accountPubkey: own, name: 'Old', memberPubkeys: [own], relays: group.relays, createdAt: 1, waitingMemberPubkeys: [other, own], recreatedTo: 'old-target' });
      // A concurrent writer (e.g. another tab shrinking the waiting list) lands after sync loaded the row.
      let racing: Promise<unknown> | undefined;
      group.activeAdmins = () => {
        racing ??= saveGroup({ id: group.id, accountPubkey: own, name: 'Old', memberPubkeys: [own], relays: group.relays, createdAt: 1, waitingMemberPubkeys: [other], recreatedTo: 'new-target' });
        return [own];
      };
      const stored = await session.syncOverlay(group as never);
      await racing;
      const after = await loadGroup(group.id, own);
      expect(after).toMatchObject({ name: 'First', waitingMemberPubkeys: [other], recreatedTo: 'new-target', adminPubkeys: [own] });
      expect(stored).toEqual(after);
    } finally {
      session.dispose(); jobs.dispose();
    }
  });

  it('presents a pre-epic raw overlay row as a live group when the library lists it (AC-STATE-3)', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'pre-epic-row';
    const own = deps.handle.pubkey;
    try {
      // Exactly what the deployed post-adoption build wrote: owner-keyed, no admin/deprecation fields.
      const raw = { id: group.id, accountPubkey: own, name: 'Old name', createdAt: 7, memberPubkeys: [own], relays: group.relays };
      await set(`${own}:${group.id}`, raw, createStore('few-groups-meta', 'groups'));
      expect(groupStorage.isDeprecated(await loadGroup(group.id, own))).toBe(false);
      // Before any sync, the raw pre-epic row (as MarmotContext feeds loadAllGroups rows) is presented as-is.
      expect(session.visibleGroups([raw as never])).toEqual([raw]);

      await session.syncListed([group as never]);

      const stored = await loadGroup(group.id, own);
      expect(stored).toMatchObject({ ...raw, name: 'First', adminPubkeys: [own] });
      expect(groupStorage.isDeprecated(stored)).toBe(false);
      expect(stored).not.toHaveProperty('deprecated');
      expect(session.visibleGroups([stored!])).toEqual([stored]);
      expect(session.listLiveGroupIds()).toContain(group.id);
    } finally {
      session.dispose(); jobs.dispose();
    }
  });

  it('updates invitation cards for context changes and refuses cancellation of unproven legacy markers', async () => {
    const { session, deps, group, invitations, jobs } = setup();
    await session.start();
    await jobs.idle();
    const before = vi.mocked(deps.onInvitationsChanged).mock.calls.length;
    await session.contexts.add({ rumorId: 'context-1', sender: 'cd'.repeat(32), groupId: 'context-group', name: 'Name' });
    await jobs.idle();
    expect(vi.mocked(deps.onInvitationsChanged).mock.calls.length).toBeGreaterThan(before);
    const peer = 'ef'.repeat(32);
    const foreign = createSponsorDeclineMarkerStore('23'.repeat(32));
    await foreign.record(group.id, peer, 'foreign-ref');
    expect(await session.cancelInvitation(group.id, { account: peer, inviteeRef: 'foreign-ref' })).toBe(false);
    expect(await foreign.get(group.id, peer)).toMatchObject({ inviteeRef: 'foreign-ref' });
    const store = createSponsorDeclineMarkerStore(deps.handle.pubkey);
    await store.record(group.id, peer, 'current-ref');
    expect(await session.cancelInvitation(group.id, { account: peer, inviteeRef: 'current-ref' })).toBe(false);
    await store.record(group.id, peer, 'current-ref', undefined, undefined, false, { candidateId: 'legacy-candidate' });
    expect(await session.cancelInvitation(group.id, { account: peer, inviteeRef: 'current-ref', candidateId: 'legacy-candidate' })).toBe(false);
    expect(await store.get(group.id, peer)).toMatchObject({ inviteeRef: 'current-ref', candidateId: 'legacy-candidate' });
    expect(invitations.currentIssuance).not.toHaveBeenCalled();
    expect(group.removeMember).not.toHaveBeenCalled();
    session.dispose(); jobs.dispose();
  });

  it('rechecks the selected issuance before cancelling an operation-backed invitation', async () => {
    const { session, deps, group, invitations, jobs } = setup();
    const recipient = '76'.repeat(32);
    const pair = { groupId: group.id, operationId: 'root', inviteeRef: 'reused-key' };
    const delivery = {
      ...pair, recipient, candidateId: 'candidate', welcomeId: 'welcome', operationRef: 'invite', issuance: 'initial' as const, issuedAt: 1,
    };
    const selection = { ...pair, status: 'current' as const, occupancy: 'occupying' as const, candidateId: delivery.candidateId, lastKnown: false };
    const store = createSponsorDeclineMarkerStore(deps.handle.pubkey);
    await store.prepareInviteOperation(group.id, recipient, { operationRef: delivery.operationRef, invitedAt: 1 });
    await store.bindRecordedDelivery(delivery, selection);
    invitations.currentIssuance.mockResolvedValueOnce({ ...selection, candidateId: 'new-branch' }).mockResolvedValueOnce(selection);
    const request = { account: recipient, inviteeRef: pair.inviteeRef, operationRef: delivery.operationRef, candidateId: delivery.candidateId };
    expect(await session.cancelInvitation(group.id, { ...request, operationRef: 'older-invite', candidateId: 'older-candidate' })).toBe(false);
    expect(invitations.currentIssuance).not.toHaveBeenCalled();
    expect(await session.cancelInvitation(group.id, request)).toBe(false);
    expect(group.removeMember).not.toHaveBeenCalled();
    expect(await session.cancelInvitation(group.id, request)).toBe(true);
    expect(group.removeMember).toHaveBeenCalledExactlyOnceWith(recipient);
    await session.dispose();
    jobs.dispose();
  });

  it('withholds an operation-backed roster marker after a remote membership commit', async () => {
    const { session, deps, group, invitations, jobs } = setup();
    const recipient = '77'.repeat(32);
    const pair = { groupId: group.id, operationId: 'remote-root', inviteeRef: 'remote-key' };
    const delivery = {
      ...pair, recipient, candidateId: 'current', welcomeId: 'issued', operationRef: 'remote', issuance: 'initial' as const, issuedAt: 1,
    };
    const selection = { ...pair, status: 'current' as const, occupancy: 'occupying' as const, candidateId: delivery.candidateId, lastKnown: false };
    const store = createSponsorDeclineMarkerStore(deps.handle.pubkey);
    await store.prepareInviteOperation(group.id, recipient, { operationRef: delivery.operationRef, invitedAt: 1 });
    await store.bindRecordedDelivery(delivery, selection);
    invitations.deliveries.mockResolvedValue({ deliveries: [delivery], complete: true });
    invitations.currentIssuance.mockResolvedValue(selection);
    await session.start();
    await jobs.idle();
    expect((await store.get(group.id, recipient))?.issuanceUnavailable).toBeUndefined();

    invitations.currentIssuance.mockResolvedValue({ ...selection, occupancy: 'ended' });
    session.onGroupNotification(group as unknown as MarmotGroup, { type: 'applied', kind: 'memberRemoved' } as never);
    await jobs.idle();
    expect(await store.get(group.id, recipient)).toMatchObject({ candidateId: delivery.candidateId, issuanceUnavailable: true });
    expect(deps.onGroupsChanged).toHaveBeenCalled();
    await session.dispose();
    jobs.dispose();
  });

  it('projects fence observations into the live group view without persisting them', async () => {
    const { session, deps, group, jobs, loseLease } = setup();
    group.id = 'availability-overlay';
    const row = { id: group.id, accountPubkey: deps.handle.pubkey, name: group.name, memberPubkeys: [], relays: [], createdAt: 1 };
    await saveGroup(row);
    const fenced = { fence: { state: 'fenced', cause: 'lost-path-secrets' }, sync: 'synced', membership: 'member', writable: false } as const;
    session.onGroupAvailability(group.id, fenced);
    session.onGroupAvailability(group.id, fenced);
    expect(session.isGroupFenced(group.id)).toBe(true);
    expect(session.isGroupFenced('another-group')).toBe(false);
    await expect(session.invite(group.id, 'b0'.repeat(32))).rejects.toThrow('Group is fenced');
    expect(group.invite).not.toHaveBeenCalled();
    expect(session.visibleGroups([row])).toEqual([{ ...row, fenced: true }]);
    expect(deps.onGroupsChanged).toHaveBeenCalledOnce();
    expect(await loadGroup(group.id, deps.handle.pubkey)).toEqual(row);
    loseLease();
    session.onGroupAvailability(group.id, { ...fenced, fence: { state: 'clear' } });
    expect(session.visibleGroups([row])).toEqual([{ ...row, fenced: true }]);
    await session.dispose();
    jobs.dispose();
  });

  it('associates a legacy bound request and reattaches its durably joined group at startup', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const consuming = new Promise<void>((resolve) => { entered = resolve; });
    const consumeClaim = outbound.consumeOutboundJoinRequestClaim;
    const consume = vi.spyOn(outbound, 'consumeOutboundJoinRequestClaim').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      await consumeClaim(...args);
    });
    const { session, deps, group, invitations, jobs } = setup();
    group.id = 'reattach-committed-join';
    const account = deps.handle.pubkey;
    const sponsor = 'b4'.repeat(32);
    const pendingRequest = { accountPubkey: account, adminPubkeyHex: sponsor, nonce: 'committed-join', groupName: group.name, sentAt: Date.now() };
    await outbound.saveOutboundJoinRequest(pendingRequest);
    await outbound.claimOutboundJoinRequest(account, pendingRequest, 'committed-welcome');
    const accept = vi.spyOn(invitations, 'accept').mockRejectedValue(new Error('accept reply lost'));
    expect(await loadGroup(group.id, account)).toBeUndefined();
    invitations.outcome.mockResolvedValue({ status: 'joined', groupId: group.id, via: 'adoption' });

    const startup = session.start();
    try {
      await consuming;
      const saved = await loadGroup(group.id, account);
      expect(saved).toMatchObject({ id: group.id, accountPubkey: account });
      expect(outbound.getSnapshot().find(({ nonce }) => nonce === pendingRequest.nonce)).toMatchObject({ claimedGroupId: group.id });
      expect(session.visibleGroups([saved!])).toEqual([saved]);
      release();
      await startup;
      await jobs.idle();

      expect(accept).not.toHaveBeenCalled();
      expect(session.visibleGroups([saved!])).toEqual([saved]);
      expect(await outbound.loadBoundOutboundJoinRequests(account)).not.toContainEqual(expect.objectContaining({ nonce: pendingRequest.nonce }));
      expect(deps.onJoined).toHaveBeenCalledExactlyOnceWith(group.id);
    } finally {
      release();
      await startup.catch(() => undefined);
      await session.dispose();
      jobs.dispose();
      consume.mockRestore();
    }
  });

  it('recovers SDK-confirmed notices per sponsor without changing legacy roster records', async () => {
    const first = setup();
    const second = setup('23'.repeat(32));
    const id = 'decline-with-two-sponsors';
    first.group.id = second.group.id = id;
    const peer = '45'.repeat(32);
    const firstStore = createSponsorDeclineMarkerStore(first.deps.handle.pubkey);
    const secondStore = createSponsorDeclineMarkerStore(second.deps.handle.pubkey);
    for (const [store, ref] of [[firstStore, 'first-ref'], [secondStore, 'second-ref'], [pendingDirectInviteMarkerStore, 'ownerless-ref']] as const) {
      await store.record(id, peer, ref);
      await store.markDeclined(id, ref);
      await store.setPhase(id, peer, ref, 'announce-pending');
      await store.record(id, peer, `${ref}-replacement`);
    }
    await secondStore.record(id, peer, 'second-ref-replacement');
    const ownerlessLive = '89'.repeat(32);
    await recordPendingDirectInvite(id, ownerlessLive, 'ownerless-live');
    await pendingDirectInviteMarkerStore.markDeclined(id, 'ownerless-live');
    await pendingDirectInviteMarkerStore.setPhase(id, ownerlessLive, 'ownerless-live', 'announce-pending');

    const firstNotice = await firstStore.getDeclined(id, peer, 'first-ref');
    expect(firstNotice).toMatchObject({ archived: true });
    expect(await secondStore.getDeclined(id, peer, 'first-ref')).toBeUndefined();
    expect(await secondStore.clearAnnouncement(id, firstNotice!)).toBe(false);
    expect(await secondStore.getDeclined(id, peer, 'ownerless-ref')).toBeUndefined();
    expect(await secondStore.getDeclined(id, ownerlessLive, 'ownerless-live')).toBeUndefined();

    for (const [account, store, ref] of [[first, firstStore, 'first-ref'], [second, secondStore, 'second-ref']] as const) {
      const candidateId = (account === first ? '1' : '2').repeat(64);
      const candidate: DeclineCandidate = {
        candidateId, groupId: id, recipient: peer, inviteeRef: ref, welcomeId: ref,
        status: 'actionable', basis: 'qualified', rev: 1, cleanupRef: ref as DeclineCandidate['cleanupRef'],
      };
      account.invitations.declineCandidates.mockResolvedValue({ candidates: [candidate], complete: true });
      account.invitations.cleanupDisposition.mockResolvedValue({
        groupId: id, candidateId, disposition: 'removed-settled', commitDigest: ref, lastKnown: false,
      });
      await account.session.start();
      await account.jobs.idle();
      await expect.poll(() => account.group.send.mock.calls.length).toBe(1);
      const operation = await store.getNoticePublication(id, candidateId);
      expect(account.group.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type: 'application', operationRef: operation?.operationRef, requiresCleanup: candidate.cleanupRef,
        rumor: expect.objectContaining({
          kind: 9, content: JSON.stringify({ type: 'invite_lifecycle', event: 'declined', pubkey: peer, id: `${id}:${candidateId}` }),
        }),
      }));
      const outcome = {
        intentId: ref, outcome: 'confirmed', eventId: `outer:${ref}`, operationRef: operation?.operationRef, handoffs: 1, at: 1,
      } satisfies PublicationOutcome;
      account.group.publicationOutcomes.mockResolvedValueOnce([outcome]);
      account.group.ownMessageStatus.mockResolvedValue({
        eventId: outcome.eventId, operationRef: outcome.operationRef, status: 'on-history', lastKnown: false,
      });
      account.session.onDeclinePublication({ ...outcome, groupId: id });
      await expect.poll(async () => (await store.getNoticePublication(id, candidateId))?.eventId).toBe(outcome.eventId);
      expect(await (account === first ? secondStore : firstStore).getNoticePublication(id, candidateId)).toBeUndefined();
      if (account === first) {
        account.group.ownMessageStatus.mockResolvedValue({
          eventId: outcome.eventId, operationRef: outcome.operationRef, status: 'withdrawn', lastKnown: false,
        });
        account.session.onGroupNotification(account.group as unknown as MarmotGroup, {
          type: 'message-withdrawn', eventId: outcome.eventId, acceptedDigest: 'withdrawn-branch',
        });
        await expect.poll(() => account.group.send.mock.calls.length).toBe(2);
        const [[firstSend], [replacement]] = account.group.send.mock.calls;
        if (firstSend.type !== 'application' || replacement.type !== 'application') throw new Error('Expected application notices');
        expect(replacement.operationRef).not.toBe(firstSend.operationRef);
        expect(replacement.rumor.content).toBe(firstSend.rumor.content);
      }
      expect(account.group.removeMember).not.toHaveBeenCalled();
      expect(await secondStore.get(id, peer)).toMatchObject({ inviteeRef: 'second-ref-replacement', declined: false });
      await account.session.dispose();
      account.jobs.dispose();
    }
    expect(await pendingDirectInviteMarkerStore.getDeclined(id, peer, 'ownerless-ref')).toBeDefined();
    expect(await pendingDirectInviteMarkerStore.getDeclined(id, ownerlessLive, 'ownerless-live')).toBeDefined();
    await pendingDirectInviteMarkerStore.clearIfRef(id, ownerlessLive, 'ownerless-live');
  });
  it('aborts a purge when the lease is lost during group lookup', async () => {
    const { session, deps, group, loseLease, jobs } = setup();
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    deps.handle.client.groups.get = vi.fn(async () => { started(); await wait; return undefined; });
    const purge = session.purger.purgeLocalGroup(group.id);
    await begun;
    loseLease();
    release();
    await expect(purge).rejects.toMatchObject({ unloadable: false, failures: [{ step: 'get-group', error: { code: 'disposed' } }] });
    expect(deps.history.purge).not.toHaveBeenCalled();
    expect(deps.sender.forgetGroup).not.toHaveBeenCalled();
    session.dispose(); jobs.dispose();
  });
  it('does not start app-store deletion when lease is lost during the rejoin check', async () => {
    const { session, deps, group, loseLease, jobs } = setup();
    await saveGroup({ id: group.id, accountPubkey: deps.handle.pubkey, name: 'Kept', memberPubkeys: [], relays: [], createdAt: 1 });
    group.name = 'Kept'; // any queued overlay refresh must preserve the fixture
    await set(`few:messages:${group.id}`, ['keep']);
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    deps.handle.client.groups.get = vi.fn(async () => { if (++calls === 2) { started(); await wait; } return undefined; });
    const purge = session.purger.purgeLocalGroup(group.id);
    await begun;
    loseLease(); release();
    await expect(purge).rejects.toMatchObject({ unloadable: false });
    expect(await get(`few:messages:${group.id}`)).toEqual(['keep']);
    expect(await loadGroup(group.id, deps.handle.pubkey)).toMatchObject({ name: 'Kept' });
    session.dispose(); jobs.dispose();
  });
  it('refuses writes and reconciliation without the lease', async () => {
    const { session, group, loseLease, jobs } = setup();
    loseLease();
    await expect(session.create('x')).rejects.toThrow('not writable');
    await expect(session.syncOverlay(group as never)).rejects.toThrow('not writable');
    await expect(session.purger.purgeLocalGroup(group.id)).rejects.toThrow('not writable');
    session.onGroupRemoved({ groupId: group.id });
    await jobs.idle();
    expect(group.abandon).not.toHaveBeenCalled();
    session.dispose(); jobs.dispose();
  });
  it('keeps the link relay set and link-key publish port out of the public surface (the link-admission service is their one consumer)', async () => {
    const { session, jobs } = setup();
    expect(session).not.toHaveProperty('linkRelaySet');
    expect(session).not.toHaveProperty('publishLinkKeyEvent');
    session.dispose(); jobs.dispose();
  });
  it('lists surviving ids without reading group handles again', async () => {
    const { session, group, jobs } = setup();
    await session.syncListed([group as never]);
    Object.defineProperty(group, 'id', { get: () => { throw new Error('not-a-member'); } });
    expect(session.listLiveGroupIds()).toEqual(['group-1']);
    await session.dispose(); jobs.dispose();
  });

  it('drains an inbox save and fences subsequent seen writes during disposal', async () => {
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const get = vi.spyOn(joinRequestStorePorts.inviteLinks, 'get').mockResolvedValue({ groupId: 'group-1', muted: false, createdAt: Date.now(), expiresAt: Date.now() + 100000 } as never);
    const has = vi.spyOn(joinRequestStorePorts.seen, 'has').mockResolvedValue(false);
    const add = vi.spyOn(joinRequestStorePorts.seen, 'add').mockResolvedValue();
    const load = vi.spyOn(joinRequestStorePorts.requests, 'loadAll').mockResolvedValue([]);
    const save = vi.spyOn(joinRequestStorePorts.requests, 'save').mockImplementation(async () => { started(); await pending; });
    const { session, jobs } = setup();
    const handling = Promise.resolve(session.inboxHandlers.joinRequest({ kind: JOIN_REQUEST_KIND, id: 'rumor', pubkey: 'cd'.repeat(32), content: JSON.stringify({ type: 'join_request', nonce: 'n', name: 'name' }) } as never, {} as never));
    await begun;
    let done = false;
    const disposal = session.dispose().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await handling;
    await disposal;
    expect(add).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
    jobs.dispose();
    get.mockRestore(); has.mockRestore(); add.mockRestore(); load.mockRestore(); save.mockRestore();
  });

  it('drains an outbound record write before releasing the session', async () => {
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const save = vi.spyOn(outbound, 'saveOutboundJoinRequest').mockImplementation(async () => { started(); await pending; return true; });
    const { session, jobs } = setup();
    const sending = session.sendJoinRequest({ adminPubkeyHex: 'cd'.repeat(32), nonce: 'drain', groupName: 'Group' });
    await begun;
    let done = false;
    const disposal = session.dispose().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await sending;
    await disposal;
    save.mockRestore(); jobs.dispose();
  });

  it('does not persist an outbound record when delivery finishes after disposal', async () => {
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const save = vi.spyOn(outbound, 'saveOutboundJoinRequest');
    const { session, deps, jobs } = setup();
    deps.handle.client.extensions.sendInboxRumor = vi.fn(async () => { started(); await pending; return { status: 'delivered' as const }; });
    const sending = session.sendJoinRequest({ adminPubkeyHex: 'cd'.repeat(32), nonce: 'late', groupName: 'Group' });
    await begun;
    await session.dispose();
    release();
    await sending;
    expect(save).not.toHaveBeenCalled();
    save.mockRestore(); jobs.dispose();
  });

  it('drains an approval profile write during disposal', async () => {
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const merge = vi.spyOn(groupStorage, 'mergeMemberProfile').mockImplementation(async () => { started(); await pending; return true; });
    const { session, group, jobs } = setup();
    group.leaves = () => [1] as never[];
    const approval = session.approveJoinRequest({ eventId: 'approval', groupId: group.id, pubkeyHex: 'cd'.repeat(32), nonce: 'approval', nickname: 'Alice', receivedAt: Date.now() });
    await begun;
    let done = false;
    const disposal = session.dispose().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await approval;
    await disposal;
    merge.mockRestore(); jobs.dispose();
  });

  it('finishes an overlay sync before a concurrent removal purges it', async () => {
    const { session, deps, group, jobs } = setup();
    const realLoad = groupStorage.loadGroup;
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    const load = vi.spyOn(groupStorage, 'loadGroup').mockImplementation(async (id) => {
      if (first) { first = false; started(); await pending; }
      return realLoad(id);
    });
    let abandoned = false;
    const id = group.id;
    group.members = () => abandoned ? [] : [deps.handle.pubkey];
    group.abandon = vi.fn(async () => { abandoned = true; });
    deps.handle.client.groups.get = vi.fn(async () => abandoned ? undefined : group as never);
    const sync = session.syncListed([group as never]);
    await begun;
    group.members = () => [];
    let purgeStarted!: () => void;
    const purgeBegun = new Promise<void>((resolve) => { purgeStarted = resolve; });
    deps.handle.enqueue = (job) => jobs.enqueue(async () => { purgeStarted(); await job(); });
    session.onGroupRemoved({ groupId: id });
    await purgeBegun;
    release();
    await sync;
    await jobs.idle();
    expect(await realLoad(id)).toBeUndefined();
    expect(session.listLiveGroupIds()).not.toContain(id);
    load.mockRestore(); await session.dispose(); jobs.dispose();
  });

  it('skips a listed handle already abandoned before reconciliation', async () => {
    const { session, group, jobs } = setup();
    Object.defineProperty(group, 'id', { get: () => { throw new Error('not-a-member'); } });
    await expect(session.syncListed([group as never])).resolves.toBeUndefined();
    expect(session.listLiveGroupIds()).toEqual([]);
    await session.dispose(); jobs.dispose();
  });

  it('fences approval profile persistence after disposal during invite usage', async () => {
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const usage = vi.spyOn(inviteLinks, 'incrementInviteLinkUsage').mockImplementation(async () => { started(); await pending; });
    const merge = vi.spyOn(groupStorage, 'mergeMemberProfile');
    const { session, group, jobs } = setup();
    group.leaves = () => [1] as never[];
    const approval = session.approveJoinRequest({ eventId: 'late-approval', groupId: group.id, pubkeyHex: 'cd'.repeat(32), nonce: 'late-approval', nickname: 'Alice', receivedAt: Date.now() });
    await begun;
    const disposal = session.dispose();
    release();
    await approval;
    await disposal;
    expect(merge).not.toHaveBeenCalled();
    usage.mockRestore(); merge.mockRestore(); jobs.dispose();
  });

});

describe('revival of deprecated groups the library lists again (AC-STATE-4)', () => {
  const successor = { groupId: 'next-group', inviter: 'ee'.repeat(32) };

  async function deprecatedRow(id: string, own: string) {
    const row = groupStorage.markDeprecated({
      id, accountPubkey: own, name: 'Old', createdAt: 3, memberPubkeys: [own], relays: [], adminPubkeys: [own], successor, recreatedTo: 'recreated',
    }, 'incompatible', 4242);
    await saveGroup(row);
    await set(`few:messages:${id}`, [{ id: 'kept' }]);
    return row;
  }

  it('syncing a deprecated listed id brings it back live: deprecated and successor removed, history and other fields kept, no re-deprecation', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'revive-listed';
    const own = deps.handle.pubkey;
    try {
      await deprecatedRow(group.id, own);
      expect(groupStorage.isDeprecated(await loadGroup(group.id, own))).toBe(true);

      await session.syncListed([group as never]);

      const live = (await loadGroup(group.id, own))!;
      expect(groupStorage.isDeprecated(live)).toBe(false);
      expect(live).not.toHaveProperty('deprecated');
      expect(live).not.toHaveProperty('successor');
      expect(live).toMatchObject({ name: 'First', recreatedTo: 'recreated', adminPubkeys: [own], createdAt: 3 });
      expect((await loadMessages(group.id)).messages).toHaveLength(1);
      expect(deps.onGroupsChanged).toHaveBeenCalled();

      group.name = 'Renamed';
      await session.syncListed([group as never]);
      expect(await loadGroup(group.id, own)).toMatchObject({ name: 'Renamed' });
      expect(groupStorage.isDeprecated(await loadGroup(group.id, own))).toBe(false);
    } finally {
      await session.dispose(); jobs.dispose();
    }
  });

  it('every live sync revives, not only the startup list (accepting an invitation to the same group id)', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'revive-accepted';
    const own = deps.handle.pubkey;
    try {
      await deprecatedRow(group.id, own);
      const stored = await session.syncOverlay(group as never);
      expect(groupStorage.isDeprecated(stored)).toBe(false);
      expect(groupStorage.isDeprecated(await loadGroup(group.id, own))).toBe(false);
      expect(deps.onGroupsChanged).toHaveBeenCalled();
    } finally {
      await session.dispose(); jobs.dispose();
    }
  });

  it('reviveDeprecated leaves a live row untouched and does not revive other accounts rows', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'revive-noop';
    const own = deps.handle.pubkey;
    const other = 'cd'.repeat(32);
    try {
      await saveGroup({ id: group.id, accountPubkey: own, name: 'Live', createdAt: 1, memberPubkeys: [own], relays: [] });
      const theirs = groupStorage.markDeprecated({ id: group.id, accountPubkey: other, name: 'Theirs', createdAt: 1, memberPubkeys: [other], relays: [] }, 'legacy', 9);
      await saveGroup(theirs);
      const before = await loadGroup(group.id, own);
      deps.onGroupsChanged = vi.fn();
      await session.reviveDeprecated(group.id);
      expect(await loadGroup(group.id, own)).toEqual(before);
      expect(await loadGroup(group.id, other)).toEqual(theirs);
    } finally {
      await session.dispose(); jobs.dispose();
    }
  });

  it('revival and purge of one id are mutually exclusive: a revival queued behind a running purge does not resurrect the purged row', async () => {
    const { session, deps, group, jobs } = setup();
    group.id = 'revive-vs-purge';
    const own = deps.handle.pubkey;
    try {
      await deprecatedRow(group.id, own);
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      deps.handle.client.groups.get = vi.fn(async () => { await gate; return undefined; });
      const purge = session.purger.purgeLocalGroup(group.id);
      await Promise.resolve();
      const revive = session.reviveDeprecated(group.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(groupStorage.isDeprecated(await loadGroup(group.id, own))).toBe(true); // the revival waits for the purge's lock
      open();
      await purge;
      await revive;
      expect(await loadGroup(group.id, own)).toBeUndefined();
    } finally {
      await session.dispose(); jobs.dispose();
    }
  });
});

describe('competing Welcome of a held group (AC-ADM-9)', () => {
  it('accepting a competing Welcome of a HELD group that the library keeps out is a decision, not an error; for a group not held it still is an error (AC-ADM-9)', async () => {
    const { session, deps, group, invitations, jobs } = setup();
    const sponsor = 'cd'.repeat(32);
    const welcome = (id: string) => ({ id, groupId: group.id, sponsorAccount: sponsor, sponsors: [sponsor], keyPackageRef: `kp-${id}`, receivedAt: Date.now() });
    const list = [welcome('i1'), welcome('i2')];
    (invitations.pending as ReturnType<typeof vi.fn>).mockImplementation(async () => list as never);
    invitations.outcome.mockImplementation(async (id: string) => id === 'i1' ? { status: 'joined', groupId: group.id, via: 'adoption' } : { status: 'not-joined', reason: 'kept-out', groupId: group.id });
    try {
      // not held yet: a kept-out answer is still a failed accept
      await expect(session.accept('i2')).rejects.toThrow('Invitation did not join the group');
      await session.accept('i1'); // joins: the session now holds the group
      const losing = { ...group, marker: 'library-returned-other-handle' };
      (invitations as { accept: unknown }).accept = async () => losing;
      const attached = (deps.attachGroup as ReturnType<typeof vi.fn>).mock.calls.length;
      await expect(session.accept('i2')).resolves.toBe(group); // the HELD handle, never the one the library returned
      expect((deps.attachGroup as ReturnType<typeof vi.fn>).mock.calls.slice(attached).every(([g]) => g !== losing)).toBe(true);
      expect((deps.onError as ReturnType<typeof vi.fn>).mock.calls.filter(([e]) => String(e).includes('did not join'))).toEqual([]);
    } finally {
      await session.dispose(); jobs.dispose();
    }
  });
});
