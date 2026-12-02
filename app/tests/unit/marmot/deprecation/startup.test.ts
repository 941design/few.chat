// @vitest-environment node
/**
 * S3 startup composition, as behaviour on fake-indexeddb: the shared claim run and its session getters, the verified
 * claim owner, the client-less listing (incl. a stale continuation after cleanup), and claim -> reconcile -> sync.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore, set } from 'idb-keyval';
import {
  claimLegacyOnce, claimOwnerOf, claimPortOf, claimThenReconcile, listOwnerOf, listStoredGroupsWithoutClient,
} from '@/src/lib/marmot/deprecation/startup';
import type { ClaimSessionPort } from '@/src/lib/marmot/deprecation';
import { claimLegacyGroups } from '@/src/lib/marmot/deprecation';
import { loadAllGroups, markDeprecated, saveGroup } from '@/src/lib/marmot/groupStorage';
import { reconcileOverlayGroups } from '@/src/lib/marmot/client/reconcile';
import { createInviteContextStore } from '@/src/lib/marmot/invitations';
import type { Group } from '@/src/types';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const metaStore = createStore('few-groups-meta', 'groups');
const row = (id: string, extra: Partial<Group> = {}): Group => ({ id, name: `Name ${id}`, createdAt: 1, memberPubkeys: [A, B], relays: ['wss://r'], ...extra });
const bare = (r: Group) => set(r.id, r, metaStore);
const silent = () => {};
const noopPorts = {
  hasOtherOwner: async () => false, clearPendingDirectInvites: async () => {}, clearSponsorDirectInvites: async () => {},
  clearJoinRequests: async () => {}, clearInviteLinks: async () => {}, clearInviteContexts: async () => {}, clearLinkAdmissionState: async () => {},
};
const unknownAdmins = async () => 'unknown' as const;
/** Lets every pending microtask chain finish (one macrotask); used only to assert that something did NOT happen, over in-memory stubs. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const noClaim = async () => ({ claimed: [], dropped: [], deferred: [] });

beforeEach(async () => { await clear(metaStore); });

describe('claimOwnerOf: only a verified account claims', () => {
  const base = { pubkeyHex: A, signerAccountPubkey: B, signerAvailable: false };
  it.each([
    ['local', { ...base, signerMode: 'local' }, A],
    ['nip46 (binding is get_public_key-verified at load)', { ...base, signerMode: 'nip46' }, B],
    ['nip07 before the extension is active (stored value may be a previous account)', { ...base, signerMode: 'nip07' }, null],
    ['nip07 once active (pubkey read from the signer)', { ...base, signerMode: 'nip07', signerAvailable: true }, B],
    ['nip46 without a verified binding', { ...base, signerMode: 'nip46', signerAccountPubkey: null }, null],
    ['local without an identity', { ...base, signerMode: 'local', pubkeyHex: null }, null],
  ])('%s', (_name, input, expected) => {
    expect(claimOwnerOf(input)).toBe(expected);
  });
});

describe('AC-DEP-11: client-less claim and listing by signer kind', () => {
  const base = { pubkeyHex: A, signerAccountPubkey: B, signerAvailable: false };
  const run = async (input: { signerMode: string; signerAvailable: boolean; pubkeyHex?: string | null; signerAccountPubkey?: string | null }) => {
    const full = { ...base, ...input };
    const claimOwner = claimOwnerOf(full);
    const claimed: string[] = [];
    const published: string[][] = [];
    let claimRun: Promise<unknown> | undefined;
    const stop = listStoredGroupsWithoutClient({
      owner: listOwnerOf(full), claimOwner,
      claim: (owner) => { claimed.push(owner); claimRun = claimLegacyOnce(owner, undefined, { readLegacyAdmins: unknownAdmins }); return claimRun; },
      refreshSlot: { current: null }, publish: (own) => published.push(own.map((g) => g.id)), warn: silent,
    });
    // Listing owner set: the initial read publishes once and the read after the claim publishes again.
    if (listOwnerOf(full)) {
      await claimRun;
      await vi.waitFor(() => expect(published.length).toBeGreaterThanOrEqual(claimOwner ? 2 : 1));
    }
    stop();
    return { claimOwner, claimed, published };
  };

  it('nip07 with the extension unavailable: nothing is claimed and nothing is listed, even for a stored-account row', async () => {
    await bare(row('g1'));
    await saveGroup(row('listed', { accountPubkey: B }));
    const result = await run({ signerMode: 'nip07', signerAvailable: false });
    expect(result.claimOwner).toBeNull();
    expect(result.claimed).toEqual([]);
    expect(result.published).toEqual([]);
    expect((await loadAllGroups()).find((g) => g.id === 'g1')?.deprecated).toBeUndefined();
  });

  it('nip07 once the extension resolves the account: rows are claimed and listed', async () => {
    await bare(row('g1'));
    const result = await run({ signerMode: 'nip07', signerAvailable: true });
    expect(result.claimOwner).toBe(B);
    expect(result.claimed).toEqual([B]);
    await vi.waitFor(() => expect(result.published.at(-1)).toEqual(['g1']));
  });

  it.each([
    ['local', { signerMode: 'local', pubkeyHex: A, signerAccountPubkey: null }, A],
    ['nip46 (verified binding)', { signerMode: 'nip46', pubkeyHex: null, signerAccountPubkey: B }, B],
  ])('%s still claims and lists without a client', async (_name, input, owner) => {
    // A true ownerless (pre-adoption) row naming the owner: the claim must move it to the owner key.
    await bare(row('g1', { memberPubkeys: [owner] }));
    const result = await run({ ...input, signerAvailable: false });
    expect(result.claimed).toEqual([owner]);
    expect(result.published.at(-1)).toEqual(['g1']);
    const stored = (await loadAllGroups()).filter((g) => g.id === 'g1');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ accountPubkey: owner, deprecated: { reason: 'legacy' } });
  });
});

describe('claimLegacyOnce', () => {
  it('shares one run per account; every caller session getter joins and each row uses the first session yielded', async () => {
    const seen: Array<ClaimSessionPort | undefined> = [];
    const port = { withGroupLock: async <T,>(_id: string, task: () => Promise<T>) => task(), discardInviteContexts: async () => {} };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const claim = vi.fn(async (_account: string, deps: Parameters<typeof claimLegacyGroups>[1]) => {
      await gate;
      seen.push(deps.session?.());
      return { claimed: [], dropped: [], deferred: [] };
    });
    const first = claimLegacyOnce(A.toUpperCase(), undefined, { claim, readLegacyAdmins: unknownAdmins });
    const second = claimLegacyOnce(A, () => undefined, { claim, readLegacyAdmins: unknownAdmins });
    const third = claimLegacyOnce(A, () => port, { claim, readLegacyAdmins: unknownAdmins });
    expect(second).toBe(first);
    expect(third).toBe(first);
    release();
    await first;
    expect(claim).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([port]);
    // The finished run is forgotten: a later call starts a new one.
    await claimLegacyOnce(A, undefined, { claim, readLegacyAdmins: unknownAdmins });
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it('claims through the real run: a bare row naming the account becomes its deprecated row', async () => {
    await bare(row('g1'));
    await claimLegacyOnce(A, undefined, { readLegacyAdmins: unknownAdmins });
    expect((await loadAllGroups()).map((r) => [r.id, r.accountPubkey, r.deprecated?.reason])).toEqual([['g1', A, 'legacy']]);
  });
});

describe('listStoredGroupsWithoutClient', () => {
  const slot = () => ({ current: null as (() => void) | null });

  it('lists the owner rows, deprecated ones included, while feeding only active ones to the DM overlay (unsupported path)', async () => {
    await saveGroup(row('live', { accountPubkey: A }));
    await saveGroup(markDeprecated(row('old', { accountPubkey: A }), 'legacy', 1));
    await saveGroup(row('other', { accountPubkey: B }));
    const published: Array<[string[], string[]]> = [];
    const stop = listStoredGroupsWithoutClient({
      owner: A, claimOwner: null, claim: async () => { throw new Error('must not claim'); }, refreshSlot: slot(),
      publish: (own, active) => published.push([own.map((g) => g.id).sort(), active.map((g) => g.id)]), warn: silent,
    });
    await vi.waitFor(() => expect(published.length).toBeGreaterThan(0));
    expect(published.at(-1)).toEqual([['live', 'old'], ['live']]);
    stop();
  });

  it('a claim that resolves after cleanup publishes nothing and leaves a newer closure in the slot', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const published: string[][] = [];
    const reads: string[] = [];
    const refreshSlot = slot();
    const stop = listStoredGroupsWithoutClient({
      owner: A, claimOwner: A, claim: () => gate, refreshSlot,
      loadRows: async () => { reads.push('read'); return [row('g1', { accountPubkey: A })]; },
      publish: (own) => published.push(own.map((g) => g.id)), warn: silent,
    });
    await vi.waitFor(() => expect(published).toEqual([['g1']]));
    const mine = refreshSlot.current;
    expect(mine).toBeTypeOf('function');
    stop();
    expect(refreshSlot.current).toBeNull();
    const newer = () => {};
    refreshSlot.current = newer;
    stop();
    expect(refreshSlot.current).toBe(newer);
    release();
    await gate;
    await flush();
    // The post-claim refresh was skipped, and a stale refresh closure that still runs publishes nothing.
    expect(reads).toEqual(['read']);
    mine!();
    await vi.waitFor(() => expect(reads).toEqual(['read', 'read']));
    await flush();
    expect(published).toEqual([['g1']]);
  });

  describe('AC-DEP-11 listing while no client runs (unsupported / waiting bootstrap), by signer kind', () => {
    const listing = async (input: { signerMode: string; signerAvailable: boolean; pubkeyHex: string | null; signerAccountPubkey: string | null }) => {
      const reads: string[] = [];
      const published: Array<[string[], string[]]> = [];
      const loadRows = async () => { reads.push('read'); return loadAllGroups(); };
      const stop = listStoredGroupsWithoutClient({
        owner: listOwnerOf(input), claimOwner: null, claim: async () => { throw new Error('must not claim'); }, refreshSlot: slot(),
        loadRows, publish: (own, active) => published.push([own.map((g) => g.id).sort(), active.map((g) => g.id)]), warn: silent,
      });
      return { reads, published, stop };
    };
    const seed = async () => {
      await saveGroup(row('live-a', { accountPubkey: A }));
      await saveGroup(markDeprecated(row('old-a', { accountPubkey: A }), 'legacy', 1));
      await saveGroup(markDeprecated(row('old-b', { accountPubkey: B }), 'legacy', 1));
    };

    it.each([
      ['local key', { signerMode: 'local', pubkeyHex: A, signerAccountPubkey: null, signerAvailable: false }, [['live-a', 'old-a'], ['live-a']]],
      ['NIP-46 (verified binding)', { signerMode: 'nip46', pubkeyHex: null, signerAccountPubkey: B, signerAvailable: false }, [['old-b'], []]],
    ])('%s: deprecated rows of the verified account are listed, only active ones feed the overlay', async (_name, input, expected) => {
      await seed();
      const { published, stop } = await listing(input);
      await vi.waitFor(() => expect(published.length).toBe(1));
      expect(published[0]).toEqual(expected);
      stop();
    });

    it('NIP-07 while the extension is unavailable: nothing is listed and nothing is even read, deprecated rows included', async () => {
      await seed();
      const { reads, published, stop } = await listing({ signerMode: 'nip07', pubkeyHex: A, signerAccountPubkey: A, signerAvailable: false });
      await flush();
      expect(reads).toEqual([]);
      expect(published).toEqual([]);
      stop();
    });

    it('NIP-07 once the extension reports the account: its deprecated rows are listed', async () => {
      await seed();
      const { published, stop } = await listing({ signerMode: 'nip07', pubkeyHex: A, signerAccountPubkey: B, signerAvailable: true });
      await vi.waitFor(() => expect(published.length).toBe(1));
      expect(published[0]).toEqual([['old-b'], []]);
      stop();
    });
  });

  it('lists the claimed rows once the claim finished', async () => {
    await bare(row('g1'));
    const published: string[][] = [];
    const stop = listStoredGroupsWithoutClient({
      owner: A, claimOwner: A, claim: (owner) => claimLegacyOnce(owner, undefined, { readLegacyAdmins: unknownAdmins }),
      refreshSlot: slot(), publish: (own) => published.push(own.map((g) => g.id)), warn: silent,
    });
    await vi.waitFor(() => expect(published.at(-1)).toEqual(['g1']));
    stop();
  });
});

describe('claimThenReconcile', () => {
  const sessionPort = (events: string[]): ClaimSessionPort => ({
    withGroupLock: async (_id, task) => task(),
    discardInviteContexts: async (id) => { events.push(`discard:${id}`); },
  });

  it('a failed claim still reconciles, and reconcile never purges a claimable bare row (only the owner stale row)', async () => {
    await bare(row('legacy'));
    await saveGroup(row('stale', { accountPubkey: A }));
    await saveGroup(row('kept', { accountPubkey: A }));
    const events: string[] = [];
    const purged: string[] = [];
    await claimThenReconcile({
      owner: A, readLegacyAdmins: unknownAdmins, claim: async () => { throw new Error('lock'); }, session: sessionPort(events), loadRows: loadAllGroups,
      reconcile: (rows) => reconcileOverlayGroups({
        hasLease: () => true, owner: A, overlayGroups: rows, listedGroups: [{ id: 'kept' }],
        purger: { purgeLocalGroup: async (id) => { purged.push(id); } }, revive: async () => {},
      }),
      syncListed: async () => { events.push('sync'); }, warn: silent,
    });
    expect(purged).toEqual(['stale']);
    expect((await loadAllGroups()).some((g) => g.id === 'legacy' && !g.accountPubkey)).toBe(true);
    expect(events).toEqual(['sync']);
  });

  it('orders claim, discard through the session port (deprecated owner rows only), reconcile, sync', async () => {
    await saveGroup(markDeprecated(row('dep', { accountPubkey: A }), 'legacy', 1));
    await saveGroup(row('live', { accountPubkey: A }));
    await saveGroup(markDeprecated(row('theirs', { accountPubkey: B }), 'legacy', 1));
    const events: string[] = [];
    await claimThenReconcile({
      owner: A.toUpperCase(), readLegacyAdmins: unknownAdmins, claim: async () => { events.push('claim'); return { claimed: ['dep', 'live'], dropped: [], deferred: [] }; }, session: sessionPort(events), loadRows: loadAllGroups,
      reconcile: async (rows) => { events.push(`reconcile:${rows.length}`); }, syncListed: async () => { events.push('sync'); }, warn: silent,
    });
    expect(events).toEqual(['claim', 'discard:dep', 'reconcile:3', 'sync']);
  });

  it('discards held contexts only for groups this page load claimed, and never those of a pending invitation', async () => {
    await saveGroup(markDeprecated(row('old-dep', { accountPubkey: A }), 'legacy', 1));
    await saveGroup(markDeprecated(row('new-dep', { accountPubkey: A }), 'legacy', 1));
    await saveGroup(markDeprecated(row('invited-dep', { accountPubkey: A }), 'legacy', 1));
    const events: string[] = [];
    await claimThenReconcile({
      owner: A, readLegacyAdmins: unknownAdmins, claim: async () => ({ claimed: ['new-dep', 'invited-dep'], dropped: [], deferred: [] }),
      session: sessionPort(events), pendingInvitationGroupIds: async () => new Set(['invited-dep']), loadRows: loadAllGroups,
      reconcile: async () => {}, syncListed: async () => {}, warn: silent,
    });
    expect(events).toEqual(['discard:new-dep']);
  });

  it('a run that rejects after claiming some rows still records those ids for the post-listing discard', async () => {
    const OWN = 'ee'.repeat(32);
    const ok = 'partial-ok';
    const failing = 'partial-failing';
    await bare(row(ok, { memberPubkeys: [OWN, B] }));
    await bare(row(failing, { memberPubkeys: [OWN, B] }));
    const events: string[] = [];
    // The claim's own clearing goes through the session port: it fails for one row, so the run rejects.
    const port: ClaimSessionPort = {
      withGroupLock: async (_id, task) => task(),
      discardInviteContexts: async (id) => { events.push(`discard:${id}`); if (id === failing && events.filter((e) => e === `discard:${failing}`).length === 1) throw new Error('clear'); },
    };
    await claimThenReconcile({
      owner: OWN, readLegacyAdmins: unknownAdmins, session: port, pendingInvitationGroupIds: async () => new Set(), loadRows: loadAllGroups,
      reconcile: async () => {}, syncListed: async () => {}, warn: silent,
    });
    // `ok` was discarded by the claim and again after the listing (it was claimed by this run); `failing` only by the claim.
    expect(events.filter((e) => e === `discard:${ok}`)).toHaveLength(2);
    expect(events.filter((e) => e === `discard:${failing}`)).toHaveLength(1);
  });

  it('discards nothing when the pending invitations cannot be read', async () => {
    await saveGroup(markDeprecated(row('unread-dep', { accountPubkey: A }), 'legacy', 1));
    const events: string[] = [];
    const warn = vi.fn();
    await claimThenReconcile({
      owner: A, readLegacyAdmins: unknownAdmins, claim: async () => ({ claimed: ['unread-dep'], dropped: [], deferred: [] }),
      session: sessionPort(events), pendingInvitationGroupIds: async () => { throw new Error('library'); }, loadRows: loadAllGroups,
      reconcile: async () => {}, syncListed: async () => {}, warn,
    });
    expect(events).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it('claim happens-before reconcile and sync: nothing is read or reconciled until a late claim settles', async () => {
    let release!: () => void;
    const gate = new Promise<{ claimed: string[]; dropped: string[]; deferred: string[] }>((resolve) => { release = () => resolve({ claimed: [], dropped: [], deferred: [] }); });
    const claim = vi.fn(() => gate);
    const events: string[] = [];
    const run = claimThenReconcile({
      owner: A, readLegacyAdmins: unknownAdmins, claim, session: sessionPort(events),
      loadRows: async () => { events.push('load'); return []; },
      reconcile: async () => { events.push('reconcile'); }, syncListed: async () => { events.push('sync'); }, warn: silent,
    });
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1));
    await flush();
    expect(events).toEqual([]);
    release();
    await run;
    expect(events).toEqual(['load', 'reconcile', 'sync']);
  });

  it('a held invite context of a deprecated row is gone from the session contexts after a port-less claim ran first', async () => {
    const owner = A;
    await bare(row('g1'));
    const records: unknown[] = [];
    const port = { load: async () => records as never, save: async (next: readonly unknown[]) => { records.splice(0, records.length, ...next); } };
    const contexts = createInviteContextStore({ port, now: () => 1000, getPending: () => [] });
    await contexts.load();
    await contexts.add({ rumorId: 'r1', sender: B, groupId: 'g1', name: 'Race' });
    // The startup claim began before the session existed: no session port, and a standalone clearing of contexts.
    await claimLegacyOnce(owner, undefined, { readLegacyAdmins: unknownAdmins, claim: (account, deps) => claimLegacyGroups(account, { ...deps, statePorts: noopPorts }) });
    expect(contexts.snapshot().map((c) => c.groupId)).toEqual(['g1']);
    await claimThenReconcile({
      owner, readLegacyAdmins: unknownAdmins, session: claimPortOf({ membership: { purger: { withGroupLock: (_id, task) => task() }, contexts } })!,
      loadRows: loadAllGroups, reconcile: async () => {}, syncListed: async () => {}, warn: silent,
    });
    expect(contexts.snapshot()).toEqual([]);
  });
});
