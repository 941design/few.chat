// @vitest-environment node
/**
 * AC-INV-1 (property): over any generated sequence of startups (claim + reconcile + sync), incompatible wipes, process
 * stops inside them, library-listed group sets, stale pre-adoption writes and user actions, the group history of a
 * legacy row owned by an account, or of a row hit by an incompatible wipe, is never deleted.
 *
 * Real producers throughout (S1-S3, S8): the overlay storage, `claimLegacyGroups` with the real `readLegacyAdmins`, the
 * real `reconcileOverlayGroups`, the real group session's `syncListed` and `purger` (which deletes history), and the
 * real `createIncompatibleWipePlan` / `deprecateAccountRows`. Seeded from the committed legacy fixture, so the rows and
 * history are what the deployed legacy build wrote. The history stand-in is the byte-for-byte snapshot of every
 * group-id keyed store the fixture carries.
 *
 * The library's group list is monotonic per account: once the library lists an id the group is live and stays listed
 * (dropping it again is an explicit leave, which the AC excludes), and the explicit wipe and the deprecated-group
 * delete are not generated.
 */
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { createStore, set } from 'idb-keyval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileOverlayGroups } from '@/src/lib/marmot/client/reconcile';
import { claimLegacyGroups, createIncompatibleWipePlan, deprecateAccountRows } from '@/src/lib/marmot/deprecation';
import { defaultStatePorts, type DeprecatedStatePorts } from '@/src/lib/marmot/deprecation/clearDeprecatedState';
import * as groupStorage from '@/src/lib/marmot/groupStorage';
import { loadAllGroups, loadGroup, saveGroup, updateRecreationFields, withoutPreserved } from '@/src/lib/marmot/groupStorage';
import { readLegacyAdmins } from '@/src/lib/marmot/legacy';
import type { Group } from '@/src/types';
import { ACCOUNTS, LEGACY_IDS, legacyPurgesOf, seedExtraHistory, snapshotAllHistory, type AllHistory, libraryGroup, openSession, rowsById, seedDevice, teardownDevice, type AccountLabel } from './world';

const metaStore = createStore('few-groups-meta', 'groups');
const LABELS: AccountLabel[] = ['a', 'b', 'c'];

type Stop = 0 | 1 | 2 | 3 | undefined; // the process dies at the n-th library-state clearing call of this step
type Op =
  | { t: 'claim'; who: AccountLabel; stop: Stop; decoder: 'real' | 'unknown' | 'throws' }
  | { t: 'list'; who: AccountLabel; id: string }
  | { t: 'reconcile'; who: AccountLabel }
  | { t: 'sync'; who: AccountLabel }
  | { t: 'wipe'; who: AccountLabel; stop: Stop }
  | { t: 'stale'; id: string }
  | { t: 'rename'; who: AccountLabel; id: string }
  | { t: 'waiting'; who: AccountLabel; id: string }
  /** Two startups (or any two operations) of the same device racing: their transactions interleave. */
  | { t: 'race'; first: Op; second: Op };

/** The operations that touch the overlay may also die BETWEEN two overlay transactions (the n-th one never happens). */
type WithTx<T> = T & { stopTx?: 0 | 1 | 2 };

const label = fc.constantFrom(...LABELS);
const legacyId = fc.constantFrom(...LEGACY_IDS);
const stop = fc.constantFrom<Stop>(undefined, undefined, 0, 1, 2, 3);
const txStop = fc.constantFrom<0 | 1 | 2 | undefined>(undefined, undefined, undefined, 0, 1, 2);
const baseOpArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ t: fc.constant('claim' as const), who: label, stop, decoder: fc.constantFrom('real' as const, 'real' as const, 'unknown' as const, 'throws' as const) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('list' as const), who: label, id: legacyId }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('reconcile' as const), who: label }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('sync' as const), who: label }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('wipe' as const), who: label, stop }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('stale' as const), id: legacyId }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('rename' as const), who: label, id: legacyId }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('waiting' as const), who: label, id: legacyId }) },
).chain((op) => op.t === 'list' || op.t === 'stale' ? fc.constant(op) : txStop.map((stopTx) => ({ ...op, stopTx }) as unknown as Op));
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: baseOpArb },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('race' as const), first: baseOpArb, second: baseOpArb }) },
);

class Stopped extends Error {}

/** State ports that die (every call from then on throws) at the n-th clearing call: a process stop inside the step. */
function stoppable(at: Stop): DeprecatedStatePorts | undefined {
  if (at === undefined) return undefined;
  let calls = 0;
  let dead = false;
  const guard = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (dead || calls++ === at) { dead = true; throw new Stopped('stopped'); }
    return fn(...args);
  };
  return {
    hasOtherOwner: guard(defaultStatePorts.hasOtherOwner), clearPendingDirectInvites: guard(defaultStatePorts.clearPendingDirectInvites),
    clearSponsorDirectInvites: guard(defaultStatePorts.clearSponsorDirectInvites), clearJoinRequests: guard(defaultStatePorts.clearJoinRequests),
    clearInviteLinks: guard(defaultStatePorts.clearInviteLinks), clearInviteContexts: guard(defaultStatePorts.clearInviteContexts),
    clearLinkAdmissionState: guard(defaultStatePorts.clearLinkAdmissionState),
  };
}

