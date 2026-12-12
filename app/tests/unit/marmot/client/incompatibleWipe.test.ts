// @vitest-environment node
/**
 * S8: the crash-safe incompatible wipe that deprecates (AC-DEP-4, 5, 6, 10; AC-DEP-7 incompatible-wipe clause;
 * AC-DEP-9 unchanged; guard position of AC-VER-2).
 *
 * Behaviour over real collaborators: the real StoreWipeGuard, the real idb wipe checkpoint, the real overlay,
 * the real `deprecateAccountRows` and legacy claim, the real library memory store (a durable library marker
 * across "page loads"), and the real `startAccountLifecycle`. Only the client bootstrap is a stub (it raises
 * `storeIncompatible`), and a recording build guard stands in for S6's real one.
 */
import { proceedBuildGuard } from '../../helpers/proceedBuildGuard';
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { set, get } from 'idb-keyval';
import { createMemoryPersistence, createMemoryStorage } from '@941design/marmot/storage/memory';
import type { WritableStores } from '@941design/marmot/storage';
import {
  createStoreWipeGuard,
  startAccountLifecycle,
  type AccountClient,
  type AccountLifecycleOptions,
  type BootstrapInput,
  type BuildGuard,
  type IncompatibleWipePlan,
  type LeaseState,
} from '@/src/lib/marmot/client';
import { createTeardown } from '@/src/lib/marmot/client/lifecycle';
import { resumeWipeCleanup } from '@/src/lib/marmot/client/wipe';
import type { WipeCheckpoint } from '@/src/lib/marmot/client/wipe';
import { claimLegacyGroups, createIncompatibleWipePlan, deprecateAccountRows } from '@/src/lib/marmot/deprecation';
import { clearAllGroupData } from '@/src/lib/marmot/groupSessionStores';
import { groupSessionWipeCheckpoint, resumeDeviceWipeGroups, wipeApplicationGroups } from '@/src/lib/marmot/groupSessionWipeCheckpoint';
import { loadAllGroups, loadGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { createAccountHistoryStore } from '@/src/lib/marmot/history';
import { loadPendingJoinRequests, savePendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { STORAGE_KEYS, type Group } from '@/src/types';
import * as accountStorage from '@/src/lib/marmot/client/storage';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { createRecordingGroup } from '../../helpers/recordingGroup';
import { disposeSessionParts } from '@/src/lib/marmot/sessionDispose';

const hex = (n: number) => n.toString(16).padStart(64, '0');
let counter = 1;
/** Fresh accounts and ids per test: the idb databases are shared, so isolation is by key. */
function world() {
  const n = counter++;
  return { n, A: hex(n * 2), B: hex(n * 2 + 1), C: hex(0xc0000 + n), tag: `w${n}` };
}
type World = ReturnType<typeof world>;

const NAME = (id: string) => `Name ${id}`;
const row = (w: World, id: string, accountPubkey: string | undefined, extra: Partial<Group> = {}): Group => ({
  id, name: NAME(id), createdAt: 1, memberPubkeys: [w.A, w.B], relays: ['wss://r'], ...(accountPubkey ? { accountPubkey } : {}), ...extra,
});

/** A's live rows, a shared group (A and B), B's own group, an unclaimed legacy row naming A and one naming only B. */
async function seed(w: World) {
  const ids = { g1: `${w.tag}-g1`, g2: `${w.tag}-g2`, shared: `${w.tag}-shared`, gb: `${w.tag}-gb`, bareA: `${w.tag}-bare-a`, bareB: `${w.tag}-bare-b` };
  await saveGroup(row(w, ids.g1, w.A, { adminPubkeys: [w.A] }));
  await saveGroup(row(w, ids.g2, w.A));
  await saveGroup(row(w, ids.shared, w.A));
  await saveGroup(row(w, ids.shared, w.B));
  await saveGroup(row(w, ids.gb, w.B, { memberPubkeys: [w.B, w.C] }));
  await saveGroup(row(w, ids.bareA, undefined, { memberPubkeys: [w.A, w.C] }));
  await saveGroup(row(w, ids.bareB, undefined, { memberPubkeys: [w.B, w.C] }));
  // History of A's groups and of B's: a stand-in for chat rows (`nextSeq` is monotonic, a clear resets it to 1).
  for (const id of [ids.g1, ids.g2, ids.shared]) {
    await createAccountHistoryStore(w.A).nextSeq(id);
    await createAccountHistoryStore(w.A).nextSeq(id);
    await set(`few:messages:${id}`, [{ id: 'm' }]);
  }
  for (const id of [ids.gb, ids.shared]) {
    await createAccountHistoryStore(w.B).nextSeq(id);
    await createAccountHistoryStore(w.B).nextSeq(id);
    await set(`few:messages:${id}`, [{ id: 'm' }]);
  }
  // Library-dependent state: A-only group g1 (cleared by deprecation) and the group shared with B (kept: B still owns it).
  await savePendingJoinRequest(w.A, { eventId: `${w.tag}-ev-g1`, groupId: ids.g1, nonce: `${w.tag}-n1`, pubkeyHex: w.C, receivedAt: Date.now() });
  await savePendingJoinRequest(w.B, { eventId: `${w.tag}-ev-sh`, groupId: ids.shared, nonce: `${w.tag}-n2`, pubkeyHex: w.C, receivedAt: Date.now() });
  return ids;
}

const rowsOf = async (account: string) => (await loadAllGroups()).filter((r) => r.accountPubkey === account);
const byId = async (account: string) => new Map((await rowsOf(account)).map((r) => [r.id, r]));

/** The composition's plan (MarmotContext): claim the account's legacy rows, then deprecate its own rows. */
function realPlan(deps: Parameters<typeof deprecateAccountRows>[2] = {}): IncompatibleWipePlan {
  return createIncompatibleWipePlan({
    claim: (account) => claimLegacyGroups(account, { readLegacyAdmins: async () => 'unknown' }),
    deprecate: (account) => deprecateAccountRows(account, 'incompatible', deps),
  });
}

/** The same stores with `account.wipe` replaced by `wrap(realWipe)`; every other member delegates to the real store. */
function withWipe(stores: WritableStores, wrap: (real: WritableStores['account']['wipe']) => WritableStores['account']['wipe']): WritableStores {
  const real = stores.account.wipe.bind(stores.account);
  const account = new Proxy(stores.account, {
    get(target, prop) {
      if (prop === 'wipe') return wrap(real);
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return Object.create(stores, { account: { value: account } }) as WritableStores;
}

const memoryStores = async (persistence: ReturnType<typeof createMemoryPersistence>, account: string) =>
  createMemoryStorage({ persistence }).openForWrite(account);

describe('AC-DEP-4: the ordered plan over real collaborators', () => {
  it('guard -> checkpoint -> deprecation -> library wipe -> checkpoint clear, rows deprecated before the library wipe', async () => {
    const w = world();
    const ids = await seed(w);
    const persistence = createMemoryPersistence();
    const stores = await memoryStores(persistence, w.A);
    const trace: string[] = [];
    const rowsAtWipe: Group[][] = [];
    const checkpoint: WipeCheckpoint = {
      read: (pk) => groupSessionWipeCheckpoint.read(pk),
      async write(pk, marker) { trace.push('checkpoint.write'); await groupSessionWipeCheckpoint.write(pk, marker); },
      async clear(pk) { trace.push('checkpoint.clear'); await groupSessionWipeCheckpoint.clear(pk); },
    };
    const buildGuard: BuildGuard = { check: async () => { trace.push('guard'); return 'proceed'; } };
    const plan: IncompatibleWipePlan = {
      async deprecateAccount(account) { trace.push('deprecate'); await realPlan().deprecateAccount(account); },
    };
    const spied = withWipe(stores, (realWipe) => async (options) => {
      trace.push('library.wipe');
      rowsAtWipe.push(await rowsOf(w.A));
      return realWipe(options);
    });

    await expect(createStoreWipeGuard({ buildGuard }).wipe(spied, plan, checkpoint)).resolves.toBe('wiped');

    // Deprecation (and its tail rerun) is bracketed by the guard/checkpoint before and the clear after; the library wipe is between.
    expect(trace).toEqual(['guard', 'checkpoint.write', 'deprecate', 'library.wipe', 'deprecate', 'checkpoint.clear']);
    // Every A row (own rows plus the claimed legacy row) was already deprecated when the library store was wiped.
    expect(rowsAtWipe).toHaveLength(1);
    expect(rowsAtWipe[0]!.map((r) => r.id).sort()).toEqual([ids.bareA, ids.g1, ids.g2, ids.shared].sort());
    for (const r of rowsAtWipe[0]!) expect(r.deprecated, r.id).toBeDefined();
    expect((await stores.account.wipeMarker())?.reason).toBe('incompatible');
    expect(await groupSessionWipeCheckpoint.read(w.A)).toBeUndefined();

    const a = await byId(w.A);
    expect(a.get(ids.g1)).toMatchObject({ name: NAME(ids.g1), memberPubkeys: [w.A, w.B], adminPubkeys: [w.A], deprecated: { reason: 'incompatible' } });
    expect(a.get(ids.g2)?.deprecated?.reason).toBe('incompatible');
    expect(a.get(ids.shared)?.deprecated?.reason).toBe('incompatible');
    // The unclaimed legacy row naming A is claimed through the existing claim path, not dropped.
    expect(a.get(ids.bareA)).toMatchObject({ accountPubkey: w.A, deprecated: { reason: 'legacy' } });
    // History is intact: nothing cleared wholesale (a clear would reset `nextSeq` to 1 and drop the messages).
    for (const id of [ids.g1, ids.g2, ids.shared]) {
      expect(await createAccountHistoryStore(w.A).nextSeq(id)).toBe(3);
      expect(await get(`few:messages:${id}`)).toEqual([{ id: 'm' }]);
    }
    // AC-DEP-8: library-dependent state of the A-only group is gone; the group still owned by B keeps its shared state.
    expect(await loadPendingJoinRequests(w.A, ids.g1)).toEqual([]);
    expect(await loadPendingJoinRequests(w.B, ids.shared)).toHaveLength(1);
    await stores.close();
  });

  it('a failing deprecation rejects BEFORE the library store is wiped and leaves the intent for the next startup (fail-safe for data)', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const failure = new Error('overlay unavailable');
    await expect(createStoreWipeGuard({ buildGuard: proceedBuildGuard })
      .wipe(stores, { deprecateAccount: async () => { throw failure; } }, groupSessionWipeCheckpoint)).rejects.toBe(failure);
    expect(await stores.account.wipeMarker()).toBeFalsy();
    expect(await groupSessionWipeCheckpoint.read(w.A)).toEqual({ previousMarker: null });
    await stores.close();
  });
  it('the real plan does not swallow a deprecate failure: the wipe rejects, the library is not wiped and the intent is kept', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const failure = new Error('deprecate unavailable');
    let libraryWipes = 0;
    const counted = withWipe(stores, (realWipe) => async (options) => { libraryWipes++; return realWipe(options); });
    const plan = createIncompatibleWipePlan({
      claim: async () => undefined,
      deprecate: async () => { throw failure; },
    });
    await expect(createStoreWipeGuard({ buildGuard: proceedBuildGuard }).wipe(counted, plan, groupSessionWipeCheckpoint))
      .rejects.toBe(failure);
    expect(libraryWipes).toBe(0);
    expect(await stores.account.wipeMarker()).toBeFalsy();
    expect(await groupSessionWipeCheckpoint.read(w.A)).toEqual({ previousMarker: null });
    await stores.close();
  });
});

describe('AC-VER-2 guard position: the build guard is consulted before any state change', () => {
  it('a refusing guard (any reason) wipes nothing, writes no checkpoint and does not use up the page attempt', async () => {
    const w = world();
    const ids = await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const verdicts: Array<'stale-build' | 'unverifiable' | 'proceed'> = ['stale-build', 'unverifiable', 'proceed'];
    const checks = vi.fn(async () => verdicts.shift()!);
    const checkpointWrite = vi.spyOn(groupSessionWipeCheckpoint, 'write');
    try {
      const deprecate = vi.fn(async (account: string) => realPlan().deprecateAccount(account));
      const guard = createStoreWipeGuard({ buildGuard: { check: checks } });
      const before = await rowsOf(w.A);

      // The refusal reason is carried out so the lifecycle can report stale-build vs unverifiable (AC-VER-4).
      expect(await guard.wipe(stores, { deprecateAccount: deprecate }, groupSessionWipeCheckpoint)).toBe('stale-build');
      expect(await guard.wipe(stores, { deprecateAccount: deprecate }, groupSessionWipeCheckpoint)).toBe('unverifiable');
      expect(checks).toHaveBeenCalledTimes(2);
      expect(checkpointWrite).not.toHaveBeenCalled();
      expect(deprecate).not.toHaveBeenCalled();
      expect(await groupSessionWipeCheckpoint.read(w.A)).toBeUndefined();
      expect(await stores.account.wipeMarker()).toBeFalsy();
      expect(await rowsOf(w.A)).toEqual(before);

      // The same guard instance (same page load) can still wipe once the build check passes: a refusal consumed no attempt.
      expect(await guard.wipe(stores, { deprecateAccount: deprecate }, groupSessionWipeCheckpoint)).toBe('wiped');
      expect((await loadGroup(ids.g1, w.A))?.deprecated?.reason).toBe('incompatible');
      // ...and only once.
      expect(await guard.wipe(stores, { deprecateAccount: deprecate }, groupSessionWipeCheckpoint)).toBe('unsupported');
    } finally {
      checkpointWrite.mockRestore();
    }
    await stores.close();
  });

  it('a throwing guard propagates and changes nothing', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const failure = new Error('fetch exploded');
    const checks = vi.fn<() => Promise<'proceed'>>().mockRejectedValueOnce(failure).mockResolvedValue('proceed');
    const guard = createStoreWipeGuard({ buildGuard: { check: checks } });
    await expect(guard.wipe(stores, realPlan(), groupSessionWipeCheckpoint)).rejects.toBe(failure);
    expect(await groupSessionWipeCheckpoint.read(w.A)).toBeUndefined();
    expect(await stores.account.wipeMarker()).toBeFalsy();
    expect((await rowsOf(w.A)).every((r) => !r.deprecated)).toBe(true);
    // The throw consumed no attempt: the same guard can still wipe once.
    expect(await guard.wipe(stores, realPlan(), groupSessionWipeCheckpoint)).toBe('wiped');
    await stores.close();
  });

  it('a caller that is no longer live after the build verdict touches nothing and consumes no attempt', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const deprecate = vi.fn(async () => {});
    const checkpointWrite = vi.spyOn(groupSessionWipeCheckpoint, 'write');
    try {
      const guard = createStoreWipeGuard({ buildGuard: proceedBuildGuard });
      expect(await guard.wipe(stores, { deprecateAccount: deprecate }, groupSessionWipeCheckpoint, () => false)).toBe('unsupported');
      expect(checkpointWrite).not.toHaveBeenCalled();
      expect(deprecate).not.toHaveBeenCalled();
      expect(await stores.account.wipeMarker()).toBeFalsy();
      expect(await guard.wipe(stores, realPlan(), groupSessionWipeCheckpoint, () => true)).toBe('wiped');
    } finally {
      checkpointWrite.mockRestore();
    }
    await stores.close();
  });
});

describe('ordering against the live session (ledger obligation)', () => {
  it('the wipe plan runs inside the client teardown only after the session (history sink) and client are disposed', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const trace: string[] = [];
    const guard = createStoreWipeGuard({ buildGuard: proceedBuildGuard });
    const plan: IncompatibleWipePlan = { async deprecateAccount(account) { trace.push('deprecate'); await realPlan().deprecateAccount(account); } };
    const teardown = createTeardown({
      queue: { dispose: () => { trace.push('queue.dispose'); } } as never,
      unsubscribers: [],
      history: { dispose: async () => { trace.push('session.dispose'); } },
      client: { dispose: () => { trace.push('client.dispose'); } },
      beforeStoresClose: async () => { await guard.wipe(stores, plan, groupSessionWipeCheckpoint); },
      stores: { close: async () => { trace.push('stores.close'); await stores.close(); } },
      closePool: () => {},
    });
    await teardown();
    expect(trace.indexOf('session.dispose')).toBeGreaterThanOrEqual(0);
    expect(trace.indexOf('deprecate')).toBeGreaterThan(trace.indexOf('session.dispose'));
    expect(trace.indexOf('deprecate')).toBeGreaterThan(trace.indexOf('client.dispose'));
    expect(trace.at(-1)).toBe('stores.close');
  });
});

