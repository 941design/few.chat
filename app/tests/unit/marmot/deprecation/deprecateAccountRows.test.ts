// @vitest-environment node
/**
 * S3: deprecateAccountRows (seam IncompatibleWipePlan: AC-DEP-4 contract, AC-DEP-7) and the clearing of
 * library-dependent state shared by it and the claim (AC-DEP-8), plus AC-DEP-9 (explicit wipes still delete
 * deprecated groups and their history). Real storage on fake-indexeddb; no mocks of the stores under test.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore, get, set } from 'idb-keyval';

const wipeSpy = vi.hoisted(() => ({ clearAllGroupData: vi.fn() }));
vi.mock('@/src/lib/marmot/groupSessionStores', () => wipeSpy);

import { claimLegacyGroups, deprecateAccountRows } from '@/src/lib/marmot/deprecation';
import { clearAllGroupData as realClearAllGroupData } from '@/src/lib/marmot/groupStorage';
import { loadAllGroups, loadGroup, saveGroup, markDeprecated } from '@/src/lib/marmot/groupStorage';
import { loadPendingDirectInviteMarkers, recordPendingDirectInvite } from '@/src/lib/marmot/pendingDirectInviteStorage';
import { loadPendingJoinRequests, savePendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { loadInviteLinks, saveInviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { createIdbInviteContextPort } from '@/src/lib/marmot/inviteContextIdbPort';
import { wipeApplicationGroups } from '@/src/lib/marmot/groupSessionWipeCheckpoint';
import { createParkingStore } from '@/src/lib/marmot/linkAdmission/parkingStore';
import { clearAllParked, createIdbParkingPort } from '@/src/lib/marmot/linkAdmission/parkingIdbPort';
import { createTombstoneStore } from '@/src/lib/marmot/linkAdmission/tombstoneStore';
import { clearAllTombstones, createIdbTombstonePort } from '@/src/lib/marmot/linkAdmission/tombstoneIdbPort';
import type { Group } from '@/src/types';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const C = 'cc'.repeat(32);
const metaStore = createStore('few-groups-meta', 'groups');

const row = (id: string, extra: Partial<Group> = {}): Group => ({ id, name: `Name ${id}`, createdAt: 1, memberPubkeys: [A, B], relays: ['wss://r'], ...extra });

/** Seeds one item of each AC-DEP-8 type for `groupId` (account A is the sponsor/owner). */
type HeldContexts = { records: Array<{ groupId: string }> } | Array<{ groupId: string }> | undefined;
const recordsOf = (held: unknown) => { const h = held as HeldContexts; return Array.isArray(h) ? h : h?.records ?? []; };

async function seedLibraryDependent(groupId: string) {
  await recordPendingDirectInvite(groupId, C, `ref-${groupId}`, undefined, undefined, false, { sponsorPubkey: A });
  await savePendingJoinRequest(A, { eventId: `ev-${groupId}`, groupId, nonce: `n-${groupId}`, pubkeyHex: C, receivedAt: Date.now() });
  await saveInviteLink({ nonce: `link-${groupId}`, groupId, createdAt: Date.now(), expiresAt: Date.now() + 1e6, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false });
  const port = createIdbInviteContextPort(A);
  const records = recordsOf(await port.load());
  await port.save([...records as never[], { rumorId: `ctx-${groupId}`, groupId, sender: C, name: 'Ctx', receivedAt: Date.now(), seq: 1, matched: false }]);
}
async function seedLinkAdmission(groupId: string) {
  await createTombstoneStore({ port: createIdbTombstonePort(A) }).add({ kind: 'deleted', groupId, nonce: `n-${groupId}`, expiresAt: Date.now() + 1e6 });
  await createParkingStore({ account: A, port: createIdbParkingPort(A) }).park({
    author: C, groupId, sourceId: `w-${groupId}`, message: { type: 'link-handover', groupId, links: [], stubs: [], tombstones: [] },
  });
}
async function linkAdmission(groupId: string) {
  return {
    tombstones: (await createTombstoneStore({ port: createIdbTombstonePort(A) }).listForHandover(groupId)).length,
    parked: (await createParkingStore({ account: A, port: createIdbParkingPort(A) }).listForGroup(groupId)).length,
  };
}
async function libraryDependent(groupId: string) {
  const records = recordsOf(await createIdbInviteContextPort(A).load());
  return {
    invites: (await loadPendingDirectInviteMarkers(groupId)).size,
    requests: (await loadPendingJoinRequests(A, groupId)).length,
    links: (await loadInviteLinks(groupId)).length,
    contexts: records.filter((r) => r.groupId === groupId).length,
  };
}

