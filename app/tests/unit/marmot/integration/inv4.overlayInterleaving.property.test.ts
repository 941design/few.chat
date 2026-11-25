// @vitest-environment node
/**
 * AC-INV-4 (property): over the same group ids, any interleaving of claims, lease-holder syncs (two tabs = two session instances over the same IndexedDB),
 * revivals and stale pre-adoption legacy writes settles to the same overlay rows, and `deprecated`, `successor`,
 * `recreatedFrom`, `recreatedTo`, `waitingMemberPubkeys` and `adminPubkeys` are lost only through a revival (and then
 * only `deprecated` and `successor`).
 *
 * Real producers: `claimLegacyGroups` (real decoder; concurrent claims run without the Web Lock), the group session's
 * `syncListed` (revival before sync, then the merge-preserving write), `reviveStoredGroup`, and the overlay storage; the
 * stale write is a raw ownerless row, exactly what a pre-adoption tab writes. Seeded from the legacy fixture.
 *
 * Two properties:
 *  1. settling: the generated operation multiset is run in a generated order (sequentially), in a second generated
 *     order, and with every operation started at once (transactions interleaving); after one final claim (the next
 *     startup of the account) the stored rows are identical;
 *  2. preservation: rows pre-seeded with every preserved field never lose one outside a revival, checked after every step.
 */
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { createStore, set } from 'idb-keyval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimLegacyGroups } from '@/src/lib/marmot/deprecation';
import * as groupStorage from '@/src/lib/marmot/groupStorage';
import { claimBareGroup, deprecateStoredGroup, loadAllGroups, loadGroup, reviveStoredGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { readLegacyAdmins } from '@/src/lib/marmot/legacy';
import type { Group } from '@/src/types';
import { ACCOUNTS, FIXED_AT, LEGACY_IDS, allRows, libraryGroup, openSession, seedDevice, teardownDevice } from './world';

const metaStore = createStore('few-groups-meta', 'groups');
const OWNER = ACCOUNTS.a;
const SUCCESSOR = { groupId: 'successor-group', inviter: ACCOUNTS.b };
const PRESERVED = ['deprecated', 'adminPubkeys', 'successor', 'recreatedFrom', 'recreatedTo', 'waitingMemberPubkeys'] as const;

type Op = { t: 'claim' } | { t: 'sync'; id: string; tab: 1 | 2 } | { t: 'revive'; id: string } | { t: 'stale'; id: string } | { t: 'rewrite'; id: string };
const id = fc.constantFrom(...LEGACY_IDS);
/**
 * The ids an earlier startup already claimed. A revival only means something for a row that is deprecated (the session
 * revives `isDeprecated(row)` ids only, because the library lists the group again), so revivals target these; the
 * others are still unclaimed bare rows that this run's claims move.
 */
const CLAIMED_IDS = LEGACY_IDS.filter((_, index) => index % 2 === 0);
const claimedId = fc.constantFrom(...CLAIMED_IDS);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ t: fc.constant('claim' as const) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('sync' as const), id, tab: fc.constantFrom(1 as const, 2 as const) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('revive' as const), id: claimedId }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('stale' as const), id }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('rewrite' as const), id: claimedId }) },
);
const permutation = (n: number) => fc.shuffledSubarray([...Array(n).keys()], { minLength: n, maxLength: n });

/**
 * What a pre-adoption tab still holding the group writes back: the legacy row as the legacy build stored it, ownerless.
 * (A stale tab that changes the group's content is a different, last-writer-wins event, not an interleaving of the same
 * operations; INV-1 generates those.)
 */
const legacyRows = new Map<string, Group>();
const staleRow = (rowId: string): Group => structuredClone(legacyRows.get(rowId)!);
async function rememberLegacyRows() {
  legacyRows.clear();
  for (const row of await loadAllGroups()) if (!row.accountPubkey) legacyRows.set(row.id, structuredClone(row));
}

/** The lease holder's sync of a listed group: the library's admin snapshot is what it is whatever the order. */
const SNAPSHOT_ADMINS = [OWNER];

/** Two tabs of the lease-holder code path: two separate session instances writing the same IndexedDB. */
type Tabs = Record<1 | 2, ReturnType<typeof openSession>>;