describe('the claim is best-effort: a failing legacy claim never blocks the wipe', () => {
  const failingClaim = (calls: string[] = []) => createIncompatibleWipePlan({
    claim: async (account) => { calls.push(account); throw new AggregateError([new Error('bare row failed')], 'claim failed'); },
    deprecate: (account) => deprecateAccountRows(account, 'incompatible'),
    warn: () => {},
  });

  it('a claim rejecting inside the plan: own rows deprecated, library wiped exactly once, the bare row survives unclaimed', async () => {
    const w = world();
    const ids = await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    let libraryWipes = 0;
    const counted = withWipe(stores, (realWipe) => async (options) => { libraryWipes++; return realWipe(options); });
    const claims: string[] = [];

    await expect(createStoreWipeGuard({ buildGuard: proceedBuildGuard }).wipe(counted, failingClaim(claims), groupSessionWipeCheckpoint)).resolves.toBe('wiped');

    expect(claims.length).toBeGreaterThanOrEqual(1);
    expect(libraryWipes).toBe(1);
    const a = await byId(w.A);
    for (const id of [ids.g1, ids.g2, ids.shared]) expect(a.get(id)?.deprecated?.reason, id).toBe('incompatible');
    expect(a.has(ids.bareA)).toBe(false);
    expect((await loadAllGroups()).find((r) => r.id === ids.bareA && !r.accountPubkey)).toBeDefined();
    expect(await groupSessionWipeCheckpoint.read(w.A)).toBeUndefined();
    await stores.close();
  });

  it('the resume path completes (and clears the intent) when the claim keeps failing after the library wipe', async () => {
    const w = world();
    const ids = await seed(w);
    const persistence = createMemoryPersistence();
    const stores = await memoryStores(persistence, w.A);
    const failure = new Error('app storage failed');
    let calls = 0;
    const plan: IncompatibleWipePlan = { deprecateAccount: async (account) => { if (++calls === 2) throw failure; await failingClaim().deprecateAccount(account); } };
    await expect(createStoreWipeGuard({ buildGuard: proceedBuildGuard }).wipe(stores, plan, groupSessionWipeCheckpoint)).rejects.toBe(failure);
    expect(await groupSessionWipeCheckpoint.read(w.A)).toBeDefined();
    await stores.close();

    const reopened = await memoryStores(persistence, w.A);
    await expect(resumeWipeCleanup(reopened, groupSessionWipeCheckpoint, failingClaim())).resolves.toBeUndefined();
    expect(await groupSessionWipeCheckpoint.read(w.A)).toBeUndefined();
    expect((await loadGroup(ids.g1, w.A))?.deprecated?.reason).toBe('incompatible');
    await reopened.close();
  });
});