beforeEach(async () => {
  wipeSpy.clearAllGroupData.mockReset();
  await clearAllTombstones();
  await clearAllParked();
  for (const [db, name] of [['few-groups-meta', 'groups'], ['few-invite-contexts', 'contexts'], ['few-pending-invite-markers', 'markers'], ['few-join-requests', 'requests'], ['few-invite-links', 'links'], ['keyval-store', 'keyval'], ['few-member-profiles', 'profiles']]) {
    await clear(createStore(db, name));
  }
});

describe('deprecateAccountRows (seam IncompatibleWipePlan)', () => {
  it('AC-DEP-4 contract: deprecates only the account\'s rows, keeps fields and history, never calls clearAllGroupData', async () => {
    await saveGroup(row('g1', { accountPubkey: A, adminPubkeys: [B] }));
    await saveGroup(row('g2', { accountPubkey: A }));
    await saveGroup(row('other', { accountPubkey: B }));
    const bare = row('bare');
    await set('bare', bare, metaStore);
    await set('few:messages:g1', [{ id: 'm' }]);
    const before = await loadAllGroups();

    await expect(deprecateAccountRows(A, 'incompatible')).resolves.toBeUndefined();

    const g1 = (await loadGroup('g1', A))!;
    expect(g1).toMatchObject({ name: 'Name g1', memberPubkeys: [A, B], adminPubkeys: [B], deprecated: { reason: 'incompatible' } });
    expect((await loadGroup('g2', A))?.deprecated?.reason).toBe('incompatible');
    expect(await loadGroup('other', B)).toEqual(before.find((r) => r.id === 'other'));
    expect(await get('bare', metaStore)).toEqual(bare);
    expect(await get('few:messages:g1')).toEqual([{ id: 'm' }]);
    expect(wipeSpy.clearAllGroupData).not.toHaveBeenCalled();
  });

  it('AC-DEP-4/7: idempotent and monotonic - the first reason and at survive later runs, other reasons and later clocks', async () => {
    await saveGroup(row('g1', { accountPubkey: A }));
    await deprecateAccountRows(A, 'legacy', { now: () => 100 });
    const first = (await loadGroup('g1', A))!;
    expect(first.deprecated).toEqual({ reason: 'legacy', at: 100 });
    await deprecateAccountRows(A, 'incompatible', { now: () => 999 });
    await deprecateAccountRows(A, 'incompatible', { now: () => 1999 });
    expect(await loadGroup('g1', A)).toEqual(first);
  });

  it('AC-DEP-4/8: a run over already deprecated rows clears nothing and writes nothing', async () => {
    await saveGroup(row('g1', { accountPubkey: A }));
    await saveGroup(row('g2', { accountPubkey: A }));
    await deprecateAccountRows(A, 'incompatible', { now: () => 100 });
    const before = (await loadAllGroups()).filter((r) => r.accountPubkey === A);
    const { defaultStatePorts } = await import('@/src/lib/marmot/deprecation/clearDeprecatedState');
    const statePorts = {
      hasOtherOwner: vi.fn(defaultStatePorts.hasOtherOwner),
      clearPendingDirectInvites: vi.fn(defaultStatePorts.clearPendingDirectInvites),
      clearSponsorDirectInvites: vi.fn(defaultStatePorts.clearSponsorDirectInvites),
      clearJoinRequests: vi.fn(defaultStatePorts.clearJoinRequests),
      clearInviteLinks: vi.fn(defaultStatePorts.clearInviteLinks),
      clearInviteContexts: vi.fn(defaultStatePorts.clearInviteContexts),
      clearLinkAdmissionState: vi.fn(defaultStatePorts.clearLinkAdmissionState),
    };
    await deprecateAccountRows(A, 'incompatible', { now: () => 999, statePorts });
    for (const port of Object.values(statePorts)) expect(port).not.toHaveBeenCalled();
    expect((await loadAllGroups()).filter((r) => r.accountPubkey === A)).toEqual(before);
  });

  // Covers the deprecateAccountRows seam only: it is idempotent and touches no history. The incompatible-wipe
  // clause of AC-DEP-7 is covered by tests/unit/marmot/client/incompatibleWipe.test.ts (S8), which drives
  // client/wipe.ts through this seam.
  it('AC-DEP-7 (seam idempotence only): a deprecated row and its history survive repeated claims and repeated deprecation', async () => {
    await saveGroup(row('g1', { accountPubkey: A }));
    await set('few:messages:g1', [{ id: 'm' }]);
    await deprecateAccountRows(A, 'legacy', { now: () => 42 });
    const stored = (await loadGroup('g1', A))!;
    await claimLegacyGroups(A, { readLegacyAdmins: async () => 'unknown' });
    await deprecateAccountRows(A, 'incompatible');
    expect(await loadGroup('g1', A)).toEqual(stored);
    expect(await get('few:messages:g1')).toEqual([{ id: 'm' }]);
  });

  it('rejects an invalid account and reports a failing row after finishing the others', async () => {
    await expect(deprecateAccountRows('x', 'incompatible')).rejects.toThrow('invalid account');
    await saveGroup(row('g1', { accountPubkey: A }));
    await saveGroup(row('g2', { accountPubkey: A }));
    const statePorts = {
      hasOtherOwner: async () => false, clearPendingDirectInvites: async () => {}, clearSponsorDirectInvites: async () => {},
      clearJoinRequests: async () => {}, clearInviteLinks: async () => {},
      clearLinkAdmissionState: async () => {},
      clearInviteContexts: async (id: string) => { if (id === 'g1') throw new Error('disk'); },
    };
    await expect(deprecateAccountRows(A, 'incompatible', { statePorts })).rejects.toThrow(/could not be deprecated/);
    expect((await loadGroup('g2', A))?.deprecated).toBeDefined();
    expect((await loadGroup('g1', A))?.deprecated).toBeUndefined();
    await deprecateAccountRows(A, 'incompatible');
    expect((await loadGroup('g1', A))?.deprecated).toBeDefined();
  });
});