/** What a pre-adoption tab writes: an ownerless row of the legacy shape (no deprecation or recreation fields). */
const staleRowOf = (id: string): Group => ({ id, name: `Stale ${id.slice(0, 4)}`, createdAt: 2, relays: [], memberPubkeys: Object.values(ACCOUNTS) });

interface Run {
  library: Record<AccountLabel, Set<string>>;
  sessions: Map<AccountLabel, ReturnType<typeof openSession>>;
  /** Ids whose row was revived because the library lists them (the only legitimate way to lose `deprecated`). */
  revived: Set<string>;
  history: AllHistory;
  /** `<owner>:<id>` of rows seen deprecated and not revived since: they may only become live through a revival. */
  deprecatedSeen: Set<string>;
}

/** The process dies right before the n-th overlay transaction of this step: it and every later one never happen. */
function dieBeforeTransaction(n: number): () => void {
  let calls = 0;
  let dead = false;
  const gate = () => { if (dead || calls++ === n) { dead = true; throw new Stopped('stopped between overlay transactions'); } };
  const wrap = <K extends keyof typeof groupStorage>(name: K) => {
    const real = groupStorage[name] as unknown as (...args: unknown[]) => Promise<unknown>;
    (vi.spyOn(groupStorage as never, name as never) as unknown as { mockImplementation(fn: (...args: unknown[]) => unknown): void }).mockImplementation((...args: unknown[]) => { gate(); return real(...args); });
  };
  for (const name of ['claimBareGroup', 'deprecateStoredGroup', 'saveGroup', 'reviveStoredGroup', 'reviveStoredGroupIfDeprecated', 'updateRecreationFields'] as const) wrap(name);
  return () => vi.restoreAllMocks();
}

async function apply(run: Run, op: Op, nested = false): Promise<void> {
  if (op.t === 'race') {
    // Both start at once: their IndexedDB transactions interleave. Stops are only injected on top-level steps.
    await Promise.all([apply(run, op.first, true), apply(run, op.second, true)]);
    return;
  }
  const stopTx = nested ? undefined : (op as WithTx<Op>).stopTx;
  if (stopTx === undefined) return applyOne(run, op);
  const restore = dieBeforeTransaction(stopTx);
  try {
    await applyOne(run, op);
  } catch (error) {
    if (!(error instanceof Stopped) && !(error instanceof AggregateError)) throw error;
  } finally {
    restore();
  }
}

async function applyOne(run: Run, op: Exclude<Op, { t: 'race' }>): Promise<void> {
  const owner = op.t === 'stale' ? undefined : ACCOUNTS[op.who];
  const swallow = (error: unknown) => { if (!(error instanceof Stopped) && !(error instanceof AggregateError)) throw error; };
  switch (op.t) {
    case 'claim':
      await claimLegacyGroups(owner!, {
        readLegacyAdmins: op.decoder === 'real' ? readLegacyAdmins : op.decoder === 'unknown' ? async () => 'unknown' : async () => { throw new Error('decoder bug'); },
        statePorts: stoppable(op.stop), withLock: (_account, task) => task(),
      }).catch(swallow);
      return;
    case 'list': run.library[op.who].add(op.id); return;
    case 'reconcile': {
      const session = run.sessions.get(op.who)!;
      const listed = [...run.library[op.who]];
      const before = await loadAllGroups();
      for (const row of before) if (row.accountPubkey === owner && row.deprecated && listed.includes(row.id)) run.revived.add(`${owner}:${row.id}`);
      await reconcileOverlayGroups({
        hasLease: () => true, owner: owner!, overlayGroups: before, listedGroups: listed.map((id) => ({ id })),
        purger: session.session.purger, revive: (id) => session.session.reviveDeprecated(id),
      });
      return;
    }
    case 'sync': {
      const session = run.sessions.get(op.who)!;
      const groups = [...run.library[op.who]].map((id) => libraryGroup(id, [owner!], [owner!]));
      for (const id of run.library[op.who]) {
        const row = await loadGroup(id, owner);
        if (row?.deprecated && row.accountPubkey === owner) run.revived.add(`${owner}:${id}`);
      }
      await session.session.syncListed(groups as never);
      return;
    }
    case 'wipe':
      await createIncompatibleWipePlan({
        claim: (account) => claimLegacyGroups(account, { readLegacyAdmins, statePorts: stoppable(op.stop), withLock: (_a, task) => task() }),
        deprecate: (account) => deprecateAccountRows(account, 'incompatible', { statePorts: stoppable(op.stop) }),
        warn: () => undefined,
      }).deprecateAccount(owner!).catch(swallow);
      return;
    case 'stale': await set(op.id, staleRowOf(op.id), metaStore); return;
    case 'rename': {
      const row = await loadGroup(op.id, owner);
      if (row && row.accountPubkey === owner) await saveGroup(withoutPreserved({ ...row, name: `${row.name}!` }));
      return;
    }
    case 'waiting':
      await updateRecreationFields(op.id, owner!, (current) => ({ waitingMemberPubkeys: [...(current.waitingMemberPubkeys ?? []), ACCOUNTS.c] }));
      return;
  }
}

