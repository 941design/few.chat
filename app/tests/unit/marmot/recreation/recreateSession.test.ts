// @vitest-environment node
/**
 * The session action `membership.recreate` over the real stores (AC-REC-1, AC-VIEW-2 family): it refuses a live,
 * unknown or not-eligible source and a tab without the lease, publishes nothing when it refuses, and the plain action
 * refuses a group that already has a link while "Recreate anyway" creates a new group.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import * as groupStorage from '@/src/lib/marmot/groupStorage';
import { deleteGroup, loadGroup, reviveStoredGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { createRecordingGroup } from '../../helpers/recordingGroup';
import { installLocalStorage } from '../handlers/realApp';
import { hexKey, resetOverlay, rowsOf } from './recreateHelpers';

const OWN = hexKey(0xa1);
const PEER = hexKey(0xc1);
const OTHER_ADMIN = hexKey(0xe1);
const SOURCE = 'old-group';

async function setup(row: Partial<Parameters<typeof saveGroup>[0]> | null, hooks: { afterCreate?: () => Promise<void> } = {}) {
  installLocalStorage();
  await resetOverlay();
  const recording = createRecordingGroup('new-group', OWN);
  let created = 0;
  const jobs = createJobQueue();
  let leased = true;
  const deps = {
    handle: {
      pubkey: OWN, leaseHeld: () => leased, enqueue: jobs.enqueue,
      client: {
        groups: {
          get: async (id: string) => (id.startsWith('new-group') ? { ...recording.raw, id } : undefined),
          create: async (name: string) => { created++; await hooks.afterCreate?.(); return { ...recording.raw, id: `new-group-${created}`, name }; },
        },
        invitations: { pending: async () => [], accept: async () => recording.group, decline: async () => {}, outcome: async () => ({ status: 'unknown' }),
          declineCandidates: async () => ({ candidates: [], complete: true }), deliveries: async () => ({ deliveries: [], complete: true }), currentIssuance: vi.fn(), cleanupDisposition: vi.fn() },
        extensions: { ...recording.inbox, onConfirm: () => () => undefined },
      },
    },
    // No key package anywhere: every member classifies as waiting, and nothing reaches group.invite.
    transport: { requestWithDeadline: vi.fn(async () => ({ events: [], timedOut: false })) },
    defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) },
    sender: { sendGroupRumor: async () => undefined, forgetGroup: () => undefined },
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
  } as unknown as GroupSessionMembershipDeps;
  if (row) await saveGroup({ id: SOURCE, name: 'Old group', createdAt: 1, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, PEER], deprecated: { reason: 'incompatible', at: 3 }, ...row });
  return { session: createGroupSessionMembership(deps), deps, recording, jobs, createdCount: () => created, loseLease: () => { leased = false; } };
}

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => vi.restoreAllMocks());

describe('membership.recreate', () => {
  it('creates the group, links it and parks the unreachable member as waiting; the recording transport sees no invite', async () => {
    const { session, recording, jobs, deps } = await setup({ adminPubkeys: [OWN] });
    const result = await session.recreate(SOURCE);
    expect(result).toMatchObject({ groupId: 'new-group-1', invited: [], waiting: [{ pubkey: PEER, reason: 'none-found' }] });
    expect(await loadGroup(SOURCE, OWN)).toMatchObject({ recreatedTo: 'new-group-1', deprecated: { reason: 'incompatible', at: 3 } });
    expect(await loadGroup('new-group-1', OWN)).toMatchObject({ name: 'Old group', recreatedFrom: SOURCE, waitingMemberPubkeys: [PEER] });
    expect(recording.published).toEqual([]);
    expect(deps.onGroupsChanged).toHaveBeenCalled();
    await session.dispose(); jobs.dispose();
  });

  it.each([
    ['a live group', { deprecated: undefined }, 'not-deprecated'],
    ['a deprecated group the account is no eligible recreator of', { adminPubkeys: [OTHER_ADMIN] }, 'not-eligible'],
    ['a group already linked (plain action)', { adminPubkeys: [OWN], recreatedTo: 'elsewhere' }, 'already-recreated'],
  ])('refuses %s: nothing created, nothing published', async (_label, row, code) => {
    const { session, recording, jobs, createdCount } = await setup(row);
    await expect(session.recreate(SOURCE)).rejects.toMatchObject({ name: 'RecreateRefusedError', code });
    expect(createdCount()).toBe(0);
    expect(recording.published).toEqual([]);
    expect((await rowsOf(OWN)).map((r) => r.id)).toEqual([SOURCE]);
    await session.dispose(); jobs.dispose();
  });

  it('refuses an unknown group', async () => {
    const { session, jobs, createdCount } = await setup(null);
    await expect(session.recreate('missing')).rejects.toMatchObject({ code: 'not-found' });
    expect(createdCount()).toBe(0);
    await session.dispose(); jobs.dispose();
  });

  it('a tab without the lease cannot recreate', async () => {
    const { session, jobs, loseLease, createdCount } = await setup({ adminPubkeys: [OWN] });
    loseLease();
    await expect(session.recreate(SOURCE)).rejects.toMatchObject({ code: 'disposed' });
    expect(createdCount()).toBe(0);
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBeUndefined();
    jobs.dispose();
  });

  it('"Recreate anyway" creates a second group and re-points the link; the first group stays untouched', async () => {
    const { session, jobs, createdCount } = await setup({ adminPubkeys: [OWN] });
    await session.recreate(SOURCE);
    await session.recreate(SOURCE, { anyway: true });
    expect(createdCount()).toBe(2);
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBe('new-group-2');
    expect(await loadGroup('new-group-1', OWN)).toMatchObject({ recreatedFrom: SOURCE });
    await session.dispose(); jobs.dispose();
  });

  it('the new group\'s FIRST overlay write already carries the link, and later syncs keep it (AC-REC-3)', async () => {
    const { session, jobs, recording } = await setup({ adminPubkeys: [OWN] });
    const group = await session.create('plain'); // an ordinary group has no link
    expect((await loadGroup(group.id, OWN))?.recreatedFrom).toBeUndefined();
    const writes: Array<{ id: string; recreatedFrom?: string }> = [];
    const original = groupStorage.saveGroup;
    vi.spyOn(groupStorage, 'saveGroup').mockImplementation(async (row, lease) => { writes.push({ id: row.id, recreatedFrom: row.recreatedFrom }); return original(row, lease); });
    const result = await session.recreate(SOURCE);
    expect(writes.find((w) => w.id === result.groupId)).toEqual({ id: result.groupId, recreatedFrom: SOURCE });
    // A later sync (membership changed) writes the row again and must not lose the link or the waiting list.
    await session.syncOverlay({ ...recording.raw, id: result.groupId, name: 'Old group', members: () => [OWN] } as never);
    await session.syncOverlay({ ...recording.raw, id: result.groupId, name: 'Renamed', members: () => [OWN] } as never);
    expect(await loadGroup(result.groupId, OWN)).toMatchObject({ name: 'Renamed', recreatedFrom: SOURCE, waitingMemberPubkeys: [PEER] });
    await session.dispose(); jobs.dispose();
  });

  it('a failure after the library created the group but before its row exists purges it again and surfaces the error: no unlinked duplicate', async () => {
    const { session, jobs, recording } = await setup({ adminPubkeys: [OWN] });
    const original = groupStorage.saveGroup;
    let failed = false;
    vi.spyOn(groupStorage, 'saveGroup').mockImplementation(async (row, lease) => {
      if (!failed && row.id.startsWith('new-group')) { failed = true; throw new Error('disk full'); }
      return original(row, lease);
    });
    await expect(session.recreate(SOURCE)).rejects.toThrow('disk full');
    expect(recording.published).toContain('group.abandon');
    expect(recording.published).not.toContain('group.invite');
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBeUndefined();
    expect((await rowsOf(OWN)).map((row) => row.id)).toEqual([SOURCE]);
    await session.dispose(); jobs.dispose();
  });

  it('a run that fails writing the deprecated row\'s link is RESUMED by the next click: one group, resumed', async () => {
    const { session, jobs, createdCount } = await setup({ adminPubkeys: [OWN] });
    const original = groupStorage.updateRecreationFields;
    let failed = false;
    vi.spyOn(groupStorage, 'updateRecreationFields').mockImplementation(async (id, owner, update, lease) => {
      if (!failed && id === SOURCE) { failed = true; throw new Error('write failed'); }
      return original(id, owner, update, lease);
    });
    await expect(session.recreate(SOURCE)).rejects.toThrow('write failed');
    expect(createdCount()).toBe(1);
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBeUndefined();
    const result = await session.recreate(SOURCE);
    expect(result).toMatchObject({ groupId: 'new-group-1', resumed: true });
    expect(createdCount()).toBe(1);
    expect((await rowsOf(OWN)).filter((row) => row.id !== SOURCE)).toHaveLength(1);
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBe('new-group-1');
    await session.dispose(); jobs.dispose();
  });

  it('a source deleted while the group is being created stops the run before any invite or lookup', async () => {
    const { session, jobs, deps, recording } = await setup({ adminPubkeys: [OWN] }, { afterCreate: () => deleteGroup(SOURCE, OWN) });
    await expect(session.recreate(SOURCE)).rejects.toMatchObject({ name: 'RecreateRefusedError', code: 'not-found' });
    expect(deps.transport.requestWithDeadline).not.toHaveBeenCalled();
    expect(recording.published).not.toContain('group.invite');
    expect(await loadGroup(SOURCE, OWN)).toBeUndefined();
    await session.dispose(); jobs.dispose();
  });

  it('a source revived while the group is being created is not linked and nobody is invited', async () => {
    const { session, jobs, deps } = await setup({ adminPubkeys: [OWN] }, { afterCreate: async () => { await reviveStoredGroup(SOURCE, OWN); } });
    await expect(session.recreate(SOURCE)).rejects.toMatchObject({ name: 'RecreateRefusedError', code: 'not-deprecated' });
    expect(deps.transport.requestWithDeadline).not.toHaveBeenCalled();
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBeUndefined();
    await session.dispose(); jobs.dispose();
  });

  it('does not overwrite settled waiting members when two initial overlays recover the same intent', async () => {
    const { session, deps, recording, jobs } = await setup({ adminPubkeys: [OWN] });
    const id = 'new-group-recovered';
    deps.recreationJournal = {
      load: async () => ({ sourceId: SOURCE, waiting: [PEER], members: [OWN, PEER] }),
      remove: async () => undefined,
    };
    let waiting!: () => void;
    let release!: () => void;
    const initialWrite = new Promise<void>((resolve) => { waiting = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const save = groupStorage.saveGroup;
    let once = true;
    vi.spyOn(groupStorage, 'saveGroup').mockImplementation(async (row, lease, options) => {
      if (row.id === id && once) {
        once = false;
        waiting();
        await blocked;
      }
      return save(row, lease, options);
    });
    const group = { ...recording.raw, id, members: () => [OWN] } as never;
    const first = session.syncOverlay(group);
    await initialWrite;
    try {
      await session.syncOverlay(group);
      await groupStorage.updateRecreationFields(id, OWN, () => ({ waitingMemberPubkeys: [] }));
    } finally {
      release();
      await first;
      await session.dispose();
      jobs.dispose();
    }
    expect(await loadGroup(id, OWN)).toMatchObject({ recreatedFrom: SOURCE, waitingMemberPubkeys: [] });
  });

  it('a member who holds a leaf (explicit invite, join-request approval, any path) leaves the waiting list at the next sync; unrelated syncs write nothing extra', async () => {
    const { session, jobs, recording, deps } = await setup({ adminPubkeys: [OWN] });
    const result = await session.recreate(SOURCE);
    const spy = vi.spyOn(groupStorage, 'updateRecreationFields');
    const changed = deps.onGroupsChanged as ReturnType<typeof vi.fn>;
    changed.mockClear();
    await session.syncOverlay({ ...recording.raw, id: result.groupId, name: 'Old group', members: () => [OWN] } as never);
    expect(spy).not.toHaveBeenCalled(); // nobody to settle: no write
    await session.syncOverlay({ ...recording.raw, id: result.groupId, name: 'Old group', members: () => [OWN, PEER] } as never);
    expect((await loadGroup(result.groupId, OWN))?.waitingMemberPubkeys).toEqual([]);
    expect(changed).toHaveBeenCalled();
    // A plain group never touches the recreation fields.
    spy.mockClear();
    const plain = await session.create('Plain');
    await session.syncOverlay({ ...recording.raw, id: plain.id, name: 'Plain', members: () => [OWN, PEER] } as never);
    expect(spy).not.toHaveBeenCalled();
    await session.dispose(); jobs.dispose();
  });

  it('the list refresh fires only when the list shrank: a no-op sync does not notify, a stale entry alone does', async () => {
    const { session, jobs, recording, deps } = await setup({ adminPubkeys: [OWN] });
    const changed = deps.onGroupsChanged as ReturnType<typeof vi.fn>;
    const group = (members: string[]) => ({ ...recording.raw, id: 'solo', name: 'Solo', members: () => members }) as never;
    await session.syncOverlay(group([OWN, PEER]));        // writes the row (members PEER included)
    await session.syncOverlay(group([OWN, PEER]));        // identical: nothing changed
    changed.mockClear();
    await session.syncOverlay(group([OWN, PEER]));
    expect(changed).not.toHaveBeenCalled();               // a no-op sync never notifies
    // A stale waiting entry for a member who already holds a leaf (e.g. a stop between commit and settle):
    // the row itself is unchanged by the sync, so only the settled list can trigger the refresh.
    await groupStorage.updateRecreationFields('solo', OWN, () => ({ recreatedFrom: SOURCE, waitingMemberPubkeys: [PEER] }));
    await session.syncOverlay(group([OWN, PEER]));
    expect((await loadGroup('solo', OWN))?.waitingMemberPubkeys).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(1);
    await session.dispose(); jobs.dispose();
  });
});