describe('AC-DEP-8: library-dependent state is cleared by deprecation', () => {
  it.each([
    ['deprecateAccountRows', async () => { await deprecateAccountRows(A, 'incompatible'); }],
    ['claimLegacyGroups', async () => { await claimLegacyGroups(A, { readLegacyAdmins: async () => 'unknown' }); }],
  ])('%s clears pending direct invites, join requests, invite links and held invite contexts of the group only', async (_name, run) => {
    if (_name === 'claimLegacyGroups') {
      await set('target', row('target'), metaStore);
      await set('keep', row('keep', { memberPubkeys: [B] }), metaStore); // not ours: untouched, and so is its state
    } else {
      await saveGroup(row('target', { accountPubkey: A }));
      await saveGroup(row('keep', { accountPubkey: B }));
    }
    await seedLibraryDependent('target');
    await seedLibraryDependent('keep');
    expect(await libraryDependent('target')).toEqual({ invites: 1, requests: 1, links: 1, contexts: 1 });

    await run();

    expect(await libraryDependent('target')).toEqual({ invites: 0, requests: 0, links: 0, contexts: 0 });
    expect(await libraryDependent('keep')).toEqual({ invites: 1, requests: 1, links: 1, contexts: 1 });
    expect((await loadGroup('target', A))?.deprecated).toBeDefined();
  });

  it('clears the group\'s link-admission state (tombstones, parked messages) even while another account owns the group, and only that group\'s', async () => {
    await saveGroup(row('target', { accountPubkey: A }));
    await saveGroup(row('target', { accountPubkey: B }));
    await saveGroup(row('keep', { accountPubkey: A }));
    await seedLinkAdmission('target');
    await seedLinkAdmission('keep');
    await seedLinkAdmission('unrelated'); // no group row at all: seeded BEFORE the deprecation so survival is meaningful
    expect(await linkAdmission('unrelated')).toEqual({ tombstones: 1, parked: 1 });
    await deprecateAccountRows(A, 'incompatible');
    expect(await linkAdmission('target')).toEqual({ tombstones: 0, parked: 0 });
    expect(await linkAdmission('keep')).toEqual({ tombstones: 0, parked: 0 }); // 'keep' is also an A row: deprecated too
    expect(await linkAdmission('unrelated')).toEqual({ tombstones: 1, parked: 1 }); // not a deprecated group: survives
  });

  it('keeps the other account’s requests and shared invite links when deprecating one owner', async () => {
    await saveGroup(row('shared', { accountPubkey: A }));
    await saveGroup(row('shared', { accountPubkey: B }));
    await seedLibraryDependent('shared');
    await savePendingJoinRequest(B, { eventId: 'ev-shared', groupId: 'shared', nonce: 'n-shared', pubkeyHex: C, receivedAt: Date.now() });
    await deprecateAccountRows(A, 'incompatible');
    expect(await libraryDependent('shared')).toMatchObject({ requests: 0, links: 1, contexts: 0 });
    expect(await loadPendingJoinRequests(B, 'shared')).toHaveLength(1);
    expect((await loadGroup('shared', B))?.deprecated).toBeUndefined();
  });

  it('a clear that fails keeps the group live so the next run retries it', async () => {
    await saveGroup(row('target', { accountPubkey: A }));
    const failing = {
      hasOtherOwner: async () => false, clearPendingDirectInvites: async () => { throw new Error('x'); }, clearSponsorDirectInvites: async () => {},
      clearJoinRequests: async () => {}, clearInviteLinks: async () => {}, clearInviteContexts: async () => {}, clearLinkAdmissionState: async () => {},
    };
    await expect(deprecateAccountRows(A, 'incompatible', { statePorts: failing })).rejects.toThrow();
    expect((await loadGroup('target', A))?.deprecated).toBeUndefined();
  });

  it('fails closed when ownership cannot be checked: shared stores stay, the group is not deprecated', async () => {
    await saveGroup(row('target', { accountPubkey: A }));
    const calls: string[] = [];
    const ports = {
      hasOtherOwner: async () => { throw new Error('idb'); },
      clearPendingDirectInvites: async () => { calls.push('invites'); }, clearSponsorDirectInvites: async () => { calls.push('sponsor'); },
      clearJoinRequests: async () => { calls.push('requests'); }, clearInviteLinks: async () => { calls.push('links'); },
      clearInviteContexts: async () => { calls.push('contexts'); },
      clearLinkAdmissionState: async () => { calls.push('admission'); },
    };
    await expect(deprecateAccountRows(A, 'incompatible', { statePorts: ports })).rejects.toThrow();
    expect(calls.sort()).toEqual(['admission', 'contexts', 'links', 'requests', 'sponsor']);
  });
});