describe('a failed session dispose cannot revive deprecated rows', () => {
  /** A real membership session over the account `account`, whose library lists the group `groupId`. */
  function liveSession(account: string, groupId: string, name: string) {
    const jobs = createJobQueue();
    const recording = createRecordingGroup(groupId, account);
    const group = Object.assign(recording.raw, { name, members: () => [account], activeAdmins: () => [account], relays: ['wss://r'] });
    const deps = {
      handle: {
        pubkey: account, leaseHeld: () => true, enqueue: jobs.enqueue,
        client: { groups: { get: async () => group, create: async () => group }, extensions: recording.inbox, invitations: {
          pending: async () => [], accept: async () => group, decline: async () => {}, outcome: async () => ({ status: 'unknown' }),
          declineCandidates: async () => ({ candidates: [], complete: true }), deliveries: async () => ({ deliveries: [], complete: true }),
          currentIssuance: vi.fn(), cleanupDisposition: vi.fn(),
        } },
      },
      transport: recording.transport, defaultRelays: ['wss://r'], history: { purge: async () => {} },
      sender: { sendGroupRumor: vi.fn(), forgetGroup: vi.fn() },
      attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(),
      onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
    } as unknown as GroupSessionMembershipDeps;
    return { session: createGroupSessionMembership(deps), group };
  }

  async function wipeUnderSession(w: World, sessionHistoryDispose: (session: ReturnType<typeof liveSession>['session']) => Promise<void>) {
    const ids = await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const { session, group } = liveSession(w.A, ids.g1, 'Late rename');
    const guard = createStoreWipeGuard({ buildGuard: proceedBuildGuard });
    const teardown = createTeardown({
      queue: { dispose: () => {} } as never,
      unsubscribers: [],
      history: { dispose: () => sessionHistoryDispose(session) },
      client: { dispose: () => {} },
      beforeStoresClose: async () => { await guard.wipe(stores, realPlan(), groupSessionWipeCheckpoint); },
      stores: { close: async () => { await stores.close(); } },
      closePool: () => {},
    });
    return { ids, session, group, teardown };
  }

  it('a rejecting expiry drain still disposes the membership, and its late live sync is refused', async () => {
    const w = world();
    const drainFailure = new Error('expiry drain failed');
    const { ids, session, group, teardown } = await wipeUnderSession(w, (s) =>
      disposeSessionParts(async () => { throw drainFailure; }, [() => s.dispose()]));
    await expect(teardown()).rejects.toBe(drainFailure);
    expect((await loadGroup(ids.g1, w.A))?.deprecated?.reason).toBe('incompatible');

    // The session syncs late, listing the group the wipe deprecated.
    await expect(session.syncOverlay(group as never)).rejects.toMatchObject({ code: 'disposed' });
    const g1 = await loadGroup(ids.g1, w.A);
    expect(g1?.deprecated?.reason).toBe('incompatible');
    expect(g1?.name).not.toBe('Late rename');
  });

  it('a rejecting earlier part (profile dispose) does not stop the membership dispose, and the late sync is refused', async () => {
    const w = world();
    const partFailure = new Error('profile dispose failed');
    const { ids, session, group, teardown } = await wipeUnderSession(w, (s) =>
      disposeSessionParts(async () => {}, [async () => { throw partFailure; }, () => s.dispose()]));
    await expect(teardown()).rejects.toBe(partFailure);
    await expect(session.syncOverlay(group as never)).rejects.toMatchObject({ code: 'disposed' });
    expect((await loadGroup(ids.g1, w.A))?.deprecated?.reason).toBe('incompatible');
  });

  it('control: a session that is never disposed does revive the row on a live sync (disposal is the guard)', async () => {
    const w = world();
    const { ids, session, group, teardown } = await wipeUnderSession(w, async () => { throw new Error('dispose failed'); });
    await expect(teardown()).rejects.toThrow('dispose failed');
    expect((await loadGroup(ids.g1, w.A))?.deprecated?.reason).toBe('incompatible');
    await session.syncOverlay(group as never);
    expect((await loadGroup(ids.g1, w.A))?.deprecated).toBeUndefined();
    await session.dispose();
  });
});

