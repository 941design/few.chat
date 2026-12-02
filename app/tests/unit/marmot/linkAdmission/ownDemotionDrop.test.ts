// @vitest-environment node
/**
 * ownDemotionDrop.ts (S5, AC-HAND-4): what an account drops when it stops being an admin, and what it must NOT touch
 * (another local account's records and rows, tombstones, stubs), with injected ports. The real stores, the S3 subscription
 * close, the badge and the re-promotion are pinned in `ownDemotionDrop.session.test.ts` through the composition root.
 */
import { describe, expect, it } from 'vitest';
import type { InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { createOwnDemotionDrop } from '@/src/lib/marmot/linkAdmission/ownDemotionDrop';

const OWN = 'aa'.repeat(32);
const OTHER_ACCOUNT = 'cc'.repeat(32);
const GROUP = 'group-1';
const nonce = (n: number) => n.toString(16).padStart(32, '0');

function record(n: number, over: Partial<InviteLink> = {}): InviteLink {
  return { nonce: nonce(n), groupId: GROUP, ownerPubkey: OWN, createdAt: 1, expiresAt: 2, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: 'e1'.repeat(32), relays: ['wss://r.example'], makerPubkey: OWN, ...over };
}
const stubOf = (n: number, over: Partial<InviteLink> = {}): InviteLink => ({ ...record(n, over), privateKey: undefined, relays: undefined, expiredStub: true });

function harness(initial: InviteLink[], over: { admin?: boolean | undefined; rows?: Array<{ eventId: string; nonce: string }>; allowed?: () => boolean } = {}) {
  const store = new Map(initial.map((r) => [r.nonce, r]));
  const rows = new Map((over.rows ?? []).map((r) => [r.eventId, r]));
  const removed: string[] = [];
  const notified: string[] = [];
  const errors: Array<string | undefined> = [];
  const order: string[] = [];
  const chain: string[] = [];
  const state = { admin: 'admin' in over ? over.admin : false as boolean | undefined };
  const drop = createOwnDemotionDrop({
    ownPubkey: OWN,
    links: {
      loadGroup: async (groupId) => [...store.values()].filter((r) => r.groupId === groupId),
      get: async (n) => store.get(n),
      remove: async (n) => { order.push(`remove:${n}`); store.delete(n); removed.push(n); },
    },
    dropRows: async (groupId, shouldDrop) => {
      let count = 0;
      for (const [id, row] of [...rows]) {
        if (await shouldDrop(row.nonce)) { rows.delete(id); order.push(`row:${id}`); count += 1; }
      }
      void groupId;
      return count;
    },
    inbound: { runExclusive: async (job) => { chain.push('enter'); try { return await job(); } finally { chain.push('leave'); } } },
    notifyRemoved: (groupId, n) => { notified.push(`${groupId}/${n}`); },
    isActiveAdmin: () => state.admin,
    allowed: over.allowed ?? (() => true),
    onError: (error) => { errors.push((error as { code?: string }).code); },
  });
  return { drop, store, rows, removed, notified, errors, order, chain, state };
}

describe('what the drop removes (AC-HAND-4)', () => {
  it('removes the own live records and tells the receive path, in the inbound chain, rows BEFORE records', async () => {
    const h = harness([record(1), record(2)], { rows: [{ eventId: 'r1', nonce: nonce(1) }] });
    const result = await h.drop.drop(GROUP);
    expect(result).toEqual({ status: 'dropped', links: 2, rows: 1 });
    expect([...h.store.keys()]).toEqual([]);
    expect(h.notified).toEqual([`${GROUP}/${nonce(1)}`, `${GROUP}/${nonce(2)}`]);
    expect(h.chain).toEqual(['enter', 'leave']);
    expect(h.order).toEqual(['row:r1', `remove:${nonce(1)}`, `remove:${nonce(2)}`]);
  });

  it('KEEPS expired-record stubs (identity and dates only, like a tombstone) and drops no pending state for them being absent', async () => {
    const h = harness([record(1), stubOf(2)]);
    const result = await h.drop.drop(GROUP);
    expect(result.links).toBe(1);
    expect(h.store.has(nonce(2))).toBe(true);
    expect(h.notified).toEqual([`${GROUP}/${nonce(1)}`]);
  });

  it('drops a legacy keyless live record of the own account too (it is a link record of an admin who is none now)', async () => {
    const h = harness([record(1, { privateKey: undefined, relays: undefined })]);
    expect((await h.drop.drop(GROUP)).links).toBe(1);
  });

  it('touches ONLY the own account\'s records of THIS group (the stores are shared by every local account)', async () => {
    const h = harness([record(1), record(2, { ownerPubkey: OTHER_ACCOUNT }), record(3, { groupId: 'group-2' }), record(4, { ownerPubkey: undefined })]);
    const result = await h.drop.drop(GROUP);
    expect(result.links).toBe(1);
    expect([...h.store.keys()].sort()).toEqual([nonce(2), nonce(3), nonce(4)]);
  });

  it('rows: only those of the own links go; an ORPHAN row (no record of the nonce) and a row of ANOTHER local account\'s link stay', async () => {
    const h = harness([record(1), record(2, { ownerPubkey: OTHER_ACCOUNT }), stubOf(3)], {
      rows: [{ eventId: 'own', nonce: nonce(1) }, { eventId: 'foreign', nonce: nonce(2) }, { eventId: 'stubbed', nonce: nonce(3) }, { eventId: 'orphan', nonce: nonce(9) }],
    });
    const result = await h.drop.drop(GROUP);
    expect(result.rows).toBe(2);
    expect([...h.rows.keys()]).toEqual(['foreign', 'orphan']);
  });

  it('a record that changed hands between the listing and the removal is not removed', async () => {
    const removed: string[] = [];
    const listed = record(1);
    const racing = createOwnDemotionDrop({
      ownPubkey: OWN,
      // The listing sees the own record; by the time it is re-read another account owns it.
      links: { loadGroup: async () => [listed], get: async () => ({ ...listed, ownerPubkey: OTHER_ACCOUNT }), remove: async (n) => { removed.push(n); } },
      dropRows: async () => 0, inbound: { runExclusive: (job) => job() }, notifyRemoved: () => undefined, isActiveAdmin: () => false, allowed: () => true, onError: () => undefined,
    });
    expect(await racing.drop(GROUP)).toEqual({ status: 'dropped', links: 0, rows: 0 });
    expect(removed).toEqual([]);
  });
});

describe('when it must NOT drop (authority is the ACTIVE admin list)', () => {
  it('an account that is an active admin again keeps everything', async () => {
    const h = harness([record(1)], { admin: true, rows: [{ eventId: 'r1', nonce: nonce(1) }] });
    expect(await h.drop.drop(GROUP)).toEqual({ status: 'skipped', reason: 'still-admin', links: 0, rows: 0 });
    expect(h.store.size).toBe(1);
    expect(h.rows.size).toBe(1);
  });

  it('an unknown or unreadable group drops nothing (never "no admin" by default)', async () => {
    const h = harness([record(1)], { admin: undefined });
    expect(await h.drop.drop(GROUP)).toMatchObject({ status: 'skipped', reason: 'group-unknown' });
    expect(h.store.size).toBe(1);
  });

  it('the admin check is made INSIDE the inbound chain, right before the work', async () => {
    const h = harness([record(1)]);
    // A promotion that lands while the job waits for the chain: the check sees the state at run time.
    let seenInside = false;
    const drop = createOwnDemotionDrop({
      ownPubkey: OWN,
      links: { loadGroup: async () => [record(1)], get: async () => record(1), remove: async () => undefined },
      dropRows: async () => 0,
      inbound: { runExclusive: async (job) => { h.state.admin = true; return job(); } },
      notifyRemoved: () => undefined,
      isActiveAdmin: () => { seenInside = true; return h.state.admin; },
      allowed: () => true,
      onError: () => undefined,
    });
    expect(await drop.drop(GROUP)).toMatchObject({ status: 'skipped', reason: 'still-admin' });
    expect(seenInside).toBe(true);
  });

  it('a session that is no longer writable drops nothing', async () => {
    const h = harness([record(1)], { allowed: () => false });
    expect(await h.drop.drop(GROUP)).toMatchObject({ status: 'skipped', reason: 'not-allowed' });
    expect(h.store.size).toBe(1);
  });
});

describe('failure handling', () => {
  it('a failing store is reported by reason code and never rejects; the rows-first order leaves the records for the next reconciliation', async () => {
    const h = harness([record(1)], { rows: [{ eventId: 'r1', nonce: nonce(1) }] });
    const failing = createOwnDemotionDrop({
      ownPubkey: OWN,
      links: { loadGroup: async () => [record(1)], get: async () => record(1), remove: async () => { throw new Error('idb gone'); } },
      dropRows: async () => { h.rows.clear(); return 1; },
      inbound: { runExclusive: (job) => job() }, notifyRemoved: () => undefined, isActiveAdmin: () => false, allowed: () => true, onError: (e) => { h.errors.push((e as { code?: string }).code); },
    });
    await expect(failing.drop(GROUP)).resolves.toMatchObject({ status: 'skipped', reason: 'failed' });
    expect(h.errors).toEqual(['drop-failed']);
    expect(h.rows.size).toBe(0);
  });

  it('a throwing removal notice is reported and does not stop the remaining records', async () => {
    const h = harness([record(1), record(2)]);
    const drop = createOwnDemotionDrop({
      ownPubkey: OWN,
      links: { loadGroup: async () => [record(1), record(2)], get: async (n) => h.store.get(n), remove: async (n) => { h.store.delete(n); h.removed.push(n); } },
      dropRows: async () => 0, inbound: { runExclusive: (job) => job() },
      notifyRemoved: () => { throw new Error('subscriber'); }, isActiveAdmin: () => false, allowed: () => true, onError: (e) => { h.errors.push((e as { code?: string }).code); },
    });
    expect(await drop.drop(GROUP)).toMatchObject({ status: 'dropped', links: 2 });
    expect(h.errors).toEqual(['notify-threw', 'notify-threw']);
  });

  it('rejects a missing dependency or a malformed account at construction', () => {
    const base = {
      ownPubkey: OWN, links: { loadGroup: async () => [], get: async () => undefined, remove: async () => undefined }, dropRows: async () => 0,
      inbound: { runExclusive: <T,>(job: () => Promise<T>) => job() }, notifyRemoved: () => undefined, isActiveAdmin: () => false as boolean | undefined, allowed: () => true, onError: () => undefined,
    };
    expect(() => createOwnDemotionDrop({ ...base, dropRows: undefined as never })).toThrow(TypeError);
    expect(() => createOwnDemotionDrop({ ...base, inbound: undefined as never })).toThrow(TypeError);
    expect(() => createOwnDemotionDrop({ ...base, ownPubkey: 'x' })).toThrow(TypeError);
  });
});