describe('AC-DEP-9: explicit wipes delete deprecated groups exactly like live ones', () => {
  async function seedBoth() {
    await saveGroup(row('live', { accountPubkey: A }));
    await saveGroup(markDeprecated(row('dead', { accountPubkey: A, adminPubkeys: [B] }), 'legacy', 7));
    for (const id of ['live', 'dead']) {
      await set(`few:messages:${id}`, [{ id: 'm' }]);
      await set(`group:${id}`, [{ pubkeyHex: B }], createStore('few-member-profiles', 'profiles'));
    }
  }
  const stores = { lease: { held: true }, account: { account: A, wipe: async () => {} } } as never;

  it('wipeApplicationGroups (wipe this device) removes both rows and their history', async () => {
    const { clearAllGroupData } = await vi.importActual<typeof import('@/src/lib/marmot/groupSessionStores')>('@/src/lib/marmot/groupSessionStores');
    await seedBoth();
    await wipeApplicationGroups(stores, clearAllGroupData);
    expect(await loadAllGroups()).toEqual([]);
    for (const id of ['live', 'dead']) {
      expect(await get(`few:messages:${id}`)).toBeUndefined();
      expect(await get(`group:${id}`, createStore('few-member-profiles', 'profiles'))).toBeUndefined();
    }
  });

  it('the selective branch (another account holds an overlay) also removes the account\'s deprecated row and history', async () => {
    const { clearAllGroupData } = await vi.importActual<typeof import('@/src/lib/marmot/groupSessionStores')>('@/src/lib/marmot/groupSessionStores');
    await seedBoth();
    await saveGroup(row('theirs', { accountPubkey: B }));
    await clearAllGroupData(A);
    expect(await loadGroup('live', A)).toBeUndefined();
    expect(await loadGroup('dead', A)).toBeUndefined();
    expect(await get('few:messages:dead')).toBeUndefined();
    expect(await loadGroup('theirs', B)).toBeDefined();
  });

  it('resetAllData\'s group-metadata clear removes deprecated rows', async () => {
    await seedBoth();
    await realClearAllGroupData();
    expect(await loadAllGroups()).toEqual([]);
  });
});