describe('disposeSessionParts', () => {
  it('attempts every part after a rejecting drain or part, then reports the first failure', async () => {
    const order: string[] = [];
    const first = new Error('drain');
    await expect(disposeSessionParts(async () => { order.push('drain'); throw first; }, [
      async () => { order.push('a'); throw new Error('a'); },
      () => { order.push('b'); },
    ])).rejects.toBe(first);
    expect(order).toEqual(['drain', 'a', 'b']);
  });
  it('resolves when nothing fails', async () => {
    await expect(disposeSessionParts(async () => {}, [() => {}])).resolves.toBeUndefined();
  });
});

describe('AC-VER-2 guard ordering: the guard is not consulted once the attempt is spent, and its verdict is re-validated', () => {
  it('after a completed wipe a second wipe() neither consults the build guard nor changes anything', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    const check = vi.fn(async () => 'proceed' as const);
    const guard = createStoreWipeGuard({ buildGuard: { check } });
    expect(await guard.wipe(stores, realPlan(), groupSessionWipeCheckpoint)).toBe('wiped');
    expect(check).toHaveBeenCalledTimes(1);
    expect(await guard.wipe(stores, realPlan(), groupSessionWipeCheckpoint)).toBe('unsupported');
    expect(check).toHaveBeenCalledTimes(1);
    await stores.close();
  });

  it('a guard that resolves after the lease was lost does not proceed: no checkpoint, no deprecation, no library wipe', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    let held = true;
    let libraryWipes = 0;
    const lease = new Proxy(stores.lease, { get: (target, prop) => (prop === 'held' ? held : Reflect.get(target, prop)) });
    const counted = withWipe(Object.create(stores, { lease: { value: lease } }) as WritableStores, (realWipe) => async (options) => { libraryWipes++; return realWipe(options); });
    const deprecate = vi.fn(async () => {});
    const checkpointWrite = vi.spyOn(groupSessionWipeCheckpoint, 'write');
    try {
      const buildGuard: BuildGuard = { check: async () => { held = false; return 'proceed'; } };
      expect(await createStoreWipeGuard({ buildGuard }).wipe(counted, { deprecateAccount: deprecate }, groupSessionWipeCheckpoint)).toBe('unsupported');
      expect(checkpointWrite).not.toHaveBeenCalled();
    } finally {
      checkpointWrite.mockRestore();
    }
    expect(deprecate).not.toHaveBeenCalled();
    expect(libraryWipes).toBe(0);
    expect(await groupSessionWipeCheckpoint.read(w.A)).toBeUndefined();
    await stores.close();
  });

  it('two overlapping wipes behind a slow guard wipe once: the loser re-checks the attempt flag after the guard resolves', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    let libraryWipes = 0;
    const counted = withWipe(stores, (realWipe) => async (options) => { libraryWipes++; return realWipe(options); });
    const release: Array<() => void> = [];
    const buildGuard: BuildGuard = { check: () => new Promise((resolve) => { release.push(() => resolve('proceed')); }) };
    const guard = createStoreWipeGuard({ buildGuard });
    const first = guard.wipe(counted, realPlan(), groupSessionWipeCheckpoint);
    const second = guard.wipe(counted, realPlan(), groupSessionWipeCheckpoint);
    await vi.waitFor(() => expect(release).toHaveLength(2));
    release[0]!();
    await expect(first).resolves.toBe('wiped');
    release[1]!();
    await expect(second).resolves.toBe('unsupported');
    expect(libraryWipes).toBe(1);
    await stores.close();
  });
});

