/**
 * S9 parking store (AC-SEC-5): per-account and per-author quotas, oldest-of-author eviction, 24 h TTL, and the
 * store-level proof that a flood from one author cannot evict another author's parked `link-handover`.
 * Real IndexedDB (fake-indexeddb) through the production port; the clock is injected only to move time.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import type { AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import {
  MAX_PARKED_ADMIN_MESSAGES,
  MAX_PARKED_PER_AUTHOR,
  PARKED_TTL_MS,
  createAccountParkingStore,
  createParkingStore,
  type ParkInput,
  type ParkRejectReason,
  type ParkResult,
  type ParkingStore,
  type ParkingStoreDeps,
} from '@/src/lib/marmot/linkAdmission/parkingStore';
import { clearAllParked, clearParkedForAccount, clearParkedForGroup, createIdbParkingPort } from '@/src/lib/marmot/linkAdmission/parkingIdbPort';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const MEMBER = 'c1'.repeat(32);
const NONMEMBER = 'd2'.repeat(32);
const G = 'group-1';
const G2 = 'group-2';
const SECRET = '9e'.repeat(32);

let clock = 50_000_000;
const now = () => clock;
const store = (account = A, extra: Partial<ParkingStoreDeps> = {}): ParkingStore =>
  createParkingStore({ account, port: createIdbParkingPort(account), now, ...extra });

const handover = (groupId = G): AdminMessage => ({ type: 'link-handover', groupId, links: [], stubs: [], tombstones: [] });
const created = (groupId = G): AdminMessage => ({
  type: 'link-created',
  groupId,
  link: { nonce: 'n'.repeat(32), createdAt: 1, expiresAt: 2, privateKey: SECRET, relays: ['wss://r.example'], makerPubkey: MEMBER },
});
const input = (author: string, sourceId: string, groupId = G, message: AdminMessage = handover(groupId)): ParkInput => ({ author, groupId, message, sourceId });

beforeEach(async () => {
  clock = 50_000_000;
  await clearAllParked();
});

describe('limits', () => {
  it('are 200 per account, 20 per author, 24 h', () => {
    expect(MAX_PARKED_ADMIN_MESSAGES).toBe(200);
    expect(MAX_PARKED_PER_AUTHOR).toBe(20);
    expect(PARKED_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe('listForGroup prunes lapsed rows from disk', () => {
  it('a lapsed row is physically deleted by a listing, with no prune call', async () => {
    const s = store();
    await s.park(input(MEMBER, 'old', G, created()));
    clock += PARKED_TTL_MS - 1;
    await s.park(input(MEMBER, 'fresh', G2));
    clock += 1; // 'old' lapses now
    expect((await s.listForGroup(G2)).map((p) => p.sourceId)).toEqual(['fresh']);
    expect(await createIdbParkingPort(A).list()).toHaveLength(1); // 'old' (another group's row) is gone from disk
    expect(await s.prune()).toBe(0);
  });
});

describe('park / listForGroup / remove', () => {
  it('parks a message and lists it for its group only, with the author lowercased', async () => {
    const s = store();
    expect(await s.park(input(MEMBER.toUpperCase(), 'w1'))).toEqual({ outcome: 'parked', evicted: 0 });
    await s.park(input(MEMBER, 'w2', G2));
    const listed = await s.listForGroup(G);
    expect(listed).toEqual([{ author: MEMBER, receivedAt: clock, sourceId: 'w1', groupId: G, message: handover() }]);
    expect((await s.listForGroup(G2)).map((p) => p.sourceId)).toEqual(['w2']);
    expect(await s.listForGroup('unknown')).toEqual([]);
  });

  it('lists oldest receipt first', async () => {
    const s = store();
    for (const id of ['w3', 'w1', 'w2']) {
      await s.park(input(MEMBER, id));
      clock += 10;
    }
    expect((await s.listForGroup(G)).map((p) => p.sourceId)).toEqual(['w3', 'w1', 'w2']);
  });

  it('a redelivery of the same (author, sourceId) is a duplicate, not a second row; another author may reuse a sourceId', async () => {
    const s = store();
    await s.park(input(MEMBER, 'w1'));
    clock += 5;
    expect(await s.park(input(MEMBER, 'w1'))).toEqual({ outcome: 'duplicate' });
    expect(await s.park(input(NONMEMBER, 'w1'))).toMatchObject({ outcome: 'parked' });
    expect(await s.listForGroup(G)).toHaveLength(2);
  });

  it('remove releases exactly the given rows and tolerates absent ones', async () => {
    const s = store();
    await s.park(input(MEMBER, 'w1'));
    clock += 1;
    await s.park(input(MEMBER, 'w2'));
    const [first] = await s.listForGroup(G);
    await s.remove([first, { author: NONMEMBER, receivedAt: 1, sourceId: 'absent' }]);
    expect((await s.listForGroup(G)).map((p) => p.sourceId)).toEqual(['w2']);
  });

  it.each([
    ['author not hex', { ...input('xyz', 'w1') }, 'invalid-author'],
    ['empty group', { ...input(MEMBER, 'w1'), groupId: '' }, 'invalid-group'],
    ['empty source id', input(MEMBER, ''), 'invalid-source'],
    ['message for another group', { ...input(MEMBER, 'w1'), message: handover(G2) }, 'invalid-message'],
    ['message without a type', { ...input(MEMBER, 'w1'), message: { groupId: G } as unknown as AdminMessage }, 'invalid-message'],
    ['no message', { ...input(MEMBER, 'w1'), message: null as unknown as AdminMessage }, 'invalid-message'],
  ] as const)('%s resolves with a reason code and stores nothing', async (_label, bad, reason: ParkRejectReason) => {
    const s = store();
    const result: ParkResult = await s.park(bad as ParkInput);
    expect(result).toEqual({ outcome: 'rejected', reason });
    expect(await createIdbParkingPort(A).list()).toEqual([]);
  });
});

describe('per-author quota and oldest-of-author eviction', () => {
  it('holds at most 20 per author and evicts that author\'s oldest first', async () => {
    const s = store();
    for (let i = 0; i < 25; i++) {
      await s.park(input(MEMBER, `w${String(i).padStart(2, '0')}`));
      clock += 1;
    }
    const kept = (await s.listForGroup(G)).map((p) => p.sourceId);
    expect(kept).toHaveLength(MAX_PARKED_PER_AUTHOR);
    expect(kept[0]).toBe('w05'); // w00..w04 were the oldest five
    expect(kept[19]).toBe('w24');
  });

  it('reports the number evicted by a park', async () => {
    const s = store(A, { maxPerAuthor: 2 });
    await s.park(input(MEMBER, 'w1'));
    clock += 1;
    await s.park(input(MEMBER, 'w2'));
    clock += 1;
    expect(await s.park(input(MEMBER, 'w3'))).toEqual({ outcome: 'parked', evicted: 1 });
  });

  it('1 000 messages from a non-member do not evict a member\'s parked link-handover (AC-SEC-5)', async () => {
    const s = store();
    expect(await s.park(input(MEMBER, 'member-handover', G, handover()))).toMatchObject({ outcome: 'parked' });
    clock += 1;
    for (let i = 0; i < 1000; i++) {
      await s.park(input(NONMEMBER, `flood-${i}`));
      clock += 1;
    }
    const rows = await s.listForGroup(G);
    expect(rows.filter((p) => p.author === MEMBER).map((p) => p.sourceId)).toEqual(['member-handover']);
    expect(rows.filter((p) => p.author === NONMEMBER)).toHaveLength(MAX_PARKED_PER_AUTHOR);
    expect(rows).toHaveLength(MAX_PARKED_PER_AUTHOR + 1);
  }, 60_000);

  it('the flood is bounded per author even across several groups (the quota is per author, not per group)', async () => {
    const s = store();
    for (let i = 0; i < 60; i++) {
      await s.park(input(NONMEMBER, `f${i}`, i % 2 ? G : G2));
      clock += 1;
    }
    expect((await s.listForGroup(G)).length + (await s.listForGroup(G2)).length).toBe(MAX_PARKED_PER_AUTHOR);
  });
});

describe('per-account quota', () => {
  const author = (n: number) => n.toString(16).padStart(2, '0').repeat(32);

  it('holds at most 200 per account: 11 authors x 20 trims the heaviest, never above 20 per author', async () => {
    const s = store();
    for (let round = 0; round < 20; round++) {
      for (let a = 1; a <= 11; a++) {
        await s.park(input(author(a), `a${a}-r${round}`));
        clock += 1;
      }
    }
    const rows = await createIdbParkingPort(A).list();
    expect(rows).toHaveLength(MAX_PARKED_ADMIN_MESSAGES);
    const per = new Map<string, number>();
    for (const r of rows) per.set(r.author, (per.get(r.author) ?? 0) + 1);
    expect(Math.max(...per.values())).toBeLessThanOrEqual(MAX_PARKED_PER_AUTHOR);
    expect(per.size).toBe(11); // nobody was starved out entirely
    for (let a = 1; a <= 11; a++) expect(rows.some((r) => r.sourceId === `a${a}-r19`)).toBe(true); // every author's newest survives
  }, 60_000);

  it('at the account cap the heaviest author loses its oldest row, even when the sender already holds rows', async () => {
    const s = store(A, { maxPerAccount: 3 });
    await s.park(input(MEMBER, 'm1'));
    clock += 1;
    await s.park(input(MEMBER, 'm2'));
    clock += 1;
    await s.park(input(NONMEMBER, 'n1'));
    clock += 1;
    await s.park(input(NONMEMBER, 'n2'));
    const ids = (await s.listForGroup(G)).map((p) => p.sourceId).sort();
    expect(ids).toEqual(['m2', 'n1', 'n2']); // m1 (the heaviest author's oldest) went; the lighter sender keeps both rows
  });

  it('the sender is the victim only when it is itself the heaviest author or tied for it', async () => {
    const s = store(A, { maxPerAccount: 4 });
    await s.park(input(MEMBER, 'm1'));
    clock += 1;
    await s.park(input(NONMEMBER, 'n1'));
    clock += 1;
    await s.park(input(MEMBER, 'm2'));
    clock += 1;
    await s.park(input(NONMEMBER, 'n2'));
    clock += 1;
    // 2 v 2 tie; the sender is among the heaviest, and the deterministic tie-break is the oldest row overall (m1).
    await s.park(input(NONMEMBER, 'n3'));
    expect((await s.listForGroup(G)).map((p) => p.sourceId).sort()).toEqual(['m2', 'n1', 'n2', 'n3']);
    clock += 1;
    // NONMEMBER now holds 3 (heaviest) and sends again: it loses its own oldest.
    await s.park(input(NONMEMBER, 'n4'));
    expect((await s.listForGroup(G)).map((p) => p.sourceId).sort()).toEqual(['m2', 'n2', 'n3', 'n4']);
  });

  it('10 authors x 20 rows fill the account; an 11th author\'s 3-part handover is retained in full', async () => {
    const s = store();
    for (let round = 0; round < MAX_PARKED_PER_AUTHOR; round++) {
      for (let a = 1; a <= 10; a++) {
        await s.park(input(author(a), `a${a}-r${round}`));
        clock += 1;
      }
    }
    expect(await createIdbParkingPort(A).list()).toHaveLength(MAX_PARKED_ADMIN_MESSAGES);
    const newcomer = author(11);
    for (const part of ['h1', 'h2', 'h3']) {
      await s.park(input(newcomer, part, G, handover()));
      clock += 1;
    }
    const rows = await createIdbParkingPort(A).list();
    expect(rows).toHaveLength(MAX_PARKED_ADMIN_MESSAGES);
    expect(rows.filter((r) => r.author === newcomer).map((r) => r.sourceId).sort()).toEqual(['h1', 'h2', 'h3']);
  }, 60_000);

  it('a member\'s OLDEST parked handover survives 10 authors x 20 rows filling the account (victim is the heaviest author, not the oldest row overall)', async () => {
    const s = store();
    expect(await s.park(input(MEMBER, 'member-handover', G, handover()))).toEqual({ outcome: 'parked', evicted: 0 });
    clock += 1;
    for (let round = 0; round < MAX_PARKED_PER_AUTHOR; round++) {
      for (let a = 1; a <= 10; a++) {
        await s.park(input(author(a), `a${a}-r${round}`));
        clock += 1;
      }
    }
    const rows = await createIdbParkingPort(A).list();
    expect(rows).toHaveLength(MAX_PARKED_ADMIN_MESSAGES);
    // Without the heaviest-author rule the victim would be the oldest row overall: the member's handover.
    expect(rows.filter((r) => r.author === MEMBER).map((r) => r.sourceId)).toEqual(['member-handover']);
    const per = new Map<string, number>();
    for (const r of rows) per.set(r.author, (per.get(r.author) ?? 0) + 1);
    expect(Math.max(...[...per].filter(([k]) => k !== MEMBER).map(([, n]) => n))).toBeLessThanOrEqual(MAX_PARKED_PER_AUTHOR);
  }, 60_000);

  it('at the account cap a new author evicts the oldest row of the author holding the most', async () => {
    const s = store(A, { maxPerAccount: 3 });
    await s.park(input(MEMBER, 'm1'));
    clock += 1;
    await s.park(input(MEMBER, 'm2'));
    clock += 1;
    await s.park(input(NONMEMBER, 'n1'));
    clock += 1;
    expect(await s.park(input(A, 'a1'))).toEqual({ outcome: 'parked', evicted: 1 });
    expect((await s.listForGroup(G)).map((p) => p.sourceId).sort()).toEqual(['a1', 'm2', 'n1']);
  });

  it('property: whatever the arrival order, no author exceeds its quota and the account never exceeds its cap', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 0, max: 30 })), { maxLength: 40 }), async (arrivals) => {
        await clearAllParked();
        const s = store(A, { maxPerAccount: 6, maxPerAuthor: 3 });
        for (const [a, n] of arrivals) {
          await s.park(input(author(a), `m${n}`));
          clock += 1;
        }
        const rows = await createIdbParkingPort(A).list();
        expect(rows.length).toBeLessThanOrEqual(6);
        const per = new Map<string, number>();
        for (const r of rows) per.set(r.author, (per.get(r.author) ?? 0) + 1);
        for (const count of per.values()) expect(count).toBeLessThanOrEqual(3);
      }),
      { numRuns: 25 },
    );
  });
});

describe('invalid input resolves, never rejects (AC-SEC-5)', () => {
  it('remove tolerates malformed refs and still removes the valid ones', async () => {
    const s = store();
    await s.park(input(MEMBER, 'w1'));
    const [row] = await s.listForGroup(G);
    await expect(s.remove([{ author: undefined, receivedAt: 1, sourceId: 'x' }, null, { author: MEMBER, receivedAt: Number.NaN, sourceId: 'x' }, { author: MEMBER, receivedAt: 1, sourceId: 5 }] as never)).resolves.toBeUndefined();
    await expect(s.remove(undefined as never)).resolves.toBeUndefined();
    await expect(s.remove([])).resolves.toBeUndefined();
    expect(await s.listForGroup(G)).toHaveLength(1);
    await expect(s.remove([{ author: undefined, receivedAt: 1, sourceId: 'x' } as never, { author: row.author, receivedAt: row.receivedAt, sourceId: row.sourceId }])).resolves.toBeUndefined();
    expect(await s.listForGroup(G)).toEqual([]);
  });

  it('listForGroup resolves [] for a non-string groupId', async () => {
    const s = store();
    await s.park(input(MEMBER, 'w1'));
    for (const g of [undefined, null, 7, {}] as never[]) expect(await s.listForGroup(g)).toEqual([]);
  });
});

describe('24 h TTL from receipt', () => {
  it('a message is listed until receivedAt + 24 h and gone from that instant', async () => {
    const s = store();
    await s.park(input(MEMBER, 'w1'));
    clock += PARKED_TTL_MS - 1;
    expect(await s.listForGroup(G)).toHaveLength(1);
    clock += 1;
    expect(await s.listForGroup(G)).toEqual([]);
  });

  it('prune deletes exactly the expired rows and reports the count', async () => {
    const s = store();
    await s.park(input(MEMBER, 'old'));
    clock += PARKED_TTL_MS / 2;
    await s.park(input(NONMEMBER, 'young'));
    clock += PARKED_TTL_MS / 2; // old expires now, young has half its life left
    expect(await s.prune()).toBe(1);
    expect((await createIdbParkingPort(A).list()).map((r) => r.sourceId)).toEqual(['young']);
    expect(await s.prune()).toBe(0);
  });

  it('an expired row frees its quota slot on the next park', async () => {
    const s = store(A, { maxPerAuthor: 2, maxPerAccount: 2 });
    await s.park(input(MEMBER, 'w1'));
    await s.park(input(MEMBER, 'w2'));
    clock += PARKED_TTL_MS;
    expect(await s.park(input(NONMEMBER, 'n1'))).toEqual({ outcome: 'parked', evicted: 0 });
    expect((await createIdbParkingPort(A).list()).map((r) => r.sourceId)).toEqual(['n1']);
  });
});

describe('persistence and scoping', () => {
  it('survives a reload and is account-scoped', async () => {
    await store(A).park(input(MEMBER, 'w1'));
    vi.resetModules();
    const port = await import('@/src/lib/marmot/linkAdmission/parkingIdbPort');
    const mod = await import('@/src/lib/marmot/linkAdmission/parkingStore');
    const reloaded = mod.createParkingStore({ account: A, port: port.createIdbParkingPort(A), now });
    expect((await reloaded.listForGroup(G)).map((p) => p.sourceId)).toEqual(['w1']);
    const other = mod.createParkingStore({ account: B, port: port.createIdbParkingPort(B), now });
    expect(await other.listForGroup(G)).toEqual([]);
  });

  it('the per-account quota counts one account only', async () => {
    const s = store(A, { maxPerAccount: 1 });
    await store(B, { maxPerAccount: 1 }).park(input(MEMBER, 'b1'));
    expect(await s.park(input(MEMBER, 'a1'))).toEqual({ outcome: 'parked', evicted: 0 });
    expect(await store(B).listForGroup(G)).toHaveLength(1);
  });

  it('wipe helpers: one group, one account, everything', async () => {
    for (const account of [A, B]) {
      await store(account).park(input(MEMBER, 'w1', G));
      await store(account).park(input(MEMBER, 'w2', G2));
    }
    await clearParkedForGroup(A, G);
    expect(await store(A).listForGroup(G)).toEqual([]);
    expect(await store(A).listForGroup(G2)).toHaveLength(1);
    expect(await store(B).listForGroup(G)).toHaveLength(1);
    await clearParkedForAccount(A);
    expect(await store(A).listForGroup(G2)).toEqual([]);
    expect(await store(B).listForGroup(G2)).toHaveLength(1);
    await clearAllParked();
    expect(await store(B).listForGroup(G2)).toEqual([]);
  });

  it('the production factory runs on the real clock (not a frozen one)', async () => {
    const real = createAccountParkingStore(A);
    const before = Date.now();
    await real.park(input(MEMBER, 'real'));
    const [row] = await real.listForGroup(G);
    expect(row.receivedAt).toBeGreaterThanOrEqual(before);
    expect(row.receivedAt).toBeLessThanOrEqual(Date.now());
  });
});

describe('payload confidentiality (D-S1V)', () => {
  it('never writes to the console and returns no payload in any result, including a parked link-created with a private key', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const s = store(A, { maxPerAuthor: 1 });
    const results = [
      await s.park(input(MEMBER, 'w1', G, created())),
      await s.park(input(MEMBER, 'w1', G, created())),
      await s.park(input(MEMBER, 'w2', G, created())),
      await s.park({ ...input('bad', 'w3', G, created()) }),
    ];
    await s.prune();
    await s.remove([]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(JSON.stringify(results)).not.toContain(SECRET);
    vi.restoreAllMocks();
  });
});


describe('expiry does not depend on the account (whole-store prune)', () => {
  it('account A\'s lapsed rows are removed by a prune running as account B', async () => {
    const a = store(A);
    const b = store(B);
    await a.park(input(MEMBER, 'a-old'));
    clock += PARKED_TTL_MS / 2;
    await a.park(input(MEMBER, 'a-young'));
    await b.park(input(MEMBER, 'b-young'));
    clock += PARKED_TTL_MS / 2; // a-old lapses now
    expect(await b.prune()).toBe(1);
    expect((await createIdbParkingPort(A).list()).map((r) => r.sourceId)).toEqual(['a-young']);
    expect((await createIdbParkingPort(B).list()).map((r) => r.sourceId)).toEqual(['b-young']);
  });
});

describe('allowed(): a park in flight when the account is cleared does not commit', () => {
  it('evaluates inside the transaction: a clear-all racing the park wins, nothing is written', async () => {
    let open = true;
    const s = store(A, { allowed: () => open });
    expect(await s.park(input(MEMBER, 'w1'))).toMatchObject({ outcome: 'parked' });
    const racing = s.park(input(MEMBER, 'w2'));
    const wipe = clearAllParked();
    open = false; // the session closes while the park is still queued behind the transaction
    expect(await racing).toEqual({ outcome: 'rejected', reason: 'not-allowed' });
    await wipe;
    expect(await createIdbParkingPort(A).list()).toEqual([]);
  });

  it('a false predicate writes nothing, not even the lapsed-row cleanup', async () => {
    let open = true;
    const s = store(A, { allowed: () => open });
    await s.park(input(MEMBER, 'old'));
    clock += PARKED_TTL_MS;
    open = false;
    expect(await s.park(input(MEMBER, 'w2'))).toEqual({ outcome: 'rejected', reason: 'not-allowed' });
    expect(await createIdbParkingPort(A).list()).toHaveLength(1);
  });
});
