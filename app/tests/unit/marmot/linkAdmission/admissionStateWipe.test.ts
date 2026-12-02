/**
 * S9 wipe fan-out: the two account-scoped stores (`few-link-tombstones`, `few-admin-parking`) are cleared at EVERY
 * wipe site. Behavioural, over real IndexedDB: each site is driven through its production entry point.
 *  - groupSessionStores.clearAllGroupData (whole-clear branch and the multi-account per-group branch)
 *  - storage.resetAllData -> clearAccountScopedIdbData
 *  - the session's purgeLocalGroup (real `createGroupSessionMembership`) and the bare `createLocalGroupPurger` port
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarmotClient, MarmotGroup } from '@941design/marmot';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { clearAllGroupData } from '@/src/lib/marmot/groupSessionStores';
import { saveGroup } from '@/src/lib/marmot/groupStorage';
import { createLocalGroupPurger, PurgeError, type PurgeLocalGroupDeps } from '@/src/lib/marmot/membership';
import { resetAllData } from '@/src/lib/storage';
import type { AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearAllLinkAdmissionState, clearLinkAdmissionStateForAccount, clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { clearAllParked, createIdbParkingPort } from '@/src/lib/marmot/linkAdmission/parkingIdbPort';
import { createParkingStore } from '@/src/lib/marmot/linkAdmission/parkingStore';
import { clearAllTombstones, createIdbTombstonePort } from '@/src/lib/marmot/linkAdmission/tombstoneIdbPort';
import { clearAllLinkKeySeen, createLinkKeySeenStore } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { createTombstoneStore } from '@/src/lib/marmot/linkAdmission/tombstoneStore';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const PEER = 'c1'.repeat(32);
const REQUESTER = '11'.repeat(32);
const G1 = 'group-1';
const G2 = 'group-2';
const FAR = Date.now() + 10 * 86_400_000;

const tombstones = (account: string) => createTombstoneStore({ port: createIdbTombstonePort(account) });
const parking = (account: string) => createParkingStore({ account, port: createIdbParkingPort(account) });
const seenStore = (account: string) => createLinkKeySeenStore(account);
const handover = (groupId: string): AdminMessage => ({ type: 'link-handover', groupId, links: [], stubs: [], tombstones: [] });

/** One tombstone (deletion + denial) and one parked message in each of two groups, for one account. */
async function seed(account: string): Promise<void> {
  for (const group of [G1, G2]) {
    await tombstones(account).add({ kind: 'deleted', groupId: group, nonce: 'n1', expiresAt: FAR });
    await tombstones(account).add({ kind: 'denied', groupId: group, nonce: 'n2', requester: REQUESTER, expiresAt: FAR });
    await parking(account).park({ author: PEER, groupId: group, message: handover(group), sourceId: `w-${group}` });
    await seenStore(account).add(group, 'n1', FAR, `wrap-${group}`);
  }
}

/** [tombstones in G1, tombstones in G2, parked in G1, parked in G2, link-key seen in G1, in G2] for one account. */
async function counts(account: string): Promise<number[]> {
  return [
    (await tombstones(account).listForHandover(G1)).length,
    (await tombstones(account).listForHandover(G2)).length,
    (await parking(account).listForGroup(G1)).length,
    (await parking(account).listForGroup(G2)).length,
    (await seenStore(account).load(G1, 'n1')).length,
    (await seenStore(account).load(G2, 'n1')).length,
  ];
}

beforeEach(async () => {
  await clearAllTombstones();
  await clearAllParked();
  await clearAllLinkKeySeen();
});
afterEach(() => vi.unstubAllGlobals());