describe('lease loss during the plan', () => {
  it('a lease that is no longer held after deprecateAccount means no library wipe, and the intent is kept', async () => {
    const w = world();
    await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    let held = true;
    let libraryWipes = 0;
    const lease = new Proxy(stores.lease, { get: (target, prop) => (prop === 'held' ? held : Reflect.get(target, prop)) });
    const counted = withWipe(Object.create(stores, { lease: { value: lease } }) as WritableStores, (realWipe) => async (options) => { libraryWipes++; return realWipe(options); });
    const plan: IncompatibleWipePlan = {
      async deprecateAccount(account) { await realPlan().deprecateAccount(account); held = false; },
    };

    await expect(createStoreWipeGuard({ buildGuard: proceedBuildGuard }).wipe(counted, plan, groupSessionWipeCheckpoint))
      .rejects.toThrow('Account lease lost before wipe');

    expect(libraryWipes).toBe(0);
    expect(await stores.account.wipeMarker()).toBeFalsy();
    expect(await groupSessionWipeCheckpoint.read(w.A)).toEqual({ previousMarker: null });
    await stores.close();
  });
});

describe('AC-DEP-6: other local accounts are untouched', () => {
  it('an incompatible wipe of A leaves B\'s rows, history, shared stores, unclaimed rows and library store as they were', async () => {
    const w = world();
    const ids = await seed(w);
    const bBefore = await byId(w.B);
    const bareBBefore = (await loadAllGroups()).find((r) => r.id === ids.bareB && !r.accountPubkey);
    const persistence = createMemoryPersistence();
    const stores = await memoryStores(persistence, w.A);
    const otherStores = await memoryStores(persistence, w.B);
    const otherMarker = await otherStores.account.wipeMarker();

    await createStoreWipeGuard({ buildGuard: proceedBuildGuard }).wipe(stores, realPlan(), groupSessionWipeCheckpoint);

    expect(await byId(w.B)).toEqual(bBefore);
    expect([...bBefore.values()].every((r) => !r.deprecated)).toBe(true);
    // A legacy row naming only B (and not A) is not claimed, deprecated or dropped by A's wipe.
    expect((await loadAllGroups()).find((r) => r.id === ids.bareB && !r.accountPubkey)).toEqual(bareBBefore);
    expect(bareBBefore).toBeDefined();
    for (const id of [ids.gb, ids.shared]) {
      expect(await createAccountHistoryStore(w.B).nextSeq(id)).toBe(3);
      expect(await get(`few:messages:${id}`)).toEqual([{ id: 'm' }]);
    }
    expect(await loadPendingJoinRequests(w.B, ids.shared)).toHaveLength(1);
    expect(await groupSessionWipeCheckpoint.read(w.B)).toBeUndefined();
    expect(await otherStores.account.wipeMarker()).toEqual(otherMarker);
    await stores.close();
    await otherStores.close();
  });
});

