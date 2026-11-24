import 'fake-indexeddb/auto';
import { del, get, keys, set, setMany } from 'idb-keyval';
import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { OutboundJoinRequestRecord } from '@/src/lib/marmot/outboundJoinRequests';

const {
  createOutboundJoinRequestStore,
  associateOutboundJoinRequestGroup,
  claimOutboundJoinRequest,
  consumeOutboundJoinRequestClaim,
  releaseOutboundJoinRequestClaim,
  saveOutboundJoinRequest,
  loadBoundOutboundJoinRequests,
  loadUnexpiredOutboundJoinRequestsForAdmin,
  deleteOutboundJoinRequest,
  clearAllOutboundJoinRequests,
  cancelOutboundJoinRequest,
  subscribe,
  getSnapshot,
  getServerSnapshot,
  isOutboundJoinRequestsLoaded,
  OUTBOUND_JOIN_REQUEST_CAP,
  OUTBOUND_JOIN_REQUEST_TTL_MS,
} = await import('@/src/lib/marmot/outboundJoinRequests');

const store = createOutboundJoinRequestStore();

function makeRecord(overrides: Partial<OutboundJoinRequestRecord> = {}): OutboundJoinRequestRecord {
  return {
    nonce: 'nonce-1',
    adminPubkeyHex: 'admin-pubkey-hex',
    groupName: 'Test Group',
    sentAt: Date.now(),
    ...overrides,
  };
}

