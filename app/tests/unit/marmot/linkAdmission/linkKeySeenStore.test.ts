// @vitest-environment node
/**
 * The persisted per-link-key seen-set (AC-RECV-4) over real IndexedDB (fake-indexeddb): idempotent adds, the bound,
 * account scoping, the in-transaction `allowed()` refusal, and the prune rule "expiresAt more than 2 days past".
 */
import 'fake-indexeddb/auto';
import { createStore, entries } from 'idb-keyval';
import { beforeEach, describe, expect, it } from 'vitest';
import { DAY_MS } from '@/src/lib/marmot/inviteLinkStorage';
import {
  clearAllLinkKeySeen, clearLinkKeySeenForAccount, clearLinkKeySeenForGroup, createLinkKeySeenStore, MAX_SEEN_WRAPS_PER_LINK,
} from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const EXPIRES = 10 * DAY_MS;
/** Every row of the database, as `[key, value]` (reads the real store behind the port). */
const rows = () => entries(createStore('few-link-key-seen', 'seen'));

beforeEach(async () => { await clearAllLinkKeySeen(); });

describe('load / add', () => {
  it('remembers a wrap id across store instances (a reload), once, in order', async () => {
    await createLinkKeySeenStore(A).add('g', 'n', EXPIRES, 'w1');
    await createLinkKeySeenStore(A).add('g', 'n', EXPIRES, 'w2');
    await createLinkKeySeenStore(A).add('g', 'n', EXPIRES, 'w1');
    expect(await createLinkKeySeenStore(A).load('g', 'n')).toEqual(['w1', 'w2']);
    expect(await createLinkKeySeenStore(A).load('g', 'other')).toEqual([]);
  });

  it('is scoped per account (case-insensitive account), per group and per nonce', async () => {
    await createLinkKeySeenStore(A).add('g', 'n', EXPIRES, 'w1');
    expect(await createLinkKeySeenStore(A.toUpperCase()).load('g', 'n')).toEqual(['w1']);
    expect(await createLinkKeySeenStore(B).load('g', 'n')).toEqual([]);
    expect(await createLinkKeySeenStore(A).load('h', 'n')).toEqual([]);
  });

  it('is bounded: the oldest ids are evicted first', async () => {
    const store = createLinkKeySeenStore(A, { maxWraps: 3 });
    for (const id of ['w1', 'w2', 'w3', 'w4', 'w5']) await store.add('g', 'n', EXPIRES, id);
    expect(await store.load('g', 'n')).toEqual(['w3', 'w4', 'w5']);
    expect(MAX_SEEN_WRAPS_PER_LINK).toBe(5000);
  });

  it('an add writes O(1) rows: exactly the new wrap\'s two rows plus the link\'s meta row, however many wraps are remembered', async () => {
    const store = createLinkKeySeenStore(A);
    for (let i = 0; i < 200; i += 1) await store.add('g', 'n', EXPIRES, `w${i}`);
    expect((await rows()).length).toBe(2 * 200 + 1);
    // a repeated add (same expiry) stores nothing new
    await store.add('g', 'n', EXPIRES, 'w7');
    expect((await rows()).length).toBe(2 * 200 + 1);
    expect(await store.load('g', 'n')).toEqual(Array.from({ length: 200 }, (_, i) => `w${i}`));
  });

  it('eviction keeps the row count at the bound (two rows per wrap plus meta) and drops the oldest rows themselves', async () => {
    const store = createLinkKeySeenStore(A, { maxWraps: 4 });
    for (let i = 0; i < 20; i += 1) await store.add('g', 'n', EXPIRES, `w${i}`);
    expect((await rows()).length).toBe(2 * 4 + 1);
    expect(await store.load('g', 'n')).toEqual(['w16', 'w17', 'w18', 'w19']);
    // an evicted id is forgotten (it may be remembered again), a kept one is not duplicated
    await store.add('g', 'n', EXPIRES, 'w19');
    await store.add('g', 'n', EXPIRES, 'w0');
    expect(await store.load('g', 'n')).toEqual(['w17', 'w18', 'w19', 'w0']);
  });

  it('a new expiresAt on a remembered wrap updates the prune basis only', async () => {
    const store = createLinkKeySeenStore(A);
    await store.add('g', 'n', EXPIRES, 'w1');
    await store.add('g', 'n', EXPIRES + 5 * DAY_MS, 'w1');
    expect(await store.load('g', 'n')).toEqual(['w1']);
    expect(await store.pruneAll(EXPIRES + 3 * DAY_MS)).toBe(0);
  });

  it('refuses a write that is not allowed AT TRANSACTION TIME and stores nothing', async () => {
    let allowed = true;
    const store = createLinkKeySeenStore(A, { allowed: () => allowed });
    expect(await store.add('g', 'n', EXPIRES, 'w1')).toBe(true);
    allowed = false;
    expect(await store.add('g', 'n', EXPIRES, 'w2')).toBe(false);
    allowed = true;
    expect(await store.load('g', 'n')).toEqual(['w1']);
  });

  it('remove drops one link\'s document only', async () => {
    const store = createLinkKeySeenStore(A);
    await store.add('g', 'n1', EXPIRES, 'w1');
    await store.add('g', 'n2', EXPIRES, 'w2');
    await store.remove('g', 'n1');
    expect(await store.load('g', 'n1')).toEqual([]);
    expect(await store.load('g', 'n2')).toEqual(['w2']);
  });
});