describe('AC-DEP-9: explicit wipes are unchanged and still delete deprecated groups and their history', () => {
  it('resumes interrupted group cleanup only under the confirmed account lease', async () => {
    const w = world();
    const ids = await seed(w);
    const persistence = createMemoryPersistence();
    const initial = await memoryStores(persistence, w.A);
    await expect(wipeApplicationGroups(initial, async () => { throw new Error('partial cleanup'); }))
      .rejects.toThrow('partial cleanup');
    await initial.close();
    expect(await loadGroup(ids.g1, w.A)).toBeDefined();

    let currentOwner = w.A;
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === STORAGE_KEYS.nostrIdentity
        ? JSON.stringify({ pubkeyHex: currentOwner, privateKeyHex: hex(123) }) : null,
      get length() { return 0; },
      removeItem() {},
    });
    const reopened = await memoryStores(persistence, w.A);
    const close = vi.spyOn(reopened, 'close');
    const sdkWipe = vi.spyOn(reopened.account, 'wipe');
    const open = vi.spyOn(accountStorage, 'openAccountStores');
    try {
      open.mockResolvedValueOnce({ status: 'lease-held' });
      await expect(resumeDeviceWipeGroups(w.A)).rejects.toThrow('lease');
      expect(await loadGroup(ids.g1, w.A)).toBeDefined();
      open.mockImplementationOnce(async () => {
        currentOwner = w.B;
        return { status: 'opened', stores: reopened };
      });
      await expect(resumeDeviceWipeGroups(w.A)).rejects.toThrow('stored account');
      expect(sdkWipe).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      currentOwner = w.A;
      const retry = await memoryStores(persistence, w.A);
      open.mockResolvedValueOnce({ status: 'opened', stores: retry });
      await resumeDeviceWipeGroups(w.A);
      expect(open.mock.calls.map(([owner]) => owner)).toEqual([w.A, w.A, w.A]);
      expect(await loadGroup(ids.g1, w.A)).toBeUndefined();
      expect(await loadGroup(ids.gb, w.B)).toBeDefined();
    } finally {
      open.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('after an incompatible wipe, an explicit wipe removes the deprecated rows and their history', async () => {
    const w = world();
    const ids = await seed(w);
    const stores = await memoryStores(createMemoryPersistence(), w.A);
    await createStoreWipeGuard({ buildGuard: proceedBuildGuard }).wipe(stores, realPlan(), groupSessionWipeCheckpoint);
    expect((await loadGroup(ids.g1, w.A))?.deprecated).toBeDefined();

    await wipeApplicationGroups(stores, clearAllGroupData);

    expect(await rowsOf(w.A)).toEqual([]);
    expect(await createAccountHistoryStore(w.A).nextSeq(ids.g1)).toBe(1);
    expect(await get(`few:messages:${ids.g1}`)).toBeUndefined();
    await stores.close();
  });
});

// ---------------------------------------------------------------------------------------------------------
// Lifecycle harness: each "page load" is a fresh guard + lifecycle over the same durable app and library state.

type Fault =
  | 'checkpoint-write' | 'pre-start' | 'pre-mid' | 'pre-end' | 'wipe-before' | 'wipe-after'
  | 'tail-start' | 'tail-end' | 'checkpoint-clear';
const FAULTS: readonly Fault[] = ['checkpoint-write', 'pre-start', 'pre-mid', 'pre-end', 'wipe-before', 'wipe-after', 'tail-start', 'tail-end', 'checkpoint-clear'];

interface Env {
  w: World;
  persistence: ReturnType<typeof createMemoryPersistence>;
  libraryWipes: number;
  /** Stub raises `storeIncompatible` while the library has not been wiped, or on every build when set. */
  everyBuild: boolean;
}

class Crash extends Error {}
const containsCrash = (error: unknown): boolean =>
  error instanceof Crash || (error instanceof AggregateError && error.errors.some(containsCrash));

async function runPage(
  env: Env, fault: Fault | undefined, buildGuard: BuildGuard = proceedBuildGuard,
  opts: { isCurrent?: () => boolean; beforeTeardown?: () => void } = {},
) {
  const { w } = env;
  const states: LeaseState[] = [];
  const errors: unknown[] = [];
  let deprecateCalls = 0;
  // A stopped process runs nothing more: after the fault fires, every later step of this page load throws too.
  let dead = false;
  const crash = (at: Fault) => {
    if (dead) throw new Crash('dead');
    if (fault === at) { dead = true; throw new Crash(at); }
  };
  const checkpoint: WipeCheckpoint = {
    read: (pk) => groupSessionWipeCheckpoint.read(pk),
    async write(pk, marker) { crash('checkpoint-write'); await groupSessionWipeCheckpoint.write(pk, marker); },
    async clear(pk) { crash('checkpoint-clear'); await groupSessionWipeCheckpoint.clear(pk); },
  };
  const plan: IncompatibleWipePlan = {
    async deprecateAccount(account) {
      const call = ++deprecateCalls;
      if (call === 1) {
        crash('pre-start');
        if (fault === 'pre-mid') {
          // Stops half-way: the clearing of the second row's library-dependent state fails after the first row is marked.
          let seen = 0;
          const real = await import('@/src/lib/marmot/deprecation/clearDeprecatedState');
          await realPlan({
            statePorts: { ...real.defaultStatePorts, clearSponsorDirectInvites: async (groupId, acct) => { if (++seen === 2) { dead = true; throw new Crash('pre-mid'); } await real.defaultStatePorts.clearSponsorDirectInvites(groupId, acct); } },
          }).deprecateAccount(account);
          return;
        }
        await realPlan().deprecateAccount(account);
        crash('pre-end');
        return;
      }
      crash('tail-start');
      await realPlan().deprecateAccount(account);
      crash('tail-end');
    },
  };
  const start: NonNullable<AccountLifecycleOptions['start']> = async (input) => {
    if (dead) throw new Crash('dead');
    const opened = await createMemoryStorage({ persistence: env.persistence }).openForWrite(w.A);
    const stores = withWipe(opened, (realWipe) => async (options) => {
      crash('wipe-before');
      const marker = await realWipe(options);
      env.libraryWipes++;
      crash('wipe-after');
      return marker;
    });
    try {
      await input.beforeClientConstruction!(stores);
      const wiped = (await stores.account.wipeMarker())?.reason === 'incompatible';
      if (env.everyBuild || !wiped) {
        input.clientEvents.storeIncompatible({ error: new Error('incompatible store') } as never);
        opts.beforeTeardown?.();
        await input.beforeStoresClose!(stores);
        return { status: 'aborted' };
      }
      return {
        status: 'ready',
        account: { handle: { leaseHeld: () => true }, ensure: { keyPackage: 'present' }, teardown: async () => {} } as unknown as AccountClient,
      };
    } finally {
      await opened.close();
    }
  };
  const lifecycle = startAccountLifecycle({
    makeInput: (signal) => ({ signal, clientEvents: { storeIncompatible: () => {} } }) as unknown as BootstrapInput,
    start,
    wipeGuard: createStoreWipeGuard({ buildGuard }),
    ...(opts.isCurrent ? { isCurrent: opts.isCurrent } : {}),
    incompatibleWipe: plan,
    wipeCheckpoint: checkpoint,
    onState: (state) => states.push(state),
    onError: (error) => errors.push(error),
    pollMs: 2,
    startupRetryMs: 2,
  });
  // Condition-based settle: wait for the lifecycle's own completion (a generous ceiling only turns a genuine hang
  // into a diagnosable failure; CPU load cannot trip it).
  const hung = Symbol('hung');
  let ceiling: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    lifecycle.whenReady(),
    new Promise((resolve) => { ceiling = setTimeout(() => resolve(hung), 120_000); }),
  ]);
  clearTimeout(ceiling);
  const result = { states, errors, deprecateCalls };
  if (settled === hung) {
    void lifecycle.stop();
    throw new Error(`page load did not settle (fault ${fault}); states ${JSON.stringify(states)}; errors ${errors.map(String)}`);
  }
  await lifecycle.stop();
  return result;
}