async function perform(op: Op, tabs: Tabs) {
  switch (op.t) {
    case 'claim': await claimLegacyGroups(OWNER, { readLegacyAdmins, now: () => FIXED_AT, withLock: (_a, task) => task() }); return;
    case 'sync': await tabs[op.tab].session.syncListed([libraryGroup(op.id, [OWNER], SNAPSHOT_ADMINS)] as never); return;
    case 'revive': await reviveStoredGroup(op.id, OWNER); return;
    case 'stale': await set(op.id, staleRow(op.id), metaStore); return;
    case 'rewrite': {
      // An older code path saving the owner row from a shape that predates the preserved fields.
      const row = await loadGroup(op.id, OWNER);
      if (row && row.accountPubkey === OWNER) await saveGroup({ id: row.id, accountPubkey: OWNER, name: row.name, createdAt: row.createdAt, memberPubkeys: row.memberPubkeys, relays: row.relays });
      return;
    }
  }
}

/** Normalises what legitimately differs between runs: nothing (clock is fixed); rows are compared as stored. */
async function settledRows(): Promise<Group[]> {
  await claimLegacyGroups(OWNER, { readLegacyAdmins, now: () => FIXED_AT, withLock: (_a, task) => task() });
  return allRows();
}

/** The device after an earlier startup claimed some of the legacy rows (real claim primitive, real decoder). */
async function seedClaimedDevice() {
  await seedDevice();
  await rememberLegacyRows();
  for (const rowId of CLAIMED_IDS) {
    const admins = await readLegacyAdmins(rowId);
    await claimBareGroup(rowId, OWNER, { at: FIXED_AT, adminPubkeys: Array.isArray(admins) ? admins : undefined });
    // The claimed rows already carry every other preserved field (a recreated and linked group, a waiting list, a successor).
    await saveGroup({ ...(await loadGroup(rowId, OWNER))!, ...SEEDED_LINKS });
  }
}

const SEEDED_LINKS = { successor: SUCCESSOR, recreatedFrom: 'older-group', recreatedTo: 'newer-group', waitingMemberPubkeys: [ACCOUNTS.c] };

async function runOrder(ops: Op[], order: number[], mode: 'sequential' | 'concurrent'): Promise<Group[]> {
  await seedClaimedDevice();
  const tabs: Tabs = { 1: openSession(OWNER), 2: openSession(OWNER) };
  try {
    const chosen = order.map((index) => ops[index]);
    if (mode === 'sequential') for (const op of chosen) await perform(op, tabs);
    else await Promise.all(chosen.map((op) => perform(op, tabs)));
    const rows = await settledRows();
    expect(tabs[1].errors).toEqual([]);
    expect(tabs[2].errors).toEqual([]);
    // Preserved fields survive every order: recreatedFrom/recreatedTo/waiting always; `successor` unless that id was revived.
    const revivedIds = new Set(chosen.flatMap((op) => (op.t === 'revive' || op.t === 'sync') ? [op.id] : []));
    for (const rowId of CLAIMED_IDS) {
      const row = rows.find((r) => r.id === rowId && r.accountPubkey === OWNER)!;
      expect(row.recreatedFrom, `recreatedFrom of ${rowId}`).toBe(SEEDED_LINKS.recreatedFrom);
      expect(row.recreatedTo, `recreatedTo of ${rowId}`).toBe(SEEDED_LINKS.recreatedTo);
      expect(row.waitingMemberPubkeys, `waiting of ${rowId}`).toEqual(SEEDED_LINKS.waitingMemberPubkeys);
      if (revivedIds.has(rowId)) expect(row.successor).toBeUndefined(); else expect(row.successor, `successor of ${rowId}`).toEqual(SUCCESSOR);
    }
    return rows;
  } finally {
    await tabs[1].close();
    await tabs[2].close();
  }
}

// A sync stamps `createdAt: Date.now()` on a row it believes new: a frozen clock keeps the runs comparable and lets an
// order-dependent "believed new" (a torn read of a moving row) show up as a difference instead of as clock noise (only
// Date is faked; IndexedDB and the promise machinery are real).
beforeEach(async () => { vi.useFakeTimers({ toFake: ['Date'], now: FIXED_AT }); await teardownDevice(); });
afterEach(async () => { await teardownDevice(); vi.useRealTimers(); });