describe('prune (AC-RECV-4: gone once expiresAt is more than 2 days past)', () => {
  it('removes every row of an expired link (not just a meta row) and leaves a live neighbour link untouched', async () => {
    const store = createLinkKeySeenStore(A);
    for (const id of ['w1', 'w2', 'w3']) await store.add('g', 'n', EXPIRES, id);
    for (const id of ['x1', 'x2']) await store.add('g', 'n2', EXPIRES + 9 * DAY_MS, id);
    expect(await store.pruneAll(EXPIRES + 2 * DAY_MS)).toBe(1);
    expect((await rows()).length).toBe(2 * 2 + 1);
    expect(await store.load('g', 'n2')).toEqual(['x1', 'x2']);
  });

  it('keeps a document up to and including the boundary and deletes it after, for every account', async () => {
    await createLinkKeySeenStore(A).add('g', 'n', EXPIRES, 'w1');
    await createLinkKeySeenStore(B).add('g', 'm', EXPIRES, 'w2');
    await createLinkKeySeenStore(A).add('g', 'live', EXPIRES + 5 * DAY_MS, 'w3');
    const boundary = EXPIRES + 2 * DAY_MS;
    expect(await createLinkKeySeenStore(A).pruneAll(boundary - 1)).toBe(0);
    expect(await createLinkKeySeenStore(A).load('g', 'n')).toEqual(['w1']);
    expect(await createLinkKeySeenStore(A).pruneAll(boundary)).toBe(2);
    expect(await createLinkKeySeenStore(A).load('g', 'n')).toEqual([]);
    expect(await createLinkKeySeenStore(B).load('g', 'm')).toEqual([]);
    expect(await createLinkKeySeenStore(A).load('g', 'live')).toEqual(['w3']);
  });
});

describe('wipe sites', () => {
  async function seed() {
    for (const account of [A, B]) for (const group of ['g1', 'g2']) await createLinkKeySeenStore(account).add(group, 'n', EXPIRES, `w-${group}`);
  }
  const counts = async () => [
    (await createLinkKeySeenStore(A).load('g1', 'n')).length, (await createLinkKeySeenStore(A).load('g2', 'n')).length,
    (await createLinkKeySeenStore(B).load('g1', 'n')).length, (await createLinkKeySeenStore(B).load('g2', 'n')).length,
  ];

  it('per group: only that group of that account', async () => {
    await seed();
    await clearLinkKeySeenForGroup(A, 'g1');
    expect(await counts()).toEqual([0, 1, 1, 1]);
  });
  it('per account: every group of that account', async () => {
    await seed();
    await clearLinkKeySeenForAccount(A);
    expect(await counts()).toEqual([0, 0, 1, 1]);
  });
  it('everything', async () => {
    await seed();
    await clearAllLinkKeySeen();
    expect(await counts()).toEqual([0, 0, 0, 0]);
  });
});