const newEnv = (everyBuild = false): Env => ({ w: world(), persistence: createMemoryPersistence(), libraryWipes: 0, everyBuild });

describe('AC-DEP-10: a stub raising storeIncompatible on every build', () => {
  it('causes at most one incompatible wipe per page load, then unsupported; the deprecated rows keep their history', async () => {
    const env = newEnv(true);
    const ids = await seed(env.w);
    const page = await runPage(env, undefined);

    expect(env.libraryWipes).toBe(1);
    expect(page.states).toEqual([{ state: 'unsupported', reason: 'store-incompatible' }]);
    const a = await byId(env.w.A);
    for (const id of [ids.g1, ids.g2, ids.shared]) {
      expect(a.get(id)?.deprecated?.reason, id).toBe('incompatible');
      expect(await createAccountHistoryStore(env.w.A).nextSeq(id)).toBe(3);
    }

    // A new page load (reload) may wipe once more, never in a loop. (The library's marker clock is in ms.)
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runPage(env, undefined);
    expect(env.libraryWipes).toBe(2);
  });

  it('a refusing build guard on every build wipes nothing in the page and retries on the next startup', async () => {
    const env = newEnv(true);
    const ids = await seed(env.w);
    const page = await runPage(env, undefined, { check: async () => 'stale-build' });
    expect(env.libraryWipes).toBe(0);
    expect(page.states).toEqual([{ state: 'unsupported', reason: 'stale-build' }]);
    expect((await loadGroup(ids.g1, env.w.A))?.deprecated).toBeUndefined();
    expect(await groupSessionWipeCheckpoint.read(env.w.A)).toBeUndefined();

    await runPage(env, undefined);
    expect(env.libraryWipes).toBe(1);
    expect((await loadGroup(ids.g1, env.w.A))?.deprecated?.reason).toBe('incompatible');
  });
});