describe('AC-INV-4: interleavings settle to the same overlay rows', () => {
  it('any two orders and a fully concurrent run of the same operations store identical rows (fixed seed, 60 runs)', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(opArb, { minLength: 1, maxLength: 7 }).chain((ops) => fc.tuple(fc.constant(ops), permutation(ops.length), permutation(ops.length))),
      async ([ops, first, second]) => {
        const a = await runOrder(ops, first, 'sequential');
        const b = await runOrder(ops, second, 'sequential');
        expect(b, `orders ${first} vs ${second} of ${JSON.stringify(ops)}`).toEqual(a);
        const c = await runOrder(ops, first, 'concurrent');
        expect(c, `concurrent ${first} of ${JSON.stringify(ops)}`).toEqual(a);
      },
    ), { seed: 40404, numRuns: 60 });
  }, 600_000);
});

describe('AC-INV-4: preserved fields are lost only through a revival', () => {
  const full = (rowId: string): Group => ({
    id: rowId, accountPubkey: OWNER, name: 'Seeded', createdAt: 1, relays: [], memberPubkeys: Object.values(ACCOUNTS),
    deprecated: { reason: 'legacy', at: FIXED_AT }, adminPubkeys: [OWNER, ACCOUNTS.b].sort(), successor: SUCCESSOR,
    recreatedFrom: 'older-group', recreatedTo: 'newer-group', waitingMemberPubkeys: [ACCOUNTS.c],
  });

  it('after every step of any interleaving, a field is present unless a revival of that id happened (and only deprecated/successor go)', async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 10 }), async (ops) => {
      await seedDevice();
      await rememberLegacyRows();
      const session = openSession(OWNER);
      try {
        // The account's rows exist already for some ids (full set of preserved fields), the rest are still bare legacy rows.
        const seeded = CLAIMED_IDS;
        for (const rowId of seeded) await saveGroup(full(rowId));
        const revived = new Set<string>();
        // A sync of a listed id replaces the admin snapshot with the library's (non-empty) list: an update, never a loss.
        const admins = new Map<string, string[]>(seeded.map((rowId) => [rowId, full(rowId).adminPubkeys!]));
        const trail: string[] = [];
        for (const op of ops) {
          trail.push(JSON.stringify(op));
          if (op.t === 'revive' || op.t === 'sync') revived.add(op.id);
          if (op.t === 'sync' && seeded.includes(op.id)) admins.set(op.id, SNAPSHOT_ADMINS);
          await perform(op, { 1: session, 2: session });
          const rows = (await loadAllGroups()).filter((row) => row.accountPubkey === OWNER);
          for (const rowId of seeded) {
            const row = rows.find((r) => r.id === rowId);
            expect(row, `row ${rowId} lost after ${trail.join(' -> ')}`).toBeDefined();
            for (const field of PRESERVED) {
              const removable = revived.has(rowId) && (field === 'deprecated' || field === 'successor');
              if (!removable) expect(row![field], `${field} of ${rowId} after ${trail.join(' -> ')}`).toEqual(field === 'adminPubkeys' ? admins.get(rowId) : full(rowId)[field]);
            }
          }
        }
        expect(session.errors).toEqual([]);
      } finally {
        await session.close();
      }
    }), { seed: 40405, numRuns: 50 });
  }, 600_000);

  it('a revival of a still-unclaimed legacy id changes nothing: the claim then yields the same rows in either order', async () => {
    await seedDevice();
    await rememberLegacyRows();
    const target = LEGACY_IDS[1]; // not claimed yet
    const before = await allRows();
    expect(await reviveStoredGroup(target, OWNER)).toBeUndefined();
    expect(await allRows()).toEqual(before);
    await claimLegacyGroups(OWNER, { readLegacyAdmins, now: () => FIXED_AT, withLock: (_a, task) => task() });
    const revivedFirst = await allRows();
    await teardownDevice();
    await seedDevice();
    await claimLegacyGroups(OWNER, { readLegacyAdmins, now: () => FIXED_AT, withLock: (_a, task) => task() });
    await reviveStoredGroup(target, OWNER);
    const revivedLast = await allRows();
    // Revived last: that row lost `deprecated` (and only that); revived first: nothing happened to it, then the claim marked it.
    const claimed = revivedFirst.find((row) => row.id === target && row.accountPubkey === OWNER)!;
    expect(claimed.deprecated).toEqual({ reason: 'legacy', at: FIXED_AT });
    expect(claimed.adminPubkeys?.length).toBeGreaterThan(0);
    const reverted = revivedLast.find((row) => row.id === target && row.accountPubkey === OWNER)!;
    expect(reverted).toEqual({ ...claimed, deprecated: undefined });
    expect('deprecated' in reverted).toBe(false);
  });

  it('a stale bare write never changes an owned row, and the next claim removes the duplicate', async () => {
    await seedDevice();
    await rememberLegacyRows();
    await saveGroup(full(LEGACY_IDS[0]));
    await set(LEGACY_IDS[0], staleRow(LEGACY_IDS[0]), metaStore);
    await claimLegacyGroups(OWNER, { readLegacyAdmins, withLock: (_a, task) => task() });
    const rows = (await loadAllGroups()).filter((row) => row.id === LEGACY_IDS[0]);
    expect(rows).toEqual([full(LEGACY_IDS[0])]);
  });
});