describe('outboundJoinRequests', () => {
  beforeAll(async () => {
    // Settle the one-shot load before assertions that count mutation notifications.
    await new Promise<void>((resolve) => {
      const unsubscribe = subscribe(() => {
        unsubscribe();
        resolve();
      });
    });
  });

  beforeEach(async () => {
    await clearAllOutboundJoinRequests();
  });

  describe('createOutboundJoinRequestStore', () => {
    it('returns a store reference', () => {
      expect(createOutboundJoinRequestStore()).toBe(store);
    });
  });

  describe('saveOutboundJoinRequest / loadUnexpiredOutboundJoinRequestsForAdmin', () => {
    it('enumerates expired bound claims only when both the key and row identify the account', async () => {
      const legacy = makeRecord({ nonce: 'expired', sentAt: Date.now() - OUTBOUND_JOIN_REQUEST_TTL_MS });
      const claimed = { ...legacy, accountPubkey: 'owner', claimedInvitationId: 'welcome' };
      const unbound = makeRecord({ nonce: 'unbound', accountPubkey: 'owner' });
      await set(['owner', claimed.nonce], { ...claimed, claimToken: 'private-token' }, store);
      await set(claimed.nonce, claimed, store);
      await set(['owner', 'wrong-nonce'], claimed, store);
      await set(['other', claimed.nonce], claimed, store);
      await set(['owner', unbound.nonce], unbound, store);

      expect(await loadBoundOutboundJoinRequests('owner')).toEqual([claimed]);
      expect(await loadBoundOutboundJoinRequests('other')).toEqual([]);
      expect(await loadUnexpiredOutboundJoinRequestsForAdmin('owner', claimed.adminPubkeyHex)).toEqual([unbound]);
    });

    it('persists a record keyed by nonce', async () => {
      const record = makeRecord();
      await saveOutboundJoinRequest(record);
      expect(await get(record.nonce, store)).toEqual(record);
    });

    it('returns records for the matching admin only', async () => {
      await saveOutboundJoinRequest(makeRecord({ nonce: 'n1', adminPubkeyHex: 'admin-A' }));
      await saveOutboundJoinRequest(makeRecord({ nonce: 'n2', adminPubkeyHex: 'admin-B' }));
      await saveOutboundJoinRequest(makeRecord({ nonce: 'n3', adminPubkeyHex: 'admin-A' }));

      const result = await loadUnexpiredOutboundJoinRequestsForAdmin('admin-A');
      expect(result).toHaveLength(2);
      expect(result.map((r) => r.nonce).sort()).toEqual(['n1', 'n3']);
    });

    it('returns an empty array when no record exists for the admin', async () => {
      const result = await loadUnexpiredOutboundJoinRequestsForAdmin('unknown-admin');
      expect(result).toEqual([]);
    });

    // ── AC-AUTO-6: TTL ──────────────────────────────────────────────────────

    it('excludes an expired record (older than the TTL) from correlation', async () => {
      const expired = makeRecord({
        nonce: 'expired-1',
        adminPubkeyHex: 'admin-ttl',
        sentAt: Date.now() - OUTBOUND_JOIN_REQUEST_TTL_MS - 1000,
      });
      await saveOutboundJoinRequest(expired);

      const result = await loadUnexpiredOutboundJoinRequestsForAdmin('admin-ttl');
      expect(result).toEqual([]);
    });

    it('includes a record sent just under the TTL boundary', async () => {
      const fresh = makeRecord({
        nonce: 'fresh-1',
        adminPubkeyHex: 'admin-ttl-2',
        sentAt: Date.now() - (OUTBOUND_JOIN_REQUEST_TTL_MS - 1000),
      });
      await saveOutboundJoinRequest(fresh);

      const result = await loadUnexpiredOutboundJoinRequestsForAdmin('admin-ttl-2');
      expect(result).toHaveLength(1);
      expect(result[0].nonce).toBe('fresh-1');
    });

    it('enforces a TTL floor of at least 7 days', () => {
      expect(OUTBOUND_JOIN_REQUEST_TTL_MS).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000);
    });

    // AC-AUTO-6 boundary: expiry is inclusive at the TTL edge. A record whose
    // age is EXACTLY the TTL (to the millisecond) is expired, not fresh — the
    // surrounding "under" / "over" tests both leave the exact boundary
    // unexercised, so they cannot tell an inclusive (`>=`) cutoff from an
    // exclusive (`>`) one. Date.now() is pinned so the age is precisely the TTL.
    it('excludes a record whose age is EXACTLY the TTL (expiry is inclusive at the boundary)', async () => {
      const fixedNow = 1_700_000_000_000;
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
      try {
        await saveOutboundJoinRequest(
          makeRecord({
            nonce: 'ttl-exact-boundary',
            adminPubkeyHex: 'admin-ttl-exact',
            sentAt: fixedNow - OUTBOUND_JOIN_REQUEST_TTL_MS, // age === TTL exactly
          }),
        );

        const result = await loadUnexpiredOutboundJoinRequestsForAdmin('admin-ttl-exact');
        expect(result).toEqual([]); // an exclusive `>` boundary would wrongly keep it
      } finally {
        nowSpy.mockRestore();
      }
    });

    // ── AC-AUTO-6: 256-record global cap ────────────────────────────────────

    it('evicts the single oldest record once the store is at the 256-record cap', async () => {
      for (let i = 0; i < OUTBOUND_JOIN_REQUEST_CAP; i++) {
        await saveOutboundJoinRequest(
          makeRecord({ nonce: `n${i}`, adminPubkeyHex: `admin-${i}`, sentAt: 1000 + i }),
        );
      }
      expect(await keys(store)).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);

      // One more record over the cap must evict exactly the oldest (n0, sentAt: 1000).
      await saveOutboundJoinRequest(
        makeRecord({ nonce: 'n-overflow', adminPubkeyHex: 'admin-overflow', sentAt: 999_999 }),
      );

      expect(await keys(store)).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);
      expect(await get('n0', store)).toBeUndefined();
      expect(await get('n-overflow', store)).toBeDefined();
      expect(await get('n1', store)).toBeDefined();
    });

    // AC-AUTO-6: eviction drops the record with the minimum `sentAt`, which is
    // NOT necessarily the first-inserted one. The test above fills in ascending
    // sentAt order, so "oldest" and "first-inserted" coincide and it cannot
    // catch an eviction that merely drops the first stored entry. Here the true
    // oldest is planted in the middle of the insertion order.
    it('evicts the record with the minimum sentAt even when it was not inserted first', async () => {
      for (let i = 0; i < OUTBOUND_JOIN_REQUEST_CAP; i++) {
        // Every record is recent (sentAt 5000+i) EXCEPT index 100, the global
        // minimum (sentAt 1) — deliberately not the first-inserted record.
        await saveOutboundJoinRequest(
          makeRecord({
            nonce: `evict-n${i}`,
            adminPubkeyHex: `admin-${i}`,
            sentAt: i === 100 ? 1 : 5000 + i,
          }),
        );
      }
      expect(await keys(store)).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);

      await saveOutboundJoinRequest(
        makeRecord({ nonce: 'evict-overflow', adminPubkeyHex: 'admin-overflow', sentAt: 999_999 }),
      );

      expect(await keys(store)).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);
      // The true oldest (evict-n100, sentAt 1) is gone; the first-inserted
      // record (evict-n0, a recent sentAt) survives — a "drop the first entry"
      // eviction would get both of these backwards.
      expect(await get('evict-n100', store)).toBeUndefined();
      expect(await get('evict-n0', store)).toBeDefined();
      expect(await get('evict-overflow', store)).toBeDefined();
    });

    it('preserves a racing claim and both ambiguous bindings when evicting at capacity', async () => {
      const accountPubkey = 'owner';
      const sentAt = Date.now();
      const racing = { ...makeRecord({ nonce: 'racing', sentAt: sentAt - 1 }), accountPubkey };
      const duplicates = ['duplicate-a', 'duplicate-b'].map((nonce, i) => ({
        ...makeRecord({ nonce, sentAt: sentAt - 3 + i }),
        accountPubkey,
        claimedInvitationId: 'ambiguous',
      }));
      await setMany([
        ...duplicates.map((row): [IDBValidKey, OutboundJoinRequestRecord] => [[accountPubkey, row.nonce], row]),
        [[accountPubkey, racing.nonce], racing],
        ...Array.from({ length: OUTBOUND_JOIN_REQUEST_CAP - 3 }, (_, i): [IDBValidKey, OutboundJoinRequestRecord] =>
          [`ordinary-${i}`, makeRecord({ nonce: `ordinary-${i}`, sentAt: sentAt + i })]),
      ], store);

      const [claim] = await Promise.all([
        claimOutboundJoinRequest(accountPubkey, racing, 'welcome'),
        saveOutboundJoinRequest(makeRecord({ nonce: 'new' })),
      ]);
      expect(claim).toMatchObject({ kind: 'acquired' });
      expect(await keys(store)).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);
      expect(await get('ordinary-0', store)).toBeUndefined();
      expect(await get('new', store)).toBeDefined();
      expect(await loadBoundOutboundJoinRequests(accountPubkey)).toEqual([
        ...duplicates,
        { ...racing, claimedInvitationId: 'welcome' },
      ]);
    });

    it('leaves a fully bound store at capacity', async () => {
      const rows = Array.from({ length: OUTBOUND_JOIN_REQUEST_CAP }, (_, i) => ({
        ...makeRecord({ nonce: `bound-${i}` }),
        accountPubkey: 'owner',
        claimedInvitationId: `welcome-${i}`,
      }));
      await setMany(rows.map((row) => [[row.accountPubkey, row.nonce], row]), store);
      await saveOutboundJoinRequest(makeRecord({ nonce: 'new' }));
      expect(await keys(store)).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);
      expect(await get('new', store)).toBeUndefined();
      expect(await loadBoundOutboundJoinRequests('owner')).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);
    });
  });

  describe('deleteOutboundJoinRequest', () => {
    it('removes only the specified record — sibling records survive (AC-AUTO-5)', async () => {
      await saveOutboundJoinRequest(makeRecord({ nonce: 'sibling-1', adminPubkeyHex: 'admin-X', groupName: 'Group A' }));
      await saveOutboundJoinRequest(makeRecord({ nonce: 'sibling-2', adminPubkeyHex: 'admin-X', groupName: 'Group B' }));

      await deleteOutboundJoinRequest('sibling-1');

      const remaining = await loadUnexpiredOutboundJoinRequestsForAdmin('admin-X');
      expect(remaining).toHaveLength(1);
      expect(remaining[0].nonce).toBe('sibling-2');
    });

    it('is a no-op for a non-existent nonce', async () => {
      await expect(deleteOutboundJoinRequest('nonexistent')).resolves.toBeUndefined();
    });
  });

  describe('durable group association', () => {
    const account = 'owner';
    const id = 'welcome';
    const group = 'joined-group';
    const makeSend = () => ({ ...makeRecord(), accountPubkey: account });

    it('publishes an exact group association before the claim resolves and removes it on release', async () => {
      const send = makeSend();
      await saveOutboundJoinRequest({ ...send, claimedGroupId: 'ignored-on-send' });
      const beforeClaim = getSnapshot();
      expect(beforeClaim).toEqual([send]);
      const observed = vi.fn(() => getSnapshot()[0]?.claimedGroupId);
      const unsubscribe = subscribe(observed);
      try {
        const result = await claimOutboundJoinRequest(account, send, id, undefined, group);
        expect(result.kind).toBe('acquired');
        if (result.kind !== 'acquired') throw new Error('claim failed');
        const bound = { ...send, claimedInvitationId: id, claimedGroupId: group };
        expect(await loadBoundOutboundJoinRequests(account)).toEqual([bound]);
        expect(getSnapshot()).not.toBe(beforeClaim);
        expect(getSnapshot()).toEqual([bound]);
        expect(observed.mock.results.some(({ value }) => value === group)).toBe(true);
        const associated = getSnapshot();
        expect(await claimOutboundJoinRequest(account, bound, id, undefined, group)).toEqual({ kind: 'existing' });
        expect(await claimOutboundJoinRequest(account, bound, id, undefined, 'different-group')).toEqual({ kind: 'unavailable' });
        expect(getSnapshot()).toBe(associated);

        expect(await releaseOutboundJoinRequestClaim(account, bound, id, result.token)).toBe(true);
        expect(getSnapshot()).toEqual([send]);
        expect(await loadBoundOutboundJoinRequests(account)).toEqual([]);
      } finally {
        unsubscribe();
      }
    });

    it('returns the committed token and publishes only the exact cached send if the snapshot read fails', async () => {
      const send = makeSend();
      const unrelated = { ...send, accountPubkey: 'other-owner' };
      await saveOutboundJoinRequest(send);
      await saveOutboundJoinRequest(unrelated);
      const read = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(() => {
        throw new Error('snapshot read failed');
      });
      try {
        const result = await claimOutboundJoinRequest(account, send, id, undefined, group);
        expect(result.kind).toBe('acquired');
        if (result.kind !== 'acquired') throw new Error('claim failed');
        expect(read).toHaveBeenCalledTimes(1);
        expect(getSnapshot()).toEqual([unrelated, { ...send, claimedInvitationId: id, claimedGroupId: group }]);
        expect(await loadBoundOutboundJoinRequests(account)).toEqual([
          { ...send, claimedInvitationId: id, claimedGroupId: group },
        ]);
        expect(await releaseOutboundJoinRequestClaim(account, send, id, result.token)).toBe(true);
        expect(getSnapshot()).toEqual([unrelated, send]);
      } finally {
        read.mockRestore();
      }
    });

    it.each(['consume', 'cancel'] as const)('removes the committed %s from a stale snapshot', async (action) => {
      const send = makeSend();
      const other = { ...send, accountPubkey: 'other-owner' };
      await saveOutboundJoinRequest(send);
      await saveOutboundJoinRequest(other);
      await claimOutboundJoinRequest(account, send, id, undefined, group);
      const read = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(() => {
        throw new Error('snapshot read failed');
      });
      try {
        if (action === 'consume') await consumeOutboundJoinRequestClaim(account, send, id);
        else await cancelOutboundJoinRequest(send.nonce, account);
        expect(getSnapshot()).toEqual([other]);
        expect(await loadBoundOutboundJoinRequests(account)).toEqual([]);
      } finally {
        read.mockRestore();
      }
    });

    it('preserves a replacement send when a stale card cancels the prior send', async () => {
      const original = makeSend();
      const replacement = { ...original, sentAt: original.sentAt + 1 };
      await saveOutboundJoinRequest(original);
      await cancelOutboundJoinRequest(original.nonce, account, original);
      await saveOutboundJoinRequest(replacement);

      await cancelOutboundJoinRequest(original.nonce, account, original);

      expect(getSnapshot()).toEqual([replacement]);
      expect(await loadUnexpiredOutboundJoinRequestsForAdmin(account, replacement.adminPubkeyHex)).toEqual([replacement]);
    });

    it.each([false, true])('backfills a legacy claim after joined proof (expired: %s)', async (expired) => {
      const send = makeSend();
      const sentAt = expired ? send.sentAt - OUTBOUND_JOIN_REQUEST_TTL_MS : send.sentAt;
      const legacy = { ...send, sentAt, claimedInvitationId: id };
      await set([account, send.nonce], legacy, store);

      await associateOutboundJoinRequestGroup(account, legacy, id, group);
      const associated = { ...legacy, claimedGroupId: group };
      expect(await loadBoundOutboundJoinRequests(account)).toEqual([associated]);
      expect(getSnapshot()).toEqual(expired ? [] : [associated]);
      await associateOutboundJoinRequestGroup(account, legacy, id, 'conflicting-group');
      expect(await loadBoundOutboundJoinRequests(account)).toEqual([associated]);

      await consumeOutboundJoinRequestClaim(account, legacy, id);
      expect(await loadBoundOutboundJoinRequests(account)).toEqual([]);
      expect(getSnapshot()).toEqual([]);
    });

    it('does not restore a canceled row or associate a replacement from a stale claim', async () => {
      const send = makeSend();
      await saveOutboundJoinRequest(send);
      expect(await claimOutboundJoinRequest(account, send, id)).toMatchObject({ kind: 'acquired' });
      const [legacy] = await loadBoundOutboundJoinRequests(account);
      await Promise.all([
        associateOutboundJoinRequestGroup(account, legacy, id, group),
        cancelOutboundJoinRequest(send.nonce, account),
      ]);
      expect(getSnapshot()).toEqual([]);
      await associateOutboundJoinRequestGroup(account, legacy, id, group);
      expect(getSnapshot()).toEqual([]);

      const replacement = { ...send, sentAt: send.sentAt + 1 };
      await saveOutboundJoinRequest(replacement);
      expect(await claimOutboundJoinRequest(account, replacement, id)).toMatchObject({ kind: 'acquired' });
      await associateOutboundJoinRequestGroup(account, legacy, id, group);
      expect(await loadBoundOutboundJoinRequests(account)).toEqual([{ ...replacement, claimedInvitationId: id }]);
      expect(getSnapshot()[0]?.claimedGroupId).toBeUndefined();
    });
  });

  describe('clearAllOutboundJoinRequests', () => {
    it('drops every stored record', async () => {
      await saveOutboundJoinRequest(makeRecord({ nonce: 'a' }));
      await saveOutboundJoinRequest(makeRecord({ nonce: 'b' }));
      await clearAllOutboundJoinRequests();
      expect(await keys(store)).toHaveLength(0);
    });
  });

  // ── Reactive read layer (S2, epic: invite-link-awaiting-landing) ──────────
  describe('reactive read layer', () => {
    describe('notify-on-mutation', () => {
      it('notifies a subscribed listener on save and on delete', async () => {
        const listener = vi.fn();
        const unsub = subscribe(listener);

        await saveOutboundJoinRequest(makeRecord({ nonce: 'notify-save' }));
        expect(listener).toHaveBeenCalledTimes(1);

        await deleteOutboundJoinRequest('notify-save');
        expect(listener).toHaveBeenCalledTimes(2);

        unsub();
      });
    });

    describe('silent-after-unsub', () => {
      it('stops notifying a listener once unsubscribed', async () => {
        const listener = vi.fn();
        const unsub = subscribe(listener);

        await saveOutboundJoinRequest(makeRecord({ nonce: 'pre-unsub' }));
        expect(listener).toHaveBeenCalledTimes(1);

        unsub();

        await saveOutboundJoinRequest(makeRecord({ nonce: 'post-unsub' }));
        expect(listener).toHaveBeenCalledTimes(1); // still 1, not 2
      });
    });

    describe('stable-reference (AC-STORE-1)', () => {
      it('returns the SAME reference across calls with no mutation, and a DIFFERENT one after a mutation', async () => {
        const first = getSnapshot();
        const second = getSnapshot();
        expect(second).toBe(first);

        await saveOutboundJoinRequest(makeRecord({ nonce: 'stable-ref-mutation' }));

        const third = getSnapshot();
        expect(third).not.toBe(first);
      });

      // AC-STORE-1 (identity-preserving side): the whole point of the
      // reference-stability optimisation is to NOT hand useSyncExternalStore a
      // fresh array when nothing actually changed — a new reference forces a
      // spurious re-render of every subscriber. A recompute over an UNCHANGED
      // record set must return the very same object. Deleting a nonce that is
      // not present still runs the delete funnel's recompute, but over a record
      // set identical to the one already cached.
      it('preserves the SAME snapshot reference when a recompute yields identical content', async () => {
        await saveOutboundJoinRequest(makeRecord({ nonce: 'identity-keep', adminPubkeyHex: 'admin-id' }));
        const ref = getSnapshot();

        await deleteOutboundJoinRequest('a-nonce-not-in-the-store');

        expect(getSnapshot()).toBe(ref); // unchanged content -> same reference, no re-render
      });

      // AC-STORE-1 (change-detecting side): when the record set changes to a
      // DIFFERENT set of the SAME length, the snapshot reference must change and
      // the content must be fresh. A same-length swap is the case a per-index
      // nonce comparison exists to catch — a length-only or "any match" check
      // would miss it and leak stale records to subscribers. The underlying
      // store is swapped directly (the file's established white-box idiom) so
      // the recompute's ONLY signal is the content difference, length held at 1.
      it('returns a NEW reference with fresh content when same-length records differ', async () => {
        await saveOutboundJoinRequest(makeRecord({ nonce: 'swap-A', adminPubkeyHex: 'admin-swap' }));
        const ref1 = getSnapshot();
        expect(ref1.map((r) => r.nonce)).toEqual(['swap-A']);

        await del('swap-A', store);
        await set('swap-B', makeRecord({ nonce: 'swap-B', adminPubkeyHex: 'admin-swap' }), store);
        await deleteOutboundJoinRequest('a-nonce-not-in-the-store');

        const ref2 = getSnapshot();
        expect(ref2).not.toBe(ref1);
        expect(ref2.map((r) => r.nonce)).toEqual(['swap-B']);
      });

      // AC-STORE-1 (per-record, not any-record): with several records cached,
      // changing exactly ONE of them (length and the other positions held
      // constant) must still register as a change. This is the case that
      // distinguishes an all-positions-match check from an any-position-match
      // one — a sibling that still matches must not mask the record that no
      // longer does.
      it('detects a change when only one of several same-length records differs', async () => {
        await saveOutboundJoinRequest(makeRecord({ nonce: 'multi-A', adminPubkeyHex: 'admin-multi' }));
        await saveOutboundJoinRequest(makeRecord({ nonce: 'multi-B', adminPubkeyHex: 'admin-multi' }));
        const ref1 = getSnapshot();
        expect(ref1.map((r) => r.nonce)).toEqual(['multi-A', 'multi-B']);

        // Rebuild to [multi-A, multi-C] in the same iteration order: position 0
        // still matches, position 1 changed.
        await del('multi-B', store);
        await set('multi-C', makeRecord({ nonce: 'multi-C', adminPubkeyHex: 'admin-multi' }), store);
        await deleteOutboundJoinRequest('a-nonce-not-in-the-store');

        const ref2 = getSnapshot();
        expect(ref2).not.toBe(ref1);
        expect(ref2.map((r) => r.nonce)).toEqual(['multi-A', 'multi-C']);
      });
    });

    describe('expiry-at-snapshot (AC-STORE-2)', () => {
      it('excludes an expired record from the snapshot at the compute point that persisted it', async () => {
        const expired = makeRecord({
          nonce: 'expired-snapshot',
          adminPubkeyHex: 'admin-snapshot-ttl',
          sentAt: Date.now() - OUTBOUND_JOIN_REQUEST_TTL_MS - 1000,
        });
        // saveOutboundJoinRequest recomputes the snapshot right after
        // persisting — the TTL filter applies at this compute point, so the
        // expired record never surfaces in getSnapshot() even though it is
        // (deliberately) still present in underlying storage.
        await saveOutboundJoinRequest(expired);

        expect(await get('expired-snapshot', store)).toBeDefined(); // still persisted
        expect(getSnapshot().some((r) => r.nonce === 'expired-snapshot')).toBe(false);
      });
    });

    describe('loaded-flag', () => {
      // NOTE ON FEASIBILITY: asserting the false→true transition is not
      // possible from this describe block. `_loaded`/`_loadStarted` are
      // module-level singletons and this file imports the module exactly
      // once (top-of-file `await import(...)`) — by the time this test runs,
      // the `beforeAll` warm-up above (and every save/delete in the tests
      // above it) has already resolved the initial load and set `_loaded =
      // true`, with no exposed reset. The only deterministic assertion
      // available in this shared-module setup is the post-condition: once
      // any operation that guarantees the load has resolved has happened
      // (the warm-up `beforeAll`, or any awaited save/delete), the flag is
      // `true`.
      it('is true once the initial load has resolved', () => {
        expect(isOutboundJoinRequestsLoaded()).toBe(true);
      });
    });

    describe('AC-REACT-1 regression (auto-accept clears reactively)', () => {
      // Store-side proxy for AC-REACT-1 (the UI-level "auto-accept clears the
      // awaiting-landing card reactively" guarantee). This calls
      // deleteOutboundJoinRequest exactly the way welcomeSubscription.ts:553
      // does on a correlated auto-accept — `deleteOutboundJoinRequest(matchedRecord.nonce)`
      // — with zero edits to that file. If a subscribed listener fires from
      // that exact call shape, the auto-accept path is reactive purely via
      // this story's emitter.
      it('fires a subscribed listener when the exact welcomeSubscription.ts auto-accept delete call runs', async () => {
        await saveOutboundJoinRequest(makeRecord({ nonce: 'auto-accept-consumed', adminPubkeyHex: 'admin-auto' }));

        const listener = vi.fn();
        const unsub = subscribe(listener);

        await deleteOutboundJoinRequest('auto-accept-consumed');
        expect(listener).toHaveBeenCalled();

        unsub();
      });
    });

    describe('cancelOutboundJoinRequest (AC-STORE-5)', () => {
      it('delegates to deleteOutboundJoinRequest — removes the record and notifies subscribers', async () => {
        await saveOutboundJoinRequest(
          makeRecord({ nonce: 'cancel-me', adminPubkeyHex: 'admin-cancel' }),
        );

        const listener = vi.fn();
        const unsub = subscribe(listener);

        await cancelOutboundJoinRequest('cancel-me');

        expect(await get('cancel-me', store)).toBeUndefined();
        const remaining = await loadUnexpiredOutboundJoinRequestsForAdmin('admin-cancel');
        expect(remaining).toEqual([]);
        expect(listener).toHaveBeenCalled();

        unsub();
      });
    });

    describe('getServerSnapshot', () => {
      it('returns a stable empty array across calls', () => {
        const a = getServerSnapshot();
        const b = getServerSnapshot();
        expect(a).toEqual([]);
        expect(a).toBe(b);
      });
    });

    // Regression guard (Codex pre-commit review P1): the `loaded` flag MUST be
    // routed through its own useSyncExternalStore in the hook, NOT read plainly
    // via `_loaded`/`isOutboundJoinRequestsLoaded()`. On an EMPTY initial load
    // getSnapshot's array reference is unchanged, so the records subscription
    // alone produces no re-render; only a primitive-boolean `loaded` snapshot
    // makes the false→true flip itself the re-render trigger. A plain read here
    // leaves the Invited banner stuck for a returning user with no prior
    // outbound records. This source-scan asserts the fix's shape survives.
    describe('loaded flag is reactive (P1 regression guard)', () => {
      const src = readFileSync(
        fileURLToPath(new URL('../../../src/hooks/useOutboundJoinRequests.ts', import.meta.url)),
        'utf8',
      );
      const hookBody = src.slice(src.indexOf('export function useOutboundJoinRequests'));
      const hookOnly = hookBody.slice(0, hookBody.indexOf('\n}'));

      it('pipes `loaded` through useSyncExternalStore, not a plain read', () => {
        // Two useSyncExternalStore calls in the hook: one for records, one for loaded.
        const calls = hookOnly.match(/useSyncExternalStore\(/g) ?? [];
        expect(calls.length).toBe(2);
        expect(hookOnly).toContain('getLoadedSnapshot');
        // The hook must NOT resolve `loaded` via the non-reactive accessor.
        expect(hookOnly).not.toContain('isOutboundJoinRequestsLoaded(');
      });
    });
  });
});