/** The invariant, checked after every step: all history is byte-identical and every legacy group still has a row. */
async function expectNothingLost(run: Run, trail: string) {
  expect(await snapshotAllHistory(), `history lost after ${trail}`).toEqual(run.history);
  for (const id of LEGACY_IDS) expect((await rowsById(id)).length, `row of ${id} lost after ${trail}`).toBeGreaterThan(0);
  expect(legacyPurgesOf(run.sessions.values()), `a purge of a legacy group was requested after ${trail}`).toEqual([]);
  // A row seen deprecated becomes live again only through a recorded revival (the library lists the id).
  for (const row of await loadAllGroups()) {
    if (!row.accountPubkey) continue;
    const key = `${row.accountPubkey}:${row.id}`;
    if (row.deprecated) run.deprecatedSeen.add(key);
    else if (run.deprecatedSeen.has(key)) {
      expect(run.revived.has(key), `${key} lost its deprecation without a revival after ${trail}`).toBe(true);
      run.deprecatedSeen.delete(key);
    }
  }
}

async function runSequence(ops: Op[]) {
  await seedDevice();
  await seedExtraHistory();
  const history = await snapshotAllHistory();
  const run: Run = { library: { a: new Set(), b: new Set(), c: new Set() }, sessions: new Map(), revived: new Set(), history, deprecatedSeen: new Set() };
  for (const who of LABELS) run.sessions.set(who, openSession(ACCOUNTS[who]));
  try {
    const trail: string[] = [];
    for (const op of ops) {
      trail.push(JSON.stringify(op));
      await apply(run, op);
      await expectNothingLost(run, trail.join(' -> '));
    }
    // A last clean startup of every account (claim + reconcile) loses nothing either.
    for (const who of LABELS) {
      await apply(run, { t: 'claim', who, stop: undefined, decoder: 'real' } as Op);
      await apply(run, { t: 'reconcile', who });
    }
    await expectNothingLost(run, `${trail.join(' -> ')} -> clean startups`);
    for (const { errors } of run.sessions.values()) expect(errors.filter((error) => !(error instanceof Stopped))).toEqual([]);
    // A legacy row owned by an account is deprecated unless the library lists it (revival is the only way out).
    for (const row of await loadAllGroups()) {
      if (!row.accountPubkey || row.deprecated) continue;
      if (!run.library[LABELS.find((l) => ACCOUNTS[l] === row.accountPubkey)!].has(row.id)) {
        // A non-deprecated owner row exists only through a user action on a row that was claimed and then revived, or a stale
        // bare row that a sync adopted; both require the id to be listed.
        expect.fail(`live row ${row.accountPubkey}:${row.id} without the library listing it, after ${trail.join(' -> ')}`);
      }
    }
  } finally {
    for (const { close } of run.sessions.values()) await close();
  }
}

beforeEach(teardownDevice);
afterEach(teardownDevice);

describe('AC-INV-1: no sequence of startups, wipes, stops and stale writes deletes a legacy row or its history', () => {
  it('fixed seed, 40 runs of up to 12 operations', async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), runSequence), { seed: 90901, numRuns: 40 });
  }, 600_000);

  it('the generator reaches every operation kind, races, stops inside steps and stops between overlay transactions', () => {
    const kinds = new Set<string>();
    let stopped = 0;
    let txStops = 0;
    let races = 0;
    const visit = (op: Op) => {
      kinds.add(op.t);
      if (op.t === 'race') { races++; visit(op.first); visit(op.second); return; }
      if ('stop' in op && op.stop !== undefined) stopped++;
      if ((op as WithTx<Op>).stopTx !== undefined) txStops++;
    };
    fc.assert(fc.property(fc.array(opArb, { minLength: 1, maxLength: 12 }), (ops) => { ops.forEach(visit); }), { seed: 90901, numRuns: 40 });
    expect([...kinds].sort()).toEqual(['claim', 'list', 'race', 'reconcile', 'rename', 'stale', 'sync', 'waiting', 'wipe']);
    expect(stopped).toBeGreaterThan(0);
    expect(txStops).toBeGreaterThan(5);
    expect(races).toBeGreaterThan(5);
  });

  // A targeted sequence that pins the property's own sensitivity: the row is claimed, the library lists nothing, and a
  // reconcile follows. (The mutation check in the story result re-introduces a purge of deprecated unlisted rows and
  // observes this and the generative test fail.)
  it('claim then reconcile with an empty library keeps every legacy row and its history', async () => {
    await runSequence([
      { t: 'claim', who: 'a', stop: undefined, decoder: 'real' }, { t: 'reconcile', who: 'a' },
      { t: 'wipe', who: 'a', stop: undefined }, { t: 'reconcile', who: 'a' },
    ]);
    const owned = (await loadAllGroups()).filter((row) => row.accountPubkey === ACCOUNTS.a);
    expect(owned.length).toBeGreaterThan(0);
    expect(owned.every((row) => row.deprecated)).toBe(true);
  });
});