describe('the wipe helpers', () => {
  it('per group: only that group of that account (tombstones, parked messages and link-key seen sets)', async () => {
    await seed(A);
    await seed(B);
    await clearLinkAdmissionStateForGroup(A, G1);
    expect(await counts(A)).toEqual([0, 2, 0, 1, 0, 1]);
    expect(await counts(B)).toEqual([2, 2, 1, 1, 1, 1]);
  });

  it('per account: every group of that account across tombstones, parking and the link-key seen store, nothing of another account', async () => {
    await seed(A);
    await seed(B);
    await clearLinkAdmissionStateForAccount(A);
    expect(await counts(A)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await counts(B)).toEqual([2, 2, 1, 1, 1, 1]);
  });

  it('everything: tombstones, parked messages and the link-key seen store of every account', async () => {
    await seed(A);
    await seed(B);
    await clearAllLinkAdmissionState();
    expect(await counts(A)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await counts(B)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe('groupSessionStores.clearAllGroupData', () => {
  it('whole-clear branch (no other local account): tombstones, parking and the link-key seen store are emptied', async () => {
    await seed(A);
    await clearAllGroupData(A);
    expect(await counts(A)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it('per-group branch (another account holds an overlay): this account\'s rows go, the other account\'s stay', async () => {
    const row = (id: string, accountPubkey: string) => ({ id, name: id, createdAt: 1, memberPubkeys: [], relays: [], accountPubkey });
    await saveGroup(row(G1, A));
    await saveGroup(row(G2, B));
    await seed(A);
    await seed(B);
    await clearAllGroupData(A);
    expect(await counts(A)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await counts(B)).toEqual([2, 2, 1, 1, 1, 1]);
  });
});

describe('storage.resetAllData (clearAccountScopedIdbData)', () => {
  it('clears tombstones, parking and the link-key seen store of every account', async () => {
    const mem: Record<string, string> = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => mem[k] ?? null,
      setItem: (k: string, v: string) => { mem[k] = v; },
      removeItem: (k: string) => { delete mem[k]; },
      key: (i: number) => Object.keys(mem)[i] ?? null,
      get length() { return Object.keys(mem).length; },
    });
    vi.stubGlobal('window', globalThis);
    await seed(A);
    await seed(B);
    await resetAllData();
    expect(await counts(A)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await counts(B)).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe('purgeLocalGroup', () => {
  function session(own: string) {
    const jobs = createJobQueue();
    const group = {
      id: G1, name: 'First', members: () => [own], activeAdmins: () => [own], relays: ['wss://relay.example'], synced: async () => {},
      abandon: vi.fn(async () => {}), leave: vi.fn(async () => {}), leaves: () => [], send: vi.fn().mockResolvedValue(undefined),
      pendingIntents: vi.fn().mockResolvedValue([]), publicationOutcomes: vi.fn().mockResolvedValue([]),
      acknowledgePublicationOutcomes: vi.fn().mockResolvedValue(undefined), ownMessageStatus: vi.fn(),
    };
    const sender = createGroupRumorSender({ ownPubkey: own, tracker: createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } }), guardApplicationPublications: true });
    const invitations = {
      pending: vi.fn(async () => []), accept: async () => group, decline: async () => {},
      outcome: vi.fn<MarmotClient['invitations']['outcome']>().mockResolvedValue({ status: 'unknown' }),
      declineCandidates: vi.fn<MarmotClient['invitations']['declineCandidates']>().mockResolvedValue({ candidates: [], complete: true }),
      deliveries: vi.fn<MarmotClient['invitations']['deliveries']>().mockResolvedValue({ deliveries: [], complete: true }),
      currentIssuance: vi.fn(), cleanupDisposition: vi.fn(),
    };
    const deps = {
      handle: { pubkey: own, leaseHeld: () => true, enqueue: jobs.enqueue, client: { groups: { get: vi.fn().mockResolvedValue(undefined), create: async () => group }, invitations, extensions: { sendInboxRumor: async () => ({ status: 'delivered' }) } } },
      transport: { requestWithDeadline: vi.fn() }, defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) }, sender: { ...sender, forgetGroup: vi.fn(sender.forgetGroup) },
      attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
    } as unknown as GroupSessionMembershipDeps;
    return { session: createGroupSessionMembership(deps), group: group as unknown as MarmotGroup };
  }

  it('the real session purge drops this account\'s tombstones and parked messages of the group, and only those', async () => {
    const { session: s } = session(A);
    await saveGroup({ id: G1, name: 'First', createdAt: 1, memberPubkeys: [], relays: [], accountPubkey: A });
    await seed(A);
    await seed(B);
    await s.purger.purgeLocalGroup(G1);
    expect(await counts(A)).toEqual([0, 2, 0, 1, 0, 1]);
    expect(await counts(B)).toEqual([2, 2, 1, 1, 1, 1]);
  });

  it('...even when another local account still owns an overlay for the group (the stores are account-scoped)', async () => {
    const { session: s } = session(A);
    await saveGroup({ id: G1, name: 'First', createdAt: 1, memberPubkeys: [], relays: [], accountPubkey: A });
    await saveGroup({ id: G1, name: 'First', createdAt: 1, memberPubkeys: [], relays: [], accountPubkey: B });
    await seed(A);
    await seed(B);
    await s.purger.purgeLocalGroup(G1);
    expect(await counts(A)).toEqual([0, 2, 0, 1, 0, 1]);
    expect(await counts(B)).toEqual([2, 2, 1, 1, 1, 1]);
  });

  describe('the createLocalGroupPurger port', () => {
    const noop = async () => undefined;
    const deps = (extra: Partial<PurgeLocalGroupDeps> = {}): PurgeLocalGroupDeps => ({
      ownPubkey: A, getGroup: async () => undefined, history: { purge: noop }, tracker: { forgetGroup: () => undefined },
      clearMessages: noop, clearMessageEdits: noop, clearReactions: noop, purgeHeldReactions: noop, clearPollData: noop, clearGroupMedia: noop,
      clearMemberProfiles: noop, clearProfileRequestMemos: noop, clearUnread: () => undefined, clearPendingJoinRequests: noop, clearInviteLinks: noop,
      clearInviteExpiries: () => undefined, clearPendingDirectInvites: noop, clearInviteContexts: noop, removeOverlay: noop, onPurged: () => undefined,
      onError: () => undefined, ...extra,
    });

    it('is called once with the group id, before the overlay row (the retry key) is removed', async () => {
      const trace: string[] = [];
      const purger = createLocalGroupPurger(deps({
        clearLinkAdmissionState: async (id) => void trace.push(`admission:${id}`),
        removeOverlay: async () => void trace.push('overlay'),
      }));
      await purger.purgeLocalGroup(G1);
      expect(trace).toEqual([`admission:${G1}`, 'overlay']);
    });

    it('still runs when another account owns the group (group-keyed stores are skipped, this one is account-scoped)', async () => {
      const clearLinkAdmissionState = vi.fn(async () => undefined);
      const clearMessages = vi.fn(async () => undefined);
      await createLocalGroupPurger(deps({ hasOtherOwner: async () => true, clearLinkAdmissionState, clearMessages })).purgeLocalGroup(G1);
      expect(clearLinkAdmissionState).toHaveBeenCalledWith(G1);
      expect(clearMessages).not.toHaveBeenCalled();
    });

    it('a failure is reported as step link-admission-state, the other steps still run and the overlay row is KEPT for retry', async () => {
      const removeOverlay = vi.fn(async () => undefined);
      const clearInviteContexts = vi.fn(async () => undefined);
      const purger = createLocalGroupPurger(deps({ clearLinkAdmissionState: async () => { throw new Error('idb down'); }, removeOverlay, clearInviteContexts }));
      const error = await purger.purgeLocalGroup(G1).catch((e) => e);
      expect(error).toBeInstanceOf(PurgeError);
      expect((error as PurgeError).failures.map((f) => f.step)).toEqual(['link-admission-state']);
      expect(clearInviteContexts).toHaveBeenCalled();
      expect(removeOverlay).not.toHaveBeenCalled();
    });

    it('the port is optional: a purger built without it behaves as before', async () => {
      await expect(createLocalGroupPurger(deps()).purgeLocalGroup(G1)).resolves.toBeUndefined();
    });
  });
});
