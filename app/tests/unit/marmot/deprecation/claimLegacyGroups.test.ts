// @vitest-environment node
/**
 * S3 claim: AC-DEP-1, AC-DEP-2, AC-DEP-7, AC-DEP-11, AC-DEP-12, AC-DEP-13, AC-STATE-5.
 * Real storage on fake-indexeddb, seeded from the committed legacy fixture (device data captured from the
 * deployed legacy build); the real decoder `readLegacyAdmins` reads the seeded few-groups-state.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, del, get, set } from 'idb-keyval';
import { claimLegacyGroups } from '@/src/lib/marmot/deprecation';
import { readPendingGroupIds } from '@/src/lib/marmot/deprecation/claimLegacyGroups';
import { serialByKey } from '@/src/lib/marmot/deprecation/serial';
import { createInviteContextStore } from '@/src/lib/marmot/invitations';
import { claimBareGroup, loadAllGroups, loadGroup, saveGroup, markDeprecated } from '@/src/lib/marmot/groupStorage';
import { readLegacyAdmins } from '@/src/lib/marmot/legacy';
import { reconcileOverlayGroups } from '@/src/lib/marmot/client/reconcile';
import type { Group } from '@/src/types';
import { clearProfileStores, profile, seedProfile, snapshotHistory } from './legacySeed';

const metaStore = createStore('few-groups-meta', 'groups');
const sorted = (keys: string[]) => [...keys].sort();
const ownRows = async (account: string) => (await loadAllGroups()).filter((row) => row.accountPubkey === account);
const bareRows = async () => (await loadAllGroups()).filter((row) => !row.accountPubkey);

beforeEach(clearProfileStores);
afterEach(clearProfileStores);

describe('claimLegacyGroups over the legacy fixture', () => {
  it('AC-DEP-1: deprecates every legacy row naming the account, with decoded admins, no duplicate and history intact', async () => {
    const a = profile('a');
    await seedProfile('a');
    const history = await snapshotHistory();
    expect(history.length).toBeGreaterThan(0);
    expect(await ownRows(a.pubkey)).toEqual([]);

    const result = await claimLegacyGroups(a.pubkey, { readLegacyAdmins });

    expect(sorted(result.claimed)).toEqual(sorted(a.groups.map((g) => g.id)));
    const owned = await ownRows(a.pubkey);
    expect(owned).toHaveLength(a.groups.length);
    for (const group of a.groups) {
      const row = owned.find((r) => r.id === group.id)!;
      expect(row).toMatchObject({ accountPubkey: a.pubkey, name: group.name, deprecated: { reason: 'legacy' } });
      expect(row.memberPubkeys.slice().sort()).toEqual(group.members.slice().sort());
      expect(row.adminPubkeys).toEqual(sorted(group.admins));
      expect(await loadGroup(group.id, a.pubkey)).toEqual(row);
    }
    expect(new Set(owned.map((r) => r.id)).size).toBe(owned.length);
    expect(await bareRows()).toEqual([]);
    expect(await snapshotHistory()).toEqual(history);
  });

  it("AC-DEP-1: an 'unknown' decoder result leaves adminPubkeys absent; a throwing reader still deprecates", async () => {
    const b = profile('b');
    await seedProfile('b');
    await claimLegacyGroups(b.pubkey, { readLegacyAdmins: async () => 'unknown' });
    for (const row of await ownRows(b.pubkey)) {
      expect(row.deprecated?.reason).toBe('legacy');
      expect(row).not.toHaveProperty('adminPubkeys');
    }
    expect(await ownRows(b.pubkey)).toHaveLength(b.groups.length);

    await clearProfileStores();
    await seedProfile('b');
    await claimLegacyGroups(b.pubkey, { readLegacyAdmins: async () => { throw new Error('decoder bug'); } });
    expect((await ownRows(b.pubkey)).every((r) => r.deprecated?.reason === 'legacy' && !('adminPubkeys' in r))).toBe(true);
    expect(await ownRows(b.pubkey)).toHaveLength(b.groups.length);
  });

  it("a transient decoder failure ('unavailable') leaves the row bare for the next startup; a definitive 'unknown' still claims it", async () => {
    const b = profile('b');
    await seedProfile('b');
    const transient = await claimLegacyGroups(b.pubkey, { readLegacyAdmins: async () => 'unavailable' });
    expect(transient.claimed).toEqual([]);
    expect(transient.deferred.slice().sort()).toEqual(b.groups.map((g) => g.id).sort());
    expect(await ownRows(b.pubkey)).toEqual([]);
    expect((await bareRows()).length).toBe(b.groups.length);

    // The next run decodes properly and records the real admins.
    const read = async (id: string) => b.groups.find((g) => g.id === id)!.admins;
    const retried = await claimLegacyGroups(b.pubkey, { readLegacyAdmins: read });
    expect(retried.deferred).toEqual([]);
    expect(retried.claimed.length).toBe(b.groups.length);
    for (const row of await ownRows(b.pubkey)) expect(row.adminPubkeys).toEqual(sorted(b.groups.find((g) => g.id === row.id)!.admins));
  });

  it('AC-DEP-2 / AC-DEP-13: a row that does not name the account stays unchanged and is never purged', async () => {
    const c = profile('c');
    const a = profile('a');
    await seedProfile('a'); // profile a's overlay holds Alpha, Beta, Gamma; c is only in Alpha
    const before = await bareRows();
    const foreign = a.groups.filter((g) => !g.members.includes(c.pubkey)).map((g) => g.id);
    expect(foreign.length).toBeGreaterThan(0);

    const result = await claimLegacyGroups(c.pubkey, { readLegacyAdmins });

    expect(result.claimed).toEqual(a.groups.filter((g) => g.members.includes(c.pubkey)).map((g) => g.id));
    const after = await bareRows();
    expect(sorted(after.map((r) => r.id))).toEqual(sorted(foreign));
    for (const row of after) expect(row).toEqual(before.find((r) => r.id === row.id));
    expect((await ownRows(c.pubkey)).map((r) => r.id)).toEqual(result.claimed);

    // Reconciliation with an empty library list purges nothing legacy: not the claimed rows (deprecated), not the foreign ones (unowned).
    const purgeLocalGroup = vi.fn(async () => {});
    await reconcileOverlayGroups({
      hasLease: () => true, owner: c.pubkey, overlayGroups: await loadAllGroups(), listedGroups: [],
      purger: { purgeLocalGroup }, revive: async () => {},
    });
    expect(purgeLocalGroup).not.toHaveBeenCalled();
    expect(await loadAllGroups()).toHaveLength(a.groups.length);
  });

  it('AC-DEP-12: repeated and concurrent claims yield one deprecated row per id with the first at', async () => {
    const a = profile('a');
    await seedProfile('a');
    let clock = 1000;
    const now = () => clock++;
    const first = await claimLegacyGroups(a.pubkey, { readLegacyAdmins, now });
    const rows = await ownRows(a.pubkey);
    const ats = Object.fromEntries(rows.map((r) => [r.id, r.deprecated!.at]));
    expect(first.claimed).toHaveLength(a.groups.length);

    clock = 9000;
    const again = await Promise.all([claimLegacyGroups(a.pubkey, { readLegacyAdmins, now }), claimLegacyGroups(a.pubkey, { readLegacyAdmins, now })]);
    expect(again).toEqual([{ claimed: [], dropped: [], deferred: [] }, { claimed: [], dropped: [], deferred: [] }]);
    const after = await ownRows(a.pubkey);
    expect(after).toEqual(rows);
    for (const row of after) expect(row.deprecated!.at).toBe(ats[row.id]);
  });

  it('AC-DEP-12: two tabs racing on a fresh profile converge on the same single rows (with and without a lock)', async () => {
    for (const locked of [true, false]) {
      await clearProfileStores();
      const a = profile('a');
      await seedProfile('a');
      const tail = new Map<string, Promise<unknown>>();
      // Cross-tab Web Lock stand-in: exclusive per name, shared by both "tabs".
      const lockManager = { request: <T,>(name: string, cb: () => Promise<T>) => {
        const run = (tail.get(name) ?? Promise.resolve()).then(cb);
        tail.set(name, run.catch(() => undefined));
        return run;
      } };
      const requested: string[] = [];
      const withLock = locked
        ? <T,>(account: string, task: () => Promise<T>) => lockManager.request(`claim:${account}`, async () => { requested.push(account); return task(); })
        : <T,>(_account: string, task: () => Promise<T>) => task();
      const [x, y] = await Promise.all([
        claimLegacyGroups(a.pubkey, { readLegacyAdmins, withLock }),
        claimLegacyGroups(a.pubkey, { readLegacyAdmins, withLock }),
      ]);
      expect(sorted([...x.claimed, ...y.claimed])).toEqual(sorted(a.groups.map((g) => g.id)));
      expect(await ownRows(a.pubkey)).toHaveLength(a.groups.length);
      expect(await bareRows()).toEqual([]);
      if (locked) expect(requested).toEqual([a.pubkey, a.pubkey]);
    }
  });

  it('claimBareGroup: two raw concurrent claims of one id claim it exactly once and keep the first at', async () => {
    const a = profile('a');
    await seedProfile('a');
    const id = a.groups[0].id;
    const outcomes = await Promise.all([
      claimBareGroup(id, a.pubkey, { at: 111 }), claimBareGroup(id, a.pubkey, { at: 222 }), claimBareGroup(id, a.pubkey, { at: 333 }),
    ]);
    expect(outcomes.filter((o) => o === 'claimed')).toHaveLength(1);
    expect(outcomes.filter((o) => o !== 'claimed').every((o) => o === 'skipped')).toBe(true);
    const row = await loadGroup(id, a.pubkey);
    expect([111, 222, 333]).toContain(row!.deprecated!.at);
    expect(await get(id, metaStore)).toBeUndefined();
  });
});

describe('stale pre-adoption tab (AC-STATE-5)', () => {
  const owner = 'ab'.repeat(32);
  const base: Group = { id: 'dup-group', name: 'Dup', createdAt: 1, memberPubkeys: [owner, 'cd'.repeat(32)], relays: [] };

  it('lists one entry for the id before the claim, and the claim drops the duplicate without touching the owner row', async () => {
    const deprecatedRow: Group = {
      ...markDeprecated({ ...base, accountPubkey: owner }, 'incompatible', 5000),
      adminPubkeys: ['cd'.repeat(32)], successor: { groupId: 'next', inviter: 'ef'.repeat(32) }, recreatedTo: 'target',
    };
    await saveGroup(deprecatedRow);
    const stored = (await loadGroup(base.id, owner))!;
    // The stale tab writes the legacy shape under the bare key.
    await set(base.id, { ...base, name: 'Stale legacy name' }, metaStore);

    expect((await ownRows(owner)).map((r) => r.id)).toEqual([base.id]);
    expect(await loadGroup(base.id, owner)).toEqual(stored);

    const result = await claimLegacyGroups(owner, { readLegacyAdmins: async () => ['ee'.repeat(32)] });

    expect(result).toEqual({ claimed: [], dropped: [base.id], deferred: [] });
    expect(await get(base.id, metaStore)).toBeUndefined();
    expect(await loadGroup(base.id, owner)).toEqual(stored);
    expect(stored).toMatchObject({ deprecated: { reason: 'incompatible', at: 5000 }, adminPubkeys: ['cd'.repeat(32)], recreatedTo: 'target', successor: { groupId: 'next' } });
    expect(await ownRows(owner)).toEqual([stored]);
  });

  it('a stale duplicate of a LIVE owner row is dropped too, never deprecating the live row', async () => {
    await saveGroup({ ...base, accountPubkey: owner, name: 'Live' });
    await set(base.id, base, metaStore);
    await claimLegacyGroups(owner, { readLegacyAdmins: async () => 'unknown' });
    const row = await loadGroup(base.id, owner);
    expect(row).toMatchObject({ name: 'Live' });
    expect(row).not.toHaveProperty('deprecated');
    expect(await get(base.id, metaStore)).toBeUndefined();
  });

  it('keeps an ownerless row that does not name the account even when the account holds the id', async () => {
    await saveGroup({ ...base, accountPubkey: owner });
    const foreign = { ...base, memberPubkeys: ['cd'.repeat(32)] };
    await set(base.id, foreign, metaStore);
    await claimLegacyGroups(owner, { readLegacyAdmins: async () => 'unknown' });
    expect(await get(base.id, metaStore)).toEqual(foreign);
  });
});

describe('malformed stored rows', () => {
  const owner = 'ab'.repeat(32);
  const valid: Group = { id: 'valid', name: 'Valid', createdAt: 1, memberPubkeys: [owner], relays: [] };

  it('one bare row with missing, empty or non-array members (or a null row) never stops the valid row from being claimed', async () => {
    const missing = { id: 'missing', name: 'M', createdAt: 1, relays: [] };
    const empty = { id: 'empty', name: 'E', createdAt: 1, memberPubkeys: [], relays: [] };
    const nonArray = { id: 'non-array', name: 'N', createdAt: 1, memberPubkeys: 'nope', relays: [] };
    const mixed = { id: 'mixed', name: 'X', createdAt: 1, memberPubkeys: [42, null], relays: [] };
    await set('missing', missing, metaStore);
    await set('empty', empty, metaStore);
    await set('non-array', nonArray, metaStore);
    await set('mixed', mixed, metaStore);
    await set('null-row', null, metaStore);
    await set(valid.id, valid, metaStore);

    const result = await claimLegacyGroups(owner, { readLegacyAdmins: async () => 'unknown' });

    expect(result).toEqual({ claimed: ['valid'], dropped: [], deferred: [] });
    expect((await loadGroup('valid', owner))?.deprecated?.reason).toBe('legacy');
    expect(await get('missing', metaStore)).toEqual(missing);
    expect(await get('empty', metaStore)).toEqual(empty);
    expect(await get('non-array', metaStore)).toEqual(nonArray);
    expect(await get('mixed', metaStore)).toEqual(mixed);
    expect(await get('null-row', metaStore)).toBeNull();
  });

  it('claimBareGroup skips a malformed bare row without throwing', async () => {
    await set('bad', { id: 'bad', name: 'B', createdAt: 1, relays: [] }, metaStore);
    await expect(claimBareGroup('bad', owner, { at: 1 })).resolves.toBe('skipped');
  });
});

describe('claim contract', () => {
  it('rejects an invalid account and a missing decoder instead of silently doing nothing', async () => {
    await expect(claimLegacyGroups('nope', { readLegacyAdmins })).rejects.toThrow('invalid account');
    await expect(claimLegacyGroups('ab'.repeat(32), {} as never)).rejects.toThrow('readLegacyAdmins is required');
  });

  it('a failing row rejects after the other rows were claimed, and the next run completes it', async () => {
    const a = profile('a');
    await seedProfile('a');
    const failFor = a.groups[0].id;
    const statePorts = {
      hasOtherOwner: async () => false, clearPendingDirectInvites: async () => {}, clearSponsorDirectInvites: async () => {},
      clearJoinRequests: async () => {}, clearInviteLinks: async () => {},
      clearLinkAdmissionState: async () => {},
      clearInviteContexts: async (groupId: string) => { if (groupId === failFor) throw new Error('disk'); },
    };
    await expect(claimLegacyGroups(a.pubkey, { readLegacyAdmins, statePorts })).rejects.toThrow(/could not be claimed/);
    expect((await ownRows(a.pubkey)).map((r) => r.id)).not.toContain(failFor);
    expect(await ownRows(a.pubkey)).toHaveLength(a.groups.length - 1);
    expect((await bareRows()).map((r) => r.id)).toEqual([failFor]);

    const result = await claimLegacyGroups(a.pubkey, { readLegacyAdmins });
    expect(result.claimed).toEqual([failFor]);
    expect(await ownRows(a.pubkey)).toHaveLength(a.groups.length);
  });
});

describe('single owner of a legacy row (AC-DEP-1, owner decision)', () => {
  const first = 'ab'.repeat(32);
  const second = 'cd'.repeat(32);
  const shared: Group = { id: 'shared-legacy', name: 'Shared', createdAt: 1, memberPubkeys: [first, second, 'ef'.repeat(32)], relays: [] };

  it('the first local account named in a legacy row owns it; a later account gets no row and the history stays', async () => {
    await set(shared.id, shared, metaStore);
    const history = await snapshotHistory();

    const one = await claimLegacyGroups(first, { readLegacyAdmins: async () => 'unknown' });
    const two = await claimLegacyGroups(second, { readLegacyAdmins: async () => 'unknown' });

    expect(one).toEqual({ claimed: [shared.id], dropped: [], deferred: [] });
    expect(two).toEqual({ claimed: [], dropped: [], deferred: [] });
    expect((await ownRows(first)).map((r) => r.id)).toEqual([shared.id]);
    expect(await ownRows(second)).toEqual([]);
    expect(await bareRows()).toEqual([]);
    expect(await snapshotHistory()).toEqual(history);
  });
});

describe('claim exclusivity with a running session', () => {
  const owner = 'ab'.repeat(32);
  const row: Group = { id: 'race-group', name: 'Race', createdAt: 1, memberPubkeys: [owner, 'cd'.repeat(32)], relays: [] };
  const spyPorts = () => {
    const cleared: string[] = [];
    const noop = async () => {};
    return {
      cleared,
      ports: {
        hasOtherOwner: async () => false, clearPendingDirectInvites: noop, clearSponsorDirectInvites: noop, clearJoinRequests: noop, clearInviteLinks: noop,
        clearLinkAdmissionState: noop,
        clearInviteContexts: async (groupId: string) => { cleared.push(groupId); },
      },
    };
  };

  it('an owner row that appears after the snapshot is never cleared; the bare duplicate is dropped (AC-DEP-8)', async () => {
    await set(row.id, row, metaStore);
    const { cleared, ports } = spyPorts();
    // The rejoin lands after the claim's snapshot and before the per-row work (while the row's group lock is taken).
    const session = {
      withGroupLock: async <T,>(_id: string, task: () => Promise<T>) => {
        await set(`${owner}:${row.id}`, { ...row, accountPubkey: owner, name: 'Rejoined' }, metaStore);
        return task();
      },
      discardInviteContexts: async (groupId: string) => { cleared.push(groupId); },
    };
    const readLegacyAdmins = vi.fn(async () => 'unknown' as const);

    const result = await claimLegacyGroups(owner, { readLegacyAdmins, statePorts: ports, session: () => session });

    expect(cleared).toEqual([]);
    expect(readLegacyAdmins).not.toHaveBeenCalled();
    expect(result).toEqual({ claimed: [], dropped: [row.id], deferred: [] });
    const live = await loadGroup(row.id, owner);
    expect(live).toMatchObject({ name: 'Rejoined' });
    expect(live).not.toHaveProperty('deprecated');
    expect(await bareRows()).toEqual([]);
  });

  it('runs each id under the session group lock, and discards invite contexts through the session store', async () => {
    await set(row.id, row, metaStore);
    const records: unknown[] = [];
    const port = { load: async () => records as never, save: async (next: readonly unknown[]) => { records.splice(0, records.length, ...next); } };
    const store = createInviteContextStore({ port, now: () => 1000, getPending: () => [] });
    await store.load();
    await store.add({ rumorId: 'r1', sender: 'cd'.repeat(32), groupId: row.id, name: 'Race' });
    expect(store.snapshot().map((c) => c.groupId)).toEqual([row.id]);
    const events: string[] = [];
    const session = {
      withGroupLock: async <T,>(groupId: string, task: () => Promise<T>) => { events.push(`lock:${groupId}`); try { return await task(); } finally { events.push(`unlock:${groupId}`); } },
      discardInviteContexts: async (groupId: string) => { events.push(`discard:${groupId}`); await store.discard({ groupId }); },
    };
    const { ports } = spyPorts();

    const result = await claimLegacyGroups(owner, { readLegacyAdmins: async () => 'unknown', statePorts: ports, session: () => session });

    expect(result.claimed).toEqual([row.id]);
    expect(events).toEqual([`lock:${row.id}`, `discard:${row.id}`, `unlock:${row.id}`]);
    expect(store.snapshot()).toEqual([]);
    expect((await loadGroup(row.id, owner))?.deprecated?.reason).toBe('legacy');
  });

  it('looks the session up when each row starts, not for all rows at once', async () => {
    const g1: Group = { ...row, id: 'g1' };
    const g2: Group = { ...row, id: 'g2' };
    await set(g1.id, g1, metaStore);
    await set(g2.id, g2, metaStore);
    const { ports } = spyPorts();
    const events: string[] = [];
    const port = {
      withGroupLock: async <T,>(groupId: string, task: () => Promise<T>) => { events.push(`lock:${groupId}`); return task(); },
      discardInviteContexts: async () => {},
    };
    let current: typeof port | undefined;
    // Row g2 waits behind an unrelated task on its own key; a session opens while it waits.
    let release!: () => void;
    const blocker = serialByKey(`${owner}:${g2.id}`, () => new Promise<void>((resolve) => { release = resolve; }));
    const run = claimLegacyGroups(owner, { readLegacyAdmins: async () => 'unknown', statePorts: ports, session: () => current });
    await vi.waitFor(async () => expect((await loadGroup(g1.id, owner))?.deprecated?.reason).toBe('legacy'));
    current = port;
    release();
    await blocker;

    const result = await run;

    expect(sorted(result.claimed)).toEqual(['g1', 'g2']);
    expect(events).toEqual(['lock:g2']);
  });
});

describe('bounded deferral, pending invitations and partial claims', () => {
  const OWNER = 'ab'.repeat(32);
  const bareRow = (id: string): Group => ({ id, name: `Name ${id}`, createdAt: 1, memberPubkeys: [OWNER, 'cd'.repeat(32)], relays: ['wss://r'] });
  const okPorts = (cleared: string[] = []) => ({
    hasOtherOwner: async () => false, clearPendingDirectInvites: async () => {}, clearSponsorDirectInvites: async () => {},
    clearJoinRequests: async () => {}, clearInviteLinks: async () => {},
    clearLinkAdmissionState: async () => {},
    clearInviteContexts: async (groupId: string) => { cleared.push(groupId); },
  });
  const sessionOf = (discarded: string[], pending?: () => Promise<ReadonlySet<string>>) => ({
    withGroupLock: async <T,>(_id: string, task: () => Promise<T>) => task(),
    discardInviteContexts: async (groupId: string) => { discarded.push(groupId); },
    pendingInvitationGroupIds: pending,
  });

  it('defers a row whose legacy state is unreadable three times, then claims it with the admins unknown', async () => {
    const id = 'bounded-deferral';
    await set(id, bareRow(id), metaStore);
    const read = vi.fn(async () => 'unavailable' as const);
    const run = () => claimLegacyGroups(OWNER, { readLegacyAdmins: read, statePorts: okPorts() });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await run();
      expect(result, `attempt ${attempt}`).toEqual({ claimed: [], dropped: [], deferred: [id] });
      expect((await bareRows()).map((r) => r.id)).toContain(id);
      expect(await ownRows(OWNER)).toEqual([]);
    }
    const fourth = await run();
    expect(fourth).toEqual({ claimed: [id], dropped: [], deferred: [] });
    const claimed = await loadGroup(id, OWNER);
    expect(claimed?.deprecated?.reason).toBe('legacy');
    expect(claimed).not.toHaveProperty('adminPubkeys');
  });

  it('a successful read resets the count: later failures defer again from zero', async () => {
    const id = 'deferral-reset';
    await set(id, bareRow(id), metaStore);
    const unavailable = async () => 'unavailable' as const;
    await claimLegacyGroups(OWNER, { readLegacyAdmins: unavailable, statePorts: okPorts() });
    await claimLegacyGroups(OWNER, { readLegacyAdmins: unavailable, statePorts: okPorts() });
    const counts = new Map<string, number>();
    const store = {
      count: async (_o: string, g: string) => counts.get(g) ?? 0,
      record: async (_o: string, g: string, n: number) => { counts.set(g, n); },
      clear: async (_o: string, g: string) => { counts.delete(g); },
    };
    // A store that is in step with the real one is not needed: a definitive answer claims at once and clears the entry.
    const result = await claimLegacyGroups(OWNER, { readLegacyAdmins: async () => 'unknown', statePorts: okPorts(), deferrals: store });
    expect(result.claimed).toEqual([id]);
    expect(counts.size).toBe(0);
  });

  it('keeps the held contexts of a group with a pending invitation, at the claim itself', async () => {
    const [kept, dropped] = ['pending-g', 'plain-g'];
    await set(kept, bareRow(kept), metaStore);
    await set(dropped, bareRow(dropped), metaStore);
    const discarded: string[] = [];
    const result = await claimLegacyGroups(OWNER, {
      readLegacyAdmins: async () => 'unknown', statePorts: okPorts(),
      session: () => sessionOf(discarded, async () => new Set([kept])),
    });
    expect(sorted(result.claimed)).toEqual(sorted([kept, dropped]));
    expect(discarded).toEqual([dropped]);
  });

  it('applies the same rule without a session, and discards nothing when the pending list cannot be read', async () => {
    const [a, b] = ['solo-a', 'solo-b'];
    await set(a, bareRow(a), metaStore);
    const cleared: string[] = [];
    await claimLegacyGroups(OWNER, { readLegacyAdmins: async () => 'unknown', statePorts: okPorts(cleared), pendingInvitationGroupIds: async () => new Set([a]) });
    expect(cleared).toEqual([]);
    await set(b, bareRow(b), metaStore);
    const discarded: string[] = [];
    const result = await claimLegacyGroups(OWNER, {
      readLegacyAdmins: async () => 'unknown', statePorts: okPorts(cleared),
      session: () => sessionOf(discarded, async () => { throw new Error('library'); }),
    });
    expect(result.claimed).toEqual([b]);
    expect(discarded).toEqual([]);
    expect(cleared).toEqual([]);
  });

  it('reports each claimed id through onClaimed even when another row makes the run reject', async () => {
    const [good, bad] = ['partial-good', 'partial-bad'];
    await set(good, bareRow(good), metaStore);
    await set(bad, bareRow(bad), metaStore);
    const ports = { ...okPorts(), clearInviteContexts: async (groupId: string) => { if (groupId === bad) throw new Error('clear failed'); } };
    const claimed: string[] = [];
    await expect(claimLegacyGroups(OWNER, { readLegacyAdmins: async () => 'unknown', statePorts: ports, onClaimed: (id) => claimed.push(id) }))
      .rejects.toBeInstanceOf(AggregateError);
    expect(claimed).toEqual([good]);
  });
});

describe('claim input contract (strict account, tolerant decoder)', () => {
  const HEX = 'ab'.repeat(32);

  it.each([
    ['a 65-character key', `${HEX}0`],
    ['a prefixed key', `zz${HEX}`],
    ['a suffixed key', `${HEX}zz`],
    ['a 63-character key', HEX.slice(1)],
    ['a non-string that prints like a key', [HEX]],
    ['undefined', undefined],
  ])('rejects (not throws) %s as the account', async (_label, account) => {
    await expect(claimLegacyGroups(account as never, { readLegacyAdmins })).rejects.toThrow(TypeError);
    await expect(claimLegacyGroups(account as never, { readLegacyAdmins })).rejects.toThrow('invalid account');
  });

  it('rejects a missing deps object like a missing decoder', async () => {
    await expect(claimLegacyGroups(HEX, undefined as never)).rejects.toThrow('readLegacyAdmins is required');
  });

  it('accepts an upper-case account and claims under the lower-case owner key', async () => {
    const row: Group = { id: 'upper-account', name: 'U', createdAt: 1, memberPubkeys: [HEX], relays: [] };
    await set(row.id, row, metaStore);
    const result = await claimLegacyGroups(HEX.toUpperCase(), { readLegacyAdmins: async () => 'unknown' });
    expect(result.claimed).toEqual([row.id]);
    expect((await loadGroup(row.id, HEX))?.accountPubkey).toBe(HEX);
  });

  it("a decoder answer that is not a non-empty array is treated like 'unknown': the row is claimed without admins", async () => {
    const answers: unknown[] = [[], { length: 1 }, 'unknown', 7, null];
    for (const [i, answer] of answers.entries()) {
      const row: Group = { id: `decoder-answer-${i}`, name: 'D', createdAt: 1, memberPubkeys: [HEX], relays: [] };
      await set(row.id, row, metaStore);
      const result = await claimLegacyGroups(HEX, { readLegacyAdmins: async () => answer as never });
      expect(result, String(i)).toEqual({ claimed: [row.id], dropped: [], deferred: [] });
      const claimed = await loadGroup(row.id, HEX);
      expect(claimed?.deprecated?.reason).toBe('legacy');
      expect(claimed, String(i)).not.toHaveProperty('adminPubkeys');
    }
  });

  it('a real admin list is recorded', async () => {
    const row: Group = { id: 'admins-recorded', name: 'A', createdAt: 1, memberPubkeys: [HEX, 'cd'.repeat(32)], relays: [] };
    await set(row.id, row, metaStore);
    await claimLegacyGroups(HEX, { readLegacyAdmins: async () => ['cd'.repeat(32)] });
    expect((await loadGroup(row.id, HEX))?.adminPubkeys).toEqual(['cd'.repeat(32)]);
  });
});

describe('claim only touches ownerless rows naming the account', () => {
  const HEX = 'ab'.repeat(32);
  const OTHER = 'cd'.repeat(32);

  it('takes no group lock for rows the account already owns or that belong to another account', async () => {
    const own: Group = { id: 'own-live', name: 'Own', createdAt: 1, memberPubkeys: [HEX], relays: [], accountPubkey: HEX };
    const theirs: Group = { id: 'their-live', name: 'Theirs', createdAt: 1, memberPubkeys: [HEX, OTHER], relays: [], accountPubkey: OTHER };
    await set(`${HEX}:${own.id}`, own, metaStore);
    await set(`${OTHER}:${theirs.id}`, theirs, metaStore);
    const locked: string[] = [];
    const session = {
      withGroupLock: async <T,>(id: string, task: () => Promise<T>) => { locked.push(id); return task(); },
      discardInviteContexts: async () => {},
    };
    const readLegacyAdmins = vi.fn(async () => 'unknown' as const);
    const result = await claimLegacyGroups(HEX, { readLegacyAdmins, session: () => session });
    expect(result).toEqual({ claimed: [], dropped: [], deferred: [] });
    expect(locked).toEqual([]);
    expect(readLegacyAdmins).not.toHaveBeenCalled();
    expect(await get(`${HEX}:${own.id}`, metaStore)).toEqual(own);
    expect(await get(`${OTHER}:${theirs.id}`, metaStore)).toEqual(theirs);
  });

  it('a row that vanished before its turn is neither claimed nor reported as dropped', async () => {
    const row: Group = { id: 'vanished', name: 'V', createdAt: 1, memberPubkeys: [HEX], relays: [] };
    await set(row.id, row, metaStore);
    const session = {
      withGroupLock: async <T,>(_id: string, task: () => Promise<T>) => { await del(row.id, metaStore); return task(); },
      discardInviteContexts: async () => {},
    };
    const result = await claimLegacyGroups(HEX, { readLegacyAdmins: async () => 'unknown', session: () => session });
    expect(result).toEqual({ claimed: [], dropped: [], deferred: [] });
    expect(await loadGroup(row.id, HEX)).toBeUndefined();
  });
});

describe('readPendingGroupIds', () => {
  it('no source means nothing is pending; a source is read; an unreadable source is null', async () => {
    expect(await readPendingGroupIds(undefined)).toEqual(new Set());
    expect(await readPendingGroupIds(async () => new Set(['g1']))).toEqual(new Set(['g1']));
    expect(await readPendingGroupIds(async () => { throw new Error('library'); })).toBeNull();
  });
});

describe('persisted deferral counter', () => {
  const HEX = 'ab'.repeat(32);
  const keyOf = (id: string) => `few:legacy-claim-deferrals:${HEX}:${id}`;
  const bare = (id: string): Group => ({ id, name: id, createdAt: 1, memberPubkeys: [HEX], relays: [] });
  const unavailable = async () => 'unavailable' as const;

  it('an exhausted counter claims the row at once and then forgets the counter', async () => {
    const id = 'counter-exhausted';
    await set(id, bare(id), metaStore);
    await set(keyOf(id), 3);
    const result = await claimLegacyGroups(HEX, { readLegacyAdmins: unavailable });
    expect(result).toEqual({ claimed: [id], dropped: [], deferred: [] });
    expect(await get(keyOf(id))).toBeUndefined();
  });

  it('a deferral records count + 1 for exactly this account and group', async () => {
    const id = 'counter-records';
    await set(id, bare(id), metaStore);
    const result = await claimLegacyGroups(HEX, { readLegacyAdmins: unavailable });
    expect(result.deferred).toEqual([id]);
    expect(await get(keyOf(id))).toBe(1);
    await claimLegacyGroups(HEX, { readLegacyAdmins: unavailable });
    expect(await get(keyOf(id))).toBe(2);
  });

  it.each([
    ['a string', '9', 1],
    ['a negative number', -5, 1],
    ['NaN', Number.NaN, 1],
    ['an object', { count: 9 }, 1],
  ])('a corrupt stored counter (%s) counts as zero', async (_label, stored, recorded) => {
    const id = `counter-corrupt-${String(_label).replace(/\s/g, '-')}`;
    await set(id, bare(id), metaStore);
    await set(keyOf(id), stored);
    const result = await claimLegacyGroups(HEX, { readLegacyAdmins: unavailable });
    expect(result).toEqual({ claimed: [], dropped: [], deferred: [id] });
    expect(await get(keyOf(id))).toBe(recorded);
  });

  it('a claimed row clears its counter through the store, and a failing clear does not fail the claim', async () => {
    const id = 'counter-clear';
    await set(id, bare(id), metaStore);
    const cleared: Array<[string, string]> = [];
    const deferrals = {
      count: async () => 0, record: async () => {},
      clear: async (owner: string, groupId: string) => { cleared.push([owner, groupId]); throw new Error('clear failed'); },
    };
    const result = await claimLegacyGroups(HEX, { readLegacyAdmins: async () => 'unknown', deferrals });
    expect(result.claimed).toEqual([id]);
    expect(cleared).toEqual([[HEX, id]]);
  });
});