describe('AC-INV-4: a claim or deprecation landing between the sync\'s read and its write', () => {
  // The schedule is explicit: another tab's operation runs right after the n-th overlay read of the sync completes, i.e.
  // between the read and the write. Whatever it does, a library-listed group must end live (deprecated/successor gone).
  const realLoadGroup = groupStorage.loadGroup;
  type Start = 'unclaimed-bare' | 'claimed-deprecated' | 'live-same';
  type Interference = 'claim' | 'deprecate' | 'none';

  it('a listed group always ends live, for every start state, interfering operation and read after which it lands (fixed seed)', async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom<Start>('unclaimed-bare', 'claimed-deprecated', 'live-same'),
      fc.constantFrom<Interference>('claim', 'deprecate', 'none'),
      fc.integer({ min: 0, max: 3 }),
      fc.constantFrom(...LEGACY_IDS),
      async (start, interference, afterRead, target) => {
        vi.restoreAllMocks();
        await seedDevice();
        await rememberLegacyRows();
        const admins = await readLegacyAdmins(target);
        if (start === 'claimed-deprecated') await claimBareGroup(target, OWNER, { at: FIXED_AT, adminPubkeys: Array.isArray(admins) ? admins : undefined });
        if (start === 'live-same') {
          // The row the sync is about to write itself: same content, no deprecation.
          await saveGroup({ id: target, accountPubkey: OWNER, name: `Live ${target.slice(0, 6)}`, createdAt: 1, relays: ['wss://relay.example'], memberPubkeys: [OWNER], adminPubkeys: [OWNER] });
          await deleteBareRow(target);
        }
        const session = openSession(OWNER);
        let reads = 0;
        let fired = false;
        vi.spyOn(groupStorage, 'loadGroup').mockImplementation(async (id, owner) => {
          const row = await realLoadGroup(id, owner);
          if (id === target && reads++ === afterRead && !fired) {
            fired = true;
            if (interference === 'claim') await claimLegacyGroups(OWNER, { readLegacyAdmins, now: () => FIXED_AT, withLock: (_a, task) => task() });
            if (interference === 'deprecate') await deprecateStoredGroup(target, OWNER, 'incompatible', FIXED_AT);
          }
          return row;
        });
        try {
          await session.session.syncListed([libraryGroup(target, [OWNER], [OWNER])] as never);
        } finally {
          vi.restoreAllMocks();
        }
        const stored = await realLoadGroup(target, OWNER);
        expect(stored, `${start}/${interference}/after read ${afterRead}`).toBeDefined();
        expect(stored!.accountPubkey).toBe(OWNER);
        expect(stored!.deprecated, `${start}/${interference}/after read ${afterRead}: listed group stored deprecated`).toBeUndefined();
        expect(stored!.successor).toBeUndefined();
        expect(session.errors).toEqual([]);
        await session.close();
      },
    ), { seed: 40406, numRuns: 80 });
  }, 600_000);
});

async function deleteBareRow(rowId: string) {
  const { del } = await import('idb-keyval');
  await del(rowId, metaStore);
}