describe('a superseded page (isCurrent false) does not wipe in the teardown', () => {
  it('beforeStoresClose skips the incompatible wipe once the device was reset, leaving rows and the library store alone', async () => {
    const env = newEnv(true);
    const ids = await seed(env.w);
    let current = true;
    const page = await runPage(env, undefined, proceedBuildGuard, { isCurrent: () => current, beforeTeardown: () => { current = false; } });
    expect(env.libraryWipes).toBe(0);
    expect(page.deprecateCalls).toBe(0);
    expect(page.states).toEqual([{ state: 'unsupported', reason: 'store-incompatible' }]);
    expect((await loadGroup(ids.g1, env.w.A))?.deprecated).toBeUndefined();
    expect(await groupSessionWipeCheckpoint.read(env.w.A)).toBeUndefined();
  });
});

describe('AC-DEP-5: a stop at every phase of the wipe is repaired by the next startup', () => {
  /** Asserts the post-condition of the whole sequence of page loads. */
  async function expectRepaired(env: Env, ids: Awaited<ReturnType<typeof seed>>, firstMarks: Map<string, unknown>, bBefore: Map<string, Group>) {
    const a = await byId(env.w.A);
    for (const id of [ids.g1, ids.g2, ids.shared]) {
      expect(a.get(id)?.deprecated?.reason, id).toBe('incompatible');
      expect(a.get(id)).toMatchObject({ name: NAME(id), memberPubkeys: [env.w.A, env.w.B] });
      expect(await createAccountHistoryStore(env.w.A).nextSeq(id), id).toBe(3);
      expect(await get(`few:messages:${id}`)).toEqual([{ id: 'm' }]);
    }
    expect(a.get(ids.g1)?.adminPubkeys).toEqual([env.w.A]);
    expect(a.get(ids.bareA)?.deprecated?.reason).toBe('legacy');
    // First reason/at survive every resume.
    for (const [id, deprecated] of firstMarks) expect(a.get(id)?.deprecated, id).toEqual(deprecated);
    expect(await byId(env.w.B)).toEqual(bBefore);
    expect(await groupSessionWipeCheckpoint.read(env.w.A)).toBeUndefined();
    expect(env.libraryWipes).toBe(1);
  }

  it.each(FAULTS)('stop at %s, then a clean startup', async (fault) => {
    const env = newEnv();
    const ids = await seed(env.w);
    const bBefore = await byId(env.w.B);
    const crashed = await runPage(env, fault);
    expect(crashed.errors.some(containsCrash)).toBe(true);
    const firstMarks = new Map((await rowsOf(env.w.A)).filter((r) => r.deprecated).map((r) => [r.id, r.deprecated] as const));
    await runPage(env, undefined);
    await expectRepaired(env, ids, firstMarks, bBefore);
  });

  it('stops at a random phase on up to three consecutive page loads (fixed seed)', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...FAULTS), { minLength: 1, maxLength: 3 }), async (faults) => {
      const env = newEnv();
      const ids = await seed(env.w);
      const bBefore = await byId(env.w.B);
      const firstMarks = new Map<string, unknown>();
      for (const fault of faults) {
        await runPage(env, fault);
        for (const r of await rowsOf(env.w.A)) if (r.deprecated && !firstMarks.has(r.id)) firstMarks.set(r.id, r.deprecated);
      }
      await runPage(env, undefined);
      await expectRepaired(env, ids, firstMarks, bBefore);
    }), { seed: 80808, numRuns: 20 });
  }, 180_000);
});

describe('createIncompatibleWipePlan: a failing legacy claim is non-blocking but reported', () => {
  it('reports the claim error through the injected warn and still deprecates the account', async () => {
    const failure = new Error('claim failed');
    const deprecated: string[] = [];
    const warn = vi.fn();
    const plan = createIncompatibleWipePlan({ claim: async () => { throw failure; }, deprecate: async (owner) => { deprecated.push(owner); }, warn });
    await plan.deprecateAccount('owner-1');
    expect(deprecated).toEqual(['owner-1']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/legacy claim failed/);
    expect(warn.mock.calls[0][1]).toBe(failure);
  });

  it('without an injected warn the failure goes to the console and does not reject the plan', async () => {
    const failure = new Error('claim failed');
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const deprecated: string[] = [];
      const plan = createIncompatibleWipePlan({ claim: async () => { throw failure; }, deprecate: async (owner) => { deprecated.push(owner); } });
      await expect(plan.deprecateAccount('owner-2')).resolves.toBeUndefined();
      expect(deprecated).toEqual(['owner-2']);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toMatch(/legacy claim failed/);
      expect(spy.mock.calls[0][1]).toBe(failure);
    } finally { spy.mockRestore(); }
  });

  it('a succeeding claim warns nothing', async () => {
    const warn = vi.fn();
    await createIncompatibleWipePlan({ claim: async () => undefined, deprecate: async () => {}, warn }).deprecateAccount('owner-3');
    expect(warn).not.toHaveBeenCalled();
  });
});
