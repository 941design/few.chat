/**
 * S9 tombstone store (AC-SEC-5; used by AC-ADM-4/5/7/8, AC-SEC-4/9, AC-RECV-4). Runs against REAL IndexedDB
 * (fake-indexeddb) through the production port, and the REAL link store for the expired-record stubs that share the
 * per-group cap (D-S8), so persistence, atomicity and the cross-store cap are exercised, not mocked.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  DAY_MS,
  buildExpiredStub,
  buildNewInviteLink,
  clearAllInviteLinks,
  getInviteLink,
  insertExpiredStubIfAbsent,
  saveInviteLink,
} from '@/src/lib/marmot/inviteLinkStorage';
import {
  MAX_TOMBSTONES_PER_GROUP,
  TOMBSTONE_RETENTION_MS,
  UNKNOWN_LINK_WINDOW_MS,
  createAccountTombstoneStore,
  createTombstoneStore,
  isStored,
  linkRecordStubPort,
  tombstoneExpiryBasis,
  tombstoneLapsesAt,
  type AddTombstoneOutcome,
  type AddTombstoneResult,
  type ExpiredStubPort,
  type NewTombstone,
  type TombstoneRejectReason,
  type TombstoneStore,
  type TombstoneStoreDeps,
} from '@/src/lib/marmot/linkAdmission/tombstoneStore';
import { clearAllTombstones, clearTombstonesForAccount, clearTombstonesForGroup, createIdbTombstonePort } from '@/src/lib/marmot/linkAdmission/tombstoneIdbPort';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const R1 = '11'.repeat(32);
const R2 = '22'.repeat(32);
const G = 'group-1';
const G2 = 'group-2';
const nonce = (n: number) => n.toString(16).padStart(32, '0');

let clock = 10_000_000;
const now = () => clock;
const store = (account = A, extra: Partial<TombstoneStoreDeps> = {}): TombstoneStore =>
  createTombstoneStore({ port: createIdbTombstonePort(account), now, ...extra });

const del = (n: string, expiresAt: number, groupId = G): NewTombstone => ({ kind: 'deleted', groupId, nonce: n, expiresAt });
const deny = (n: string, requester: string, expiresAt: number, groupId = G): NewTombstone => ({ kind: 'denied', groupId, nonce: n, requester, expiresAt });
const approve = (n: string, requester: string, expiresAt: number, groupId = G): NewTombstone => ({ kind: 'approved', groupId, nonce: n, requester, expiresAt });

beforeEach(async () => {
  clock = 10_000_000;
  await clearAllTombstones();
  await clearAllInviteLinks();
});

describe('keys: (groupId, nonce) for deletion, (groupId, nonce, requester) for denial and approval', () => {
  it('a deletion applies to its own group only: another group with the same nonce is unaffected', async () => {
    const s = store();
    await s.add(del('n1', clock + DAY_MS));
    expect(await s.isDeleted(G, 'n1')).toBe(true);
    expect(await s.has(G, 'n1')).toBe(true);
    expect(await s.isDeleted(G2, 'n1')).toBe(false);
    expect(await s.has(G2, 'n1', R1)).toBe(false);
    expect(await s.isDeleted(G, 'n2')).toBe(false);
  });

  it('a deletion suppresses every requester on the link', async () => {
    const s = store();
    await s.add(del('n1', clock + DAY_MS));
    expect(await s.has(G, 'n1', R1)).toBe(true);
    expect(await s.has(G, 'n1', R2)).toBe(true);
  });

  it('a denial or approval suppresses only its (groupId, nonce, requester) triple', async () => {
    const s = store();
    await s.add(deny('n1', R1, clock + DAY_MS));
    await s.add(approve('n2', R2, clock + DAY_MS));
    expect(await s.isDenied(G, 'n1', R1)).toBe(true);
    expect(await s.isApproved(G, 'n1', R1)).toBe(false);
    expect(await s.isDenied(G, 'n1', R2)).toBe(false);
    expect(await s.isDenied(G2, 'n1', R1)).toBe(false);
    expect(await s.isDenied(G, 'n2', R1)).toBe(false);
    expect(await s.isApproved(G, 'n2', R2)).toBe(true);
    expect(await s.has(G, 'n1', R1)).toBe(true);
    expect(await s.has(G, 'n1', R2)).toBe(false); // a request by another requester on the same link still appears
    expect(await s.has(G, 'n1')).toBe(false); // a denial is not a deletion
    expect(await s.isDeleted(G, 'n1')).toBe(false);
  });

  it('lowercases the requester at the boundary, on write and on query', async () => {
    const s = store();
    const upper = 'AB'.repeat(32);
    await s.add(deny('n1', upper, clock + DAY_MS));
    expect(await s.isDenied(G, 'n1', upper)).toBe(true);
    expect(await s.isDenied(G, 'n1', upper.toLowerCase())).toBe(true);
    expect((await s.listForHandover(G))[0].requester).toBe(upper.toLowerCase());
  });

  it('ignores a requester on a deletion (the key is (groupId, nonce))', async () => {
    const s = store();
    await s.add({ kind: 'deleted', groupId: G, nonce: 'n1', requester: R1, expiresAt: clock + DAY_MS });
    expect(await s.listForHandover(G)).toEqual([{ kind: 'deleted', groupId: G, nonce: 'n1', expiresAt: clock + DAY_MS }]);
  });
});

describe('malformed input resolves with a reason code and stores nothing', () => {
  it.each([
    ['unknown kind', { kind: 'stub', groupId: G, nonce: 'n', expiresAt: 1 }, 'invalid-kind'],
    ['empty group', { kind: 'deleted', groupId: '', nonce: 'n', expiresAt: 1 }, 'invalid-group'],
    ['empty nonce', { kind: 'deleted', groupId: G, nonce: '', expiresAt: 1 }, 'invalid-nonce'],
    ['non-finite expiry', { kind: 'deleted', groupId: G, nonce: 'n', expiresAt: Number.NaN }, 'invalid-expiry'],
    ['denial without requester', { kind: 'denied', groupId: G, nonce: 'n', expiresAt: 1 }, 'invalid-requester'],
    ['approval with a short requester', { kind: 'approved', groupId: G, nonce: 'n', requester: 'abc', expiresAt: 1 }, 'invalid-requester'],
  ] as const)('%s', async (_label, input, reason: TombstoneRejectReason) => {
    const s = store();
    const result: AddTombstoneResult = await s.add(input as unknown as NewTombstone);
    expect(result).toEqual({ outcome: 'rejected', reason });
    expect(await s.listForHandover(G)).toEqual([]);
  });
});

describe('lifetime: kept until expiresAt + 2 d', () => {
  it('is visible until expiresAt + 2 d and gone from that instant, even before prune runs', async () => {
    const s = store();
    const expiresAt = clock + 1000;
    await s.add(del('n1', expiresAt));
    await s.add(deny('n2', R1, expiresAt));
    clock = expiresAt + TOMBSTONE_RETENTION_MS - 1;
    expect(await s.isDeleted(G, 'n1')).toBe(true);
    expect(await s.listForHandover(G)).toHaveLength(2);
    clock = expiresAt + TOMBSTONE_RETENTION_MS;
    expect(await s.isDeleted(G, 'n1')).toBe(false);
    expect(await s.isDenied(G, 'n2', R1)).toBe(false);
    expect(await s.listForHandover(G)).toEqual([]);
  });

  it('retention is exactly 2 days past expiresAt; the unknown-record window is 24 h', () => {
    expect(TOMBSTONE_RETENTION_MS).toBe(2 * DAY_MS);
    expect(UNKNOWN_LINK_WINDOW_MS).toBe(DAY_MS);
    expect(tombstoneLapsesAt({ expiresAt: 1000 })).toBe(1000 + 2 * DAY_MS);
  });

  it('an unknown link record uses receivedAt + 24 h as the basis, so it lives until receivedAt + 24 h + 2 d', async () => {
    const s = store();
    const receivedAt = clock;
    const basis = tombstoneExpiryBasis(undefined, receivedAt);
    expect(basis).toBe(receivedAt + DAY_MS);
    expect(tombstoneExpiryBasis({ expiresAt: 42 }, receivedAt)).toBe(42);
    await s.add(del('n1', basis));
    clock = receivedAt + DAY_MS + 2 * DAY_MS - 1;
    expect(await s.isDeleted(G, 'n1')).toBe(true);
    clock = receivedAt + DAY_MS + 2 * DAY_MS;
    expect(await s.isDeleted(G, 'n1')).toBe(false);
  });

  it('a tombstone that has already lapsed is not stored', async () => {
    const s = store();
    clock = 10 * DAY_MS; // late enough that `expiresAt` stays non-negative
    expect(await s.add(del('n1', clock - TOMBSTONE_RETENTION_MS))).toEqual({ outcome: 'expired' });
    expect(await s.add(del('n1', clock - TOMBSTONE_RETENTION_MS + 1))).toMatchObject({ outcome: 'added' });
  });

  it('add clamps a far-future expiresAt to now + 24 h (it lapses at now + 24 h + 2 d)', async () => {
    const s = store();
    expect(await s.add(del('n1', Number.MAX_SAFE_INTEGER))).toMatchObject({ outcome: 'added' });
    expect((await s.listForHandover(G))[0].expiresAt).toBe(clock + DAY_MS);
    expect(await s.add(del('n2', 500 + clock))).toMatchObject({ outcome: 'added' });
    expect((await s.listForHandover(G)).find((t) => t.nonce === 'n2')?.expiresAt).toBe(clock + 500);
    clock += DAY_MS + TOMBSTONE_RETENTION_MS;
    expect(await s.isDeleted(G, 'n1')).toBe(false);
  });

  it.each([-1, Number.NaN, Infinity, -Infinity])('add rejects a negative or non-finite expiresAt (%s) without throwing', async (bad) => {
    const s = store();
    expect(await s.add(del('n1', bad))).toEqual({ outcome: 'rejected', reason: 'invalid-expiry' });
    expect(await s.listForHandover(G)).toEqual([]);
  });

  it('500 far-future entries are clamped, so a later-arriving entry with a later basis still gets a slot', async () => {
    const s = store();
    for (let i = 0; i < MAX_TOMBSTONES_PER_GROUP; i++) await s.add(del(nonce(i), Number.MAX_SAFE_INTEGER - i));
    clock += 1000; // later arrival: its clamped basis is later than every earlier clamp
    expect(await s.add(del('honest', clock + DAY_MS))).toMatchObject({ outcome: 'added', evictedTombstones: 1 });
    expect(await s.isDeleted(G, 'honest')).toBe(true);
    expect(await s.listForHandover(G)).toHaveLength(MAX_TOMBSTONES_PER_GROUP);
  }, 60_000);

  // Accepted behaviour (Decider 2026-12-02; spec.md "Privacy Acknowledgements"): the clamp bounds lifetime, it does not
  // stop a current admin (trusted, AC-SEC-1) from filling the cap with fresh entries. Tombstones guard against relays,
  // replays and non-admins, not against a current admin.
  it('accepted behaviour (spec.md Privacy Acknowledgements): a cap filled with clamped far-future entries evicts a later honest tombstone with an earlier expiresAt', async () => {
    const s = store(A, { maxPerGroup: 3 });
    for (let i = 0; i < 3; i++) await s.add(del(nonce(i), Number.MAX_SAFE_INTEGER - i)); // all clamp to now + 24 h
    expect(await s.add(del('honest', clock + 1000))).toEqual({ outcome: 'evicted', evictedTombstones: 1, evictedStubs: 0 });
    expect(await s.isDeleted(G, 'honest')).toBe(false);
    expect(await s.isDenied(G, 'honest', R1)).toBe(false);
    expect(await s.add(deny('honest', R1, clock + 1000))).toMatchObject({ outcome: 'evicted' });
    expect(await s.isDenied(G, 'honest', R1)).toBe(false);
  });

  it('accepted behaviour (spec.md Privacy Acknowledgements): a pre-existing honest tombstone is evicted by such a flood', async () => {
    const s = store(A, { maxPerGroup: 3 });
    await s.add(deny('honest', R1, clock + 1000));
    expect(await s.isDenied(G, 'honest', R1)).toBe(true);
    for (let i = 0; i < 3; i++) await s.add(del(nonce(i), Number.MAX_SAFE_INTEGER - i));
    expect(await s.isDenied(G, 'honest', R1)).toBe(false);
    expect(await s.listForHandover(G)).toHaveLength(3);
  });

  it('reports self-eviction: an incoming entry that is itself the oldest-expiring at the cap is not stored and not "added"', async () => {
    const s = store(A, { maxPerGroup: 2 });
    await s.add(del('a', clock + 5000));
    await s.add(del('b', clock + 6000));
    expect(await s.add(del('early', clock + 1000))).toEqual({ outcome: 'evicted', evictedTombstones: 1, evictedStubs: 0 });
    expect(await s.isDeleted(G, 'early')).toBe(false);
    expect((await s.listForHandover(G)).map((t) => t.nonce)).toEqual(['a', 'b']);
  });

  it('removeApproval removes only the approval of that requester and resolves whether one existed', async () => {
    const s = store();
    await s.add(approve('n1', R1, clock + 1000));
    await s.add(deny('n1', R1, clock + 1000));
    await s.add(del('n1', clock + 1000));
    await s.add(approve('n1', R2, clock + 1000));
    expect(await s.removeApproval(G, 'n1', R1.toUpperCase())).toBe(true);
    expect(await s.isApproved(G, 'n1', R1)).toBe(false);
    expect(await s.isApproved(G, 'n1', R2)).toBe(true);
    expect(await s.isDenied(G, 'n1', R1)).toBe(true);
    expect(await s.isDeleted(G, 'n1')).toBe(true);
    expect(await s.removeApproval(G, 'n1', R1)).toBe(false);
    expect(await s.removeApproval(G2, 'n1', R2)).toBe(false);
    expect(await s.isApproved(G, 'n1', R2)).toBe(true);
  });

  it('removeApproval reports only live entries and drops lapsed ones in the same write', async () => {
    const s = store();
    await s.add(approve('n1', R1, clock + 10));
    await s.add(del('n2', clock + 10));
    await s.add(approve('n3', R2, clock + DAY_MS));
    clock += 10 + TOMBSTONE_RETENTION_MS; // n1's approval and n2's deletion lapse; n3 lives
    expect(await s.removeApproval(G, 'n1', R1)).toBe(false);
    expect((await createIdbTombstonePort(A).read(G)).map((t) => t.nonce)).toEqual(['n3']); // lapsed rows physically gone
    expect(await s.removeApproval(G, 'n3', R2)).toBe(true);
    expect(await createIdbTombstonePort(A).groups()).toEqual([]);
  });

  it('enforceCap evicts the oldest-expiring stubs/tombstones down to the cap without inserting anything', async () => {
    const t0 = clock;
    const s = store(A, { maxPerGroup: 2 });
    await s.add(del('t1', t0 + 3000));
    await s.add(del('t2', t0 + 4000));
    expect(await s.enforceCap(G)).toEqual({ evictedTombstones: 0, evictedStubs: 0 });
    await insertExpiredStubIfAbsent(buildExpiredStub({ nonce: 'stub-x', groupId: G, createdAt: t0 - DAY_MS, expiresAt: t0 + 1000 }));
    await insertExpiredStubIfAbsent(buildExpiredStub({ nonce: 'stub-y', groupId: G, createdAt: t0 - DAY_MS, expiresAt: t0 + 3500 }));
    expect(await s.enforceCap(G)).toEqual({ evictedTombstones: 1, evictedStubs: 1 });
    expect(await getInviteLink('stub-x')).toBeUndefined();
    expect(await getInviteLink('stub-y')).toBeDefined();
    expect((await s.listForHandover(G)).map((t) => t.nonce)).toEqual(['t2']);
    expect(await s.enforceCap(G)).toEqual({ evictedTombstones: 0, evictedStubs: 0 });
  });

  it('prune removes every lapsed tombstone across groups, keeps live ones and drops emptied documents', async () => {
    const s = store();
    await s.add(del('old', clock + 10));
    await s.add(deny('old2', R1, clock + 10, G2));
    await s.add(del('live', clock + DAY_MS));
    await s.add(approve('live2', R2, clock + DAY_MS, G2));
    clock += 10 + TOMBSTONE_RETENTION_MS;
    expect(await s.prune()).toEqual({ tombstones: 2, stubs: 0 });
    expect((await s.listForHandover(G)).map((t) => t.nonce)).toEqual(['live']);
    expect((await s.listForHandover(G2)).map((t) => t.nonce)).toEqual(['live2']);
    expect(await createIdbTombstonePort(A).groups()).toEqual([G, G2]);
    clock += DAY_MS;
    expect(await s.prune()).toEqual({ tombstones: 2, stubs: 0 });
    expect(await createIdbTombstonePort(A).groups()).toEqual([]); // the emptied documents are deleted, not left as {}
  });

  it('prune also drops lapsed expired-record stubs, through the link store, and nothing else there', async () => {
    const s = store();
    const t0 = clock;
    await insertExpiredStubIfAbsent(buildExpiredStub({ nonce: 'stub-old', groupId: G, createdAt: t0 - DAY_MS, expiresAt: t0 }));
    await insertExpiredStubIfAbsent(buildExpiredStub({ nonce: 'stub-young', groupId: G, createdAt: t0, expiresAt: t0 + DAY_MS }));
    await saveInviteLink(buildNewInviteLink({ nonce: 'live-old', groupId: G, createdAt: t0 - 10 * DAY_MS, privateKey: 'cd'.repeat(32), relays: ['wss://r'] }));
    clock = t0 + TOMBSTONE_RETENTION_MS; // stub-old lapses exactly now
    expect((await s.prune()).stubs).toBe(1);
    expect(await getInviteLink('stub-old')).toBeUndefined();
    expect(await getInviteLink('stub-young')).toBeDefined();
    expect(await getInviteLink('live-old')).toBeDefined(); // an old LIVE record is never the tombstone store's to prune
  });
});

describe('the link-records port', () => {
  it('the default binds the exported link-records functions; an injected port is what the cap and prune use', async () => {
    expect(typeof linkRecordStubPort.list).toBe('function');
    const calls: string[] = [];
    const fake: ExpiredStubPort = {
      list: async (groupId) => { calls.push(`list:${groupId}`); return [{ nonce: 'x', groupId, expiresAt: clock + 1 }]; },
      remove: async (n) => { calls.push(`remove:${n}`); return true; },
      pruneExpired: async (at) => { calls.push(`prune:${at}`); return 7; },
    };
    const s = store(A, { stubs: fake, maxPerGroup: 1 });
    expect(await s.add(del('t1', clock + 1000))).toEqual({ outcome: 'added', evictedTombstones: 0, evictedStubs: 1 });
    expect(await s.prune()).toEqual({ tombstones: 0, stubs: 7 });
    expect(calls).toEqual([`list:${G}`, 'remove:x', `prune:${clock}`]);
  });
});

describe('idempotent, commutative merge', () => {
  it('re-adding the same key is unchanged; a longer lifetime wins, a shorter one is ignored', async () => {
    const s = store();
    expect(await s.add(del('n1', clock + 100))).toMatchObject({ outcome: 'added' });
    expect(await s.add(del('n1', clock + 100))).toMatchObject({ outcome: 'unchanged' });
    expect(await s.add(del('n1', clock + 50))).toMatchObject({ outcome: 'unchanged' });
    expect(await s.add(del('n1', clock + 200))).toMatchObject({ outcome: 'merged' });
    expect(await s.listForHandover(G)).toEqual([{ kind: 'deleted', groupId: G, nonce: 'n1', expiresAt: clock + 200 }]);
  });

  it('property: any order and any repetition of the same inserts yields the identical tombstone set', async () => {
    const entry = fc.record({
      kind: fc.constantFrom('deleted', 'denied', 'approved' as const),
      group: fc.constantFrom(G, G2),
      n: fc.integer({ min: 0, max: 3 }),
      who: fc.constantFrom(R1, R2),
      life: fc.integer({ min: 1, max: 5 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(entry, { maxLength: 12 }), fc.array(fc.nat(), { maxLength: 12 }), async (entries, order) => {
        const adds = entries.map((e) => ({ kind: e.kind, groupId: e.group, nonce: nonce(e.n), requester: e.who, expiresAt: clock + e.life * 1000 }) as NewTombstone);
        const snapshot = async (s: ReturnType<typeof store>) => [...(await s.listForHandover(G)), ...(await s.listForHandover(G2))];

        await clearAllTombstones();
        const forward = store();
        for (const a of adds) await forward.add(a);
        const expected = await snapshot(forward);

        await clearAllTombstones();
        const shuffled = adds.map((a, i) => ({ a, k: order[i] ?? 0 })).sort((x, y) => x.k - y.k).map((x) => x.a).reverse();
        const reordered = store();
        for (const a of [...shuffled, ...adds]) await reordered.add(a); // reordered AND repeated
        expect(await snapshot(reordered)).toEqual(expected);
      }),
      { numRuns: 30 },
    );
  });
});

describe('merge keeps max(expiresAt) (reference model)', () => {
  it('example: the stored expiry is the larger of two, whichever order they arrive in', async () => {
    for (const order of [[100, 900], [900, 100]]) {
      await clearAllTombstones();
      const s = store();
      for (const life of order) await s.add(deny('n1', R1, clock + life));
      expect(await s.listForHandover(G)).toEqual([{ kind: 'denied', groupId: G, nonce: 'n1', requester: R1, expiresAt: clock + 900 }]);
    }
  });

  it('property: every key ends with the maximum expiresAt ever offered for it (a min or last-wins merge fails)', async () => {
    const entry = fc.record({
      kind: fc.constantFrom('deleted', 'denied', 'approved' as const),
      n: fc.integer({ min: 0, max: 2 }),
      who: fc.constantFrom(R1, R2),
      life: fc.integer({ min: 1, max: 50 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(entry, { minLength: 1, maxLength: 15 }), async (entries) => {
        await clearAllTombstones();
        const s = store();
        const model = new Map<string, NewTombstone & { requester?: string }>();
        for (const e of entries) {
          const add = { kind: e.kind, groupId: G, nonce: nonce(e.n), ...(e.kind === 'deleted' ? {} : { requester: e.who }), expiresAt: clock + e.life * 1000 } as NewTombstone;
          await s.add(add);
          const key = `${add.kind}|${add.nonce}|${add.requester ?? ''}`;
          const prior = model.get(key);
          model.set(key, prior && prior.expiresAt >= add.expiresAt ? prior : add);
        }
        const actual = new Map((await s.listForHandover(G)).map((t) => [`${t.kind}|${t.nonce}|${t.requester ?? ''}`, t.expiresAt]));
        expect(actual.size).toBe(model.size);
        for (const [key, t] of model) expect(actual.get(key)).toBe(t.expiresAt);
      }),
      { numRuns: 40 },
    );
  });
});

describe('invalid input resolves, never rejects (AC-SEC-5)', () => {
  const bad = [undefined, null, 42, {}, ['g']] as unknown as string[];

  it('read methods resolve false / [] for a non-string groupId', async () => {
    const s = store();
    await s.add(del('n1', clock + DAY_MS));
    for (const g of bad) {
      expect(await s.has(g, 'n1')).toBe(false);
      expect(await s.has(g, 'n1', R1)).toBe(false);
      expect(await s.isDeleted(g, 'n1')).toBe(false);
      expect(await s.isDenied(g, 'n1', R1)).toBe(false);
      expect(await s.isApproved(g, 'n1', R1)).toBe(false);
      expect(await s.listForHandover(g)).toEqual([]);
    }
    expect(await s.isDeleted(G, 'n1')).toBe(true); // the valid state is untouched
  });

  it('read methods tolerate a non-string nonce or requester', async () => {
    const s = store();
    await s.add(deny('n1', R1, clock + DAY_MS));
    expect(await s.has(G, undefined as never, undefined)).toBe(false);
    expect(await s.isDenied(G, 'n1', undefined as never)).toBe(false);
    expect(await s.isApproved(G, null as never, null as never)).toBe(false);
  });

  it('mutators resolve a no-op for a non-string groupId', async () => {
    const s = store();
    await s.add(approve('n1', R1, clock + DAY_MS));
    for (const g of bad) {
      expect(await s.removeApproval(g, 'n1', R1)).toBe(false);
      expect(await s.enforceCap(g)).toEqual({ evictedTombstones: 0, evictedStubs: 0 });
      expect(await s.add({ kind: 'deleted', groupId: g, nonce: 'n1', expiresAt: clock + DAY_MS })).toEqual({ outcome: 'rejected', reason: 'invalid-group' });
    }
    expect(await s.isApproved(G, 'n1', R1)).toBe(true);
  });
});

describe('cap: MAX_TOMBSTONES_PER_GROUP, oldest-expiring evicted first', () => {
  it('the default cap is 500', () => {
    expect(MAX_TOMBSTONES_PER_GROUP).toBe(500);
  });

  it('keeps the latest-expiring entries and evicts the oldest-expiring, regardless of insertion order', async () => {
    const s = store(A, { maxPerGroup: 5 });
    for (const life of [8, 3, 6, 1, 7, 2, 5, 4]) await s.add(del(nonce(life), clock + life * 1000));
    expect((await s.listForHandover(G)).map((t) => t.nonce).sort()).toEqual([4, 5, 6, 7, 8].map(nonce).sort());
  });

  it('another group is unaffected by a group at its cap', async () => {
    const s = store(A, { maxPerGroup: 3 });
    for (let i = 1; i <= 3; i++) await s.add(del(nonce(i), clock + i * 1000, G2));
    for (let i = 1; i <= 9; i++) await s.add(del(nonce(i), clock + i * 1000, G));
    expect(await s.listForHandover(G2)).toHaveLength(3);
    expect(await s.listForHandover(G)).toHaveLength(3);
  });

  it('the production default (500) is the cap that is enforced', async () => {
    const s = store();
    for (let i = 0; i <= MAX_TOMBSTONES_PER_GROUP; i++) await s.add(del(nonce(i), clock + (i + 1) * 1000));
    const kept = await s.listForHandover(G);
    expect(kept).toHaveLength(MAX_TOMBSTONES_PER_GROUP);
    expect(kept.some((t) => t.nonce === nonce(0))).toBe(false); // the oldest-expiring one is the one evicted
    expect(kept.some((t) => t.nonce === nonce(MAX_TOMBSTONES_PER_GROUP))).toBe(true);
  }, 60_000);

  it('expired-record stubs count toward the cap and are evicted (oldest-expiring first) through the link store', async () => {
    const t0 = clock;
    for (const [n, life] of [['stub-a', 1], ['stub-b', 2], ['stub-c', 9]] as const) {
      await insertExpiredStubIfAbsent(buildExpiredStub({ nonce: n, groupId: G, createdAt: t0 - DAY_MS, expiresAt: t0 + life * 1000 }));
    }
    const s = store(A, { maxPerGroup: 5 });
    await s.add(del('t1', t0 + 3000));
    await s.add(del('t2', t0 + 4000));
    expect(await getInviteLink('stub-a')).toBeDefined(); // 5 entries: at the cap, nothing evicted yet
    expect(await s.add(del('t3', t0 + 5000))).toEqual({ outcome: 'added', evictedTombstones: 0, evictedStubs: 1 });
    expect(await getInviteLink('stub-a')).toBeUndefined(); // oldest-expiring of ALL six entries
    expect(await getInviteLink('stub-b')).toBeDefined();
    expect(await s.add(del('t4', t0 + 6000))).toEqual({ outcome: 'added', evictedTombstones: 0, evictedStubs: 1 });
    expect(await getInviteLink('stub-b')).toBeUndefined();
    expect(await getInviteLink('stub-c')).toBeDefined(); // expires after t1..t4, so it outlives them
    expect(await s.listForHandover(G)).toHaveLength(4);
    expect(await s.add(del('t5', t0 + 7000))).toEqual({ outcome: 'added', evictedTombstones: 1, evictedStubs: 0 });
    expect((await s.listForHandover(G)).map((t) => t.nonce).sort()).toEqual(['t2', 't3', 't4', 't5']);
  });

  it('stubs of another group never count toward, or get evicted by, this group', async () => {
    const t0 = clock;
    await insertExpiredStubIfAbsent(buildExpiredStub({ nonce: 'other-stub', groupId: G2, createdAt: t0 - DAY_MS, expiresAt: t0 + 1 }));
    const s = store(A, { maxPerGroup: 2 });
    for (let i = 1; i <= 4; i++) await s.add(del(nonce(i), t0 + i * 1000));
    expect(await getInviteLink('other-stub')).toBeDefined();
    expect(await s.listForHandover(G)).toHaveLength(2);
  });

  it('never evicts a live link record to make room, even one expiring before every tombstone', async () => {
    const t0 = clock;
    await saveInviteLink(buildNewInviteLink({ nonce: 'live-1', groupId: G, createdAt: t0 - DAY_MS + 1, privateKey: 'cd'.repeat(32), relays: ['wss://r'] }));
    const s = store(A, { maxPerGroup: 2 });
    for (let i = 1; i <= 6; i++) await s.add(del(nonce(i), t0 + i * 1000));
    expect(await getInviteLink('live-1')).toMatchObject({ nonce: 'live-1', privateKey: 'cd'.repeat(32) });
    expect(await s.listForHandover(G)).toHaveLength(2);
  });

  it('a lapsed stub no longer counts toward the cap', async () => {
    const t0 = clock;
    await insertExpiredStubIfAbsent(buildExpiredStub({ nonce: 'lapsed', groupId: G, createdAt: t0 - 5 * DAY_MS, expiresAt: t0 - 3 * DAY_MS }));
    const s = store(A, { maxPerGroup: 1 });
    expect(await s.add(del('t1', t0 + 1000))).toEqual({ outcome: 'added', evictedTombstones: 0, evictedStubs: 0 });
    expect(await getInviteLink('lapsed')).toBeDefined(); // not evicted: pruning it is `prune`'s job
  });
});

describe('persistence and scoping', () => {
  it('survives a reload (fresh module instances over the same IndexedDB) and is account-scoped', async () => {
    await store(A).add(deny('n1', R1, clock + DAY_MS));
    vi.resetModules();
    const port = await import('@/src/lib/marmot/linkAdmission/tombstoneIdbPort');
    const mod = await import('@/src/lib/marmot/linkAdmission/tombstoneStore');
    const reloaded = mod.createTombstoneStore({ port: port.createIdbTombstonePort(A), now });
    expect(await reloaded.isDenied(G, 'n1', R1)).toBe(true);
    const other = mod.createTombstoneStore({ port: port.createIdbTombstonePort(B), now });
    expect(await other.isDenied(G, 'n1', R1)).toBe(false);
    expect(await other.listForHandover(G)).toEqual([]);
  });

  it('wipe helpers: one group, one account, everything', async () => {
    for (const account of [A, B]) {
      await store(account).add(del('n1', clock + DAY_MS, G));
      await store(account).add(del('n1', clock + DAY_MS, G2));
    }
    await clearTombstonesForGroup(A, G);
    expect(await store(A).isDeleted(G, 'n1')).toBe(false);
    expect(await store(A).isDeleted(G2, 'n1')).toBe(true);
    expect(await store(B).isDeleted(G, 'n1')).toBe(true);
    await clearTombstonesForAccount(A);
    expect(await store(A).isDeleted(G2, 'n1')).toBe(false);
    expect(await store(B).isDeleted(G2, 'n1')).toBe(true);
    await clearAllTombstones();
    expect(await store(B).isDeleted(G2, 'n1')).toBe(false);
  });

  it('the production factory runs on the real clock (not a frozen one)', async () => {
    const real = createAccountTombstoneStore(A);
    const at = Date.now();
    expect(await real.add(del('real', at - TOMBSTONE_RETENTION_MS - 1))).toEqual({ outcome: 'expired' });
    expect(await real.add(del('real', at + DAY_MS))).toMatchObject({ outcome: 'added' });
    expect(await real.isDeleted(G, 'real')).toBe(true);
  });

  it('never writes to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const s = store(A, { maxPerGroup: 1 });
    await s.add(del('n1', clock + 1000));
    await s.add(del('n2', clock + 2000));
    await s.add({ kind: 'denied', groupId: G, nonce: 'x', expiresAt: 1 } as NewTombstone);
    await s.prune();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});


describe('isStored classifies every add outcome', () => {
  const EXPECTED: Record<AddTombstoneOutcome, boolean> = { added: true, merged: true, unchanged: true, evicted: false, rejected: false, expired: false };
  const sample = (outcome: AddTombstoneOutcome): AddTombstoneResult => {
    switch (outcome) {
      case 'added':
      case 'merged':
      case 'unchanged':
      case 'evicted':
        return { outcome, evictedTombstones: 0, evictedStubs: 0 };
      case 'expired':
        return { outcome };
      case 'rejected':
        return { outcome, reason: 'invalid-kind' };
    }
  };

  it.each(Object.keys(EXPECTED) as AddTombstoneOutcome[])('%s', (outcome) => {
    expect(isStored(sample(outcome))).toBe(EXPECTED[outcome]);
  });

  it('matches what add really returns', async () => {
    const s = store(A, { maxPerGroup: 2 });
    expect(isStored(await s.add(del('a', clock + 5000)))).toBe(true); // added
    expect(isStored(await s.add(del('a', clock + 6000)))).toBe(true); // merged
    expect(isStored(await s.add(del('a', clock + 6000)))).toBe(true); // unchanged
    await s.add(del('b', clock + 7000));
    expect(isStored(await s.add(del('early', clock + 1000)))).toBe(false); // evicted
    expect(isStored(await s.add({ ...del('x', 1), kind: 'bogus' as never }))).toBe(false); // rejected
    expect(isStored(await s.add(del('y', clock - TOMBSTONE_RETENTION_MS)))).toBe(false); // expired
  });
});

describe('expiry does not depend on the account (whole-store prune)', () => {
  it('account A\'s lapsed tombstones are removed by a prune running as account B, B\'s live ones stay', async () => {
    await store(A).add(del('a-old', clock + 10));
    await store(A).add(del('a-live', clock + DAY_MS));
    await store(B).add(del('b-live', clock + DAY_MS));
    clock += 10 + TOMBSTONE_RETENTION_MS;
    expect(await store(B).prune()).toEqual({ tombstones: 1, stubs: 0 });
    expect((await createIdbTombstonePort(A).read(G)).map((t) => t.nonce)).toEqual(['a-live']);
    expect((await createIdbTombstonePort(B).read(G)).map((t) => t.nonce)).toEqual(['b-live']);
  });
});

describe('allowed(): an add in flight when the account is cleared does not commit', () => {
  it('evaluates inside the transaction: a clear-all racing the add wins, nothing is written', async () => {
    let open = true;
    const s = store(A, { allowed: () => open });
    expect(await s.add(del('n1', clock + DAY_MS))).toMatchObject({ outcome: 'added' });
    const racing = s.add(del('n2', clock + DAY_MS));
    const wipe = clearAllTombstones();
    open = false;
    expect(await racing).toEqual({ outcome: 'rejected', reason: 'not-allowed' });
    await wipe;
    expect(await createIdbTombstonePort(A).read(G)).toEqual([]);
    expect(await createIdbTombstonePort(A).groups()).toEqual([]);
  });
});
