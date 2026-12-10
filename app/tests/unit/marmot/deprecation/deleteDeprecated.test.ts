// @vitest-environment node
/**
 * AC-VIEW-4 / AC-VIEW-7: the local-only delete of a deprecated group, driven through the real session
 * (`membership.deleteDeprecated`) over the real stores: it removes the overlay row and the group's history, keeps
 * history another local account's row with the same id still uses, publishes nothing, and works only for the tab
 * holding the lease.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore, get, keys, set } from 'idb-keyval';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { clearAllGroupData } from '@/src/lib/marmot/groupSessionStores';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { claimBareGroup, loadAllGroups, loadGroup, loadMemberProfiles, mergeMemberProfile, reviveStoredGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { appendMessage, loadMessages } from '@/src/lib/marmot/chatPersistence';
import { loadPolls, releasePollPurgeMark, savePoll } from '@/src/lib/marmot/pollPersistence';
import { claimLegacyGroups, DeprecatedDeleteRefusedError, deleteDeprecatedGroup } from '@/src/lib/marmot/deprecation';
import { createRecordingGroup } from '../../helpers/recordingGroup';

const OWN = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const PEER = 'ef'.repeat(32);
const GROUP_ID = 'group-delete-deprecated';
const DEPRECATED = { reason: 'legacy' as const, at: 5 };

async function reset() {
  for (const [db, name] of [['few-groups-meta', 'groups'], ['keyval-store', 'keyval'], ['few-member-profiles', 'profiles']] as const) await clear(createStore(db, name));
  releasePollPurgeMark(GROUP_ID);
}

async function seedHistory() {
  await appendMessage(GROUP_ID, { id: 'm1', content: 'history', senderPubkey: PEER, groupId: GROUP_ID, createdAt: 1 });
  await savePoll({ id: 'poll-1', groupId: GROUP_ID, title: 'Q', options: [], pollType: 'singlechoice', creatorPubkey: PEER, createdAt: 1, closed: false });
  await mergeMemberProfile(GROUP_ID, { pubkeyHex: PEER, nickname: 'Peer', avatar: null, updatedAt: '2026-01-01' });
}

const historyOf = async () => ({
  messages: (await loadMessages(GROUP_ID)).messages.length,
  polls: (await loadPolls(GROUP_ID)).length,
  profiles: (await loadMemberProfiles(GROUP_ID)).length,
});

async function setup(options: { deprecated?: boolean; live?: boolean } = {}) {
  const recording = createRecordingGroup(GROUP_ID, OWN);
  const jobs = createJobQueue();
  let leased = true;
  const gate: { wait: Promise<void> | null } = { wait: null };
  const tracker = createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } });
  const sender = createGroupRumorSender({ ownPubkey: OWN, tracker, guardApplicationPublications: true });
  const invitations = {
    pending: async () => [], accept: async () => recording.group, decline: async () => {},
    outcome: async () => ({ status: 'unknown' }), declineCandidates: async () => ({ candidates: [], complete: true }),
    deliveries: async () => ({ deliveries: [], complete: true }), currentIssuance: vi.fn(), cleanupDisposition: vi.fn(),
  };
  const history = { purge: vi.fn(async () => {}) };
  const onGroupsChanged = vi.fn();
  const deps = {
    handle: {
      pubkey: OWN, leaseHeld: () => leased, enqueue: jobs.enqueue,
      // A deprecated group has no live handle: the library does not hold it.
      client: { groups: { get: async () => { await gate.wait; return options.live ? recording.group : undefined; }, create: async () => recording.group }, invitations, extensions: recording.inbox },
    },
    transport: recording.transport, defaultRelays: ['wss://relay.example'], history, sender,
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged, onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
  } as unknown as GroupSessionMembershipDeps;
  await saveGroup({ id: GROUP_ID, name: 'Group', memberPubkeys: [OWN, PEER], relays: [], createdAt: 1, accountPubkey: OWN, ...(options.deprecated === false ? {} : { deprecated: DEPRECATED }) });
  await seedHistory();
  return { session: createGroupSessionMembership(deps), gate, recording, history, onGroupsChanged, tracker, loseLease: () => { leased = false; } };
}

describe('deleting a deprecated group', () => {
  beforeEach(reset);

  it('removes the overlay row and the history, refreshes the list and publishes nothing (AC-VIEW-4)', async () => {
    const { session, recording, history, onGroupsChanged, tracker } = await setup();
    expect(await historyOf()).toEqual({ messages: 1, polls: 1, profiles: 1 });
    await session.deleteDeprecated(GROUP_ID);
    expect(await loadGroup(GROUP_ID, OWN)).toBeUndefined();
    expect(await historyOf()).toEqual({ messages: 0, polls: 0, profiles: 0 });
    expect(history.purge).toHaveBeenCalledWith(GROUP_ID);
    expect(onGroupsChanged).toHaveBeenCalled();
    expect(recording.published).toEqual([]);
    tracker.dispose();
  });

  it('keeps the history another local account\'s row with the same group id still uses', async () => {
    const { session, tracker } = await setup();
    await saveGroup({ id: GROUP_ID, name: 'Group', memberPubkeys: [OTHER, PEER], relays: [], createdAt: 1, accountPubkey: OTHER, deprecated: DEPRECATED });
    await session.deleteDeprecated(GROUP_ID);
    expect(await loadGroup(GROUP_ID, OWN)).toBeUndefined();
    expect((await loadGroup(GROUP_ID, OTHER))?.deprecated).toEqual(DEPRECATED);
    expect(await historyOf()).toEqual({ messages: 1, polls: 1, profiles: 1 });
    tracker.dispose();
  });

  it('does not reimport a deleted legacy group after a stale tab rewrites its bare row', async () => {
    const { session, tracker } = await setup();
    try {
      await session.deleteDeprecated(GROUP_ID);
      expect(await loadAllGroups()).toEqual([]);
      const meta = createStore('few-groups-meta', 'groups');
      const oldTabRows = (await Promise.all((await keys(meta)).map((key) => get(key, meta))))
        .filter((row) => row !== undefined);
      expect(oldTabRows).toEqual([]);
      await set(GROUP_ID, { id: GROUP_ID, name: 'Stale group', memberPubkeys: [OWN, OTHER], relays: [], createdAt: 1 }, meta);

      const readLegacyAdmins = vi.fn(async () => 'unknown' as const);
      expect((await claimLegacyGroups(OWN, { readLegacyAdmins })).claimed).toEqual([]);
      expect(readLegacyAdmins).not.toHaveBeenCalled();
      expect(await loadGroup(GROUP_ID, OWN)).toBeUndefined();
      expect(await loadAllGroups(OWN)).toEqual([]);
      expect(await loadAllGroups(OTHER)).toEqual([expect.objectContaining({ id: GROUP_ID })]);
      expect(await claimBareGroup(GROUP_ID, OWN, { at: 10 })).toBe('skipped');

      expect((await claimLegacyGroups(OTHER, { readLegacyAdmins })).claimed).toEqual([GROUP_ID]);
      expect(await loadGroup(GROUP_ID, OTHER)).toMatchObject({ accountPubkey: OTHER, name: 'Stale group' });
      expect(await loadGroup(GROUP_ID, OWN)).toBeUndefined();
    } finally {
      await session.dispose();
      tracker.dispose();
    }
  });

  it('drops a stale duplicate when the same account has since rejoined and still owns the group', async () => {
    const { session, tracker } = await setup();
    try {
      await session.deleteDeprecated(GROUP_ID);
      const live = { id: GROUP_ID, name: 'Rejoined', accountPubkey: OWN, memberPubkeys: [OWN, OTHER], relays: [], createdAt: 2 };
      await saveGroup(live, undefined, { live: true });
      await saveGroup({ ...live, deprecated: { reason: 'incompatible', at: 9 } });
      await set(GROUP_ID, { ...live, name: 'Stale group', accountPubkey: undefined }, createStore('few-groups-meta', 'groups'));

      const readLegacyAdmins = vi.fn(async () => 'unknown' as const);
      expect((await claimLegacyGroups(OWN, { readLegacyAdmins })).dropped).toEqual([GROUP_ID]);
      expect((await claimLegacyGroups(OTHER, { readLegacyAdmins })).claimed).toEqual([]);
      expect(readLegacyAdmins).not.toHaveBeenCalled();
      expect(await loadGroup(GROUP_ID, OWN)).toMatchObject({ name: 'Rejoined', deprecated: { reason: 'incompatible' } });
    } finally {
      await session.dispose();
      tracker.dispose();
    }
  });

  it('keeps the explicit deletion when a different local account wipes its data', async () => {
    const { session, tracker } = await setup();
    try {
      await session.deleteDeprecated(GROUP_ID);
      await saveGroup({ id: GROUP_ID, name: 'Other copy', accountPubkey: OTHER, memberPubkeys: [OTHER], relays: [], createdAt: 1 });
      await clearAllGroupData(OTHER);
      expect(await loadAllGroups()).toEqual([]);
      await set(GROUP_ID, { id: GROUP_ID, name: 'Stale group', memberPubkeys: [OWN], relays: [], createdAt: 1 },
        createStore('few-groups-meta', 'groups'));
      expect((await claimLegacyGroups(OWN, { readLegacyAdmins: async () => 'unknown' })).claimed).toEqual([]);
    } finally {
      await session.dispose();
      tracker.dispose();
    }
  });

  it('refuses a group that is not deprecated and deletes nothing', async () => {
    const { session, recording, tracker } = await setup({ deprecated: false });
    await expect(session.deleteDeprecated(GROUP_ID)).rejects.toMatchObject({ name: 'DeprecatedDeleteRefusedError', code: 'not-deprecated' });
    expect(await loadGroup(GROUP_ID, OWN)).toBeDefined();
    expect(await historyOf()).toEqual({ messages: 1, polls: 1, profiles: 1 });
    expect(recording.published).toEqual([]);
    tracker.dispose();
  });

  it('refuses an unknown group', async () => {
    const { session, tracker } = await setup();
    await expect(session.deleteDeprecated('missing')).rejects.toBeInstanceOf(DeprecatedDeleteRefusedError);
    expect(await loadGroup(GROUP_ID, OWN)).toBeDefined();
    tracker.dispose();
  });

  it('only the tab holding the lease can delete (AC-VIEW-7, action layer)', async () => {
    const { session, history, loseLease, tracker } = await setup();
    loseLease();
    await expect(session.deleteDeprecated(GROUP_ID)).rejects.toMatchObject({ code: 'disposed' });
    expect(await loadGroup(GROUP_ID, OWN)).toBeDefined();
    expect(await historyOf()).toEqual({ messages: 1, polls: 1, profiles: 1 });
    expect(history.purge).not.toHaveBeenCalled();
    tracker.dispose();
  });

  it('refuses, inside the group lock, a group revived after the caller decided to delete it', async () => {
    const { session, history, onGroupsChanged, recording, tracker } = await setup();
    // Holds the group lock (as an accept or revival does), revives the row, then releases: the delete queued
    // behind it must re-read the row at the head of its locked run.
    const revival = session.purger.withGroupLock(GROUP_ID, async () => { await reviveStoredGroup(GROUP_ID, OWN); });
    const deletion = session.deleteDeprecated(GROUP_ID);
    await revival;
    await expect(deletion).rejects.toMatchObject({ name: 'DeprecatedDeleteRefusedError', code: 'not-deprecated' });
    expect(await loadGroup(GROUP_ID, OWN)).toBeDefined();
    expect(await historyOf()).toEqual({ messages: 1, polls: 1, profiles: 1 });
    expect(history.purge).not.toHaveBeenCalled();
    expect(onGroupsChanged).toHaveBeenCalled(); // the refusal refreshes the list
    expect(recording.published).toEqual([]);
    tracker.dispose();
  });

  it('a delete that is going to be refused does not block a sync of the group while its precondition runs', async () => {
    const { session, recording, gate, tracker } = await setup({ live: true });
    let release!: () => void;
    gate.wait = new Promise<void>((resolve) => { release = resolve; });
    const deletion = session.deleteDeprecated(GROUP_ID);
    deletion.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A marked purge would reject this with 'group-purging'.
    await expect(session.syncOverlay(recording.group)).resolves.toBeDefined();
    release();
    await expect(deletion).rejects.toMatchObject({ code: 'live-handle' });
    tracker.dispose();
  });

  it('refuses a group the library holds again and does not touch its live state', async () => {
    const { session, history, onGroupsChanged, tracker } = await setup({ live: true });
    await expect(session.deleteDeprecated(GROUP_ID)).rejects.toMatchObject({ code: 'live-handle' });
    expect(history.purge).not.toHaveBeenCalled();
    // The refusal retries the revival a purging `syncListed` would have skipped: the row is live again.
    expect(await loadGroup(GROUP_ID, OWN)).toBeDefined();
    expect((await loadGroup(GROUP_ID, OWN))?.deprecated).toBeUndefined();
    expect(onGroupsChanged).toHaveBeenCalled();
    tracker.dispose();
  });

  it('deleteDeprecatedGroup runs its checks in the purger precondition, with the lease asserted around the read', async () => {
    let held = true;
    const assertLease = () => { if (!held) throw new Error('no lease'); };
    const purge = vi.fn(async (_id: string, precondition: () => Promise<void>) => { await precondition(); });
    await expect(deleteDeprecatedGroup({
      groupId: GROUP_ID, assertLease, purge, hasLiveHandle: async () => false,
      loadRow: async () => { held = false; return { deprecated: DEPRECATED }; },
    })).rejects.toThrow('no lease');
  });
});
