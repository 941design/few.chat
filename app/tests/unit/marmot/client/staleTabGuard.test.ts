// @vitest-environment node
/**
 * AC-VER-2/3/4 over real collaborators: the real StoreWipeGuard with the real published-build guard, the real
 * lifecycle, the real wipe checkpoint, overlay, deprecation plan and library memory store. Only the client
 * bootstrap is a stub (it raises `storeIncompatible` while the library store holds no incompatible marker, as a
 * store written by another build would) and `/version.json` is a controllable fetch.
 *
 * Retry semantics under test: a refused wipe ends the bootstrap `unsupported` with the refusal reason and uses up
 * no attempt. `stale-build` is terminal for the page load (only a reload resolves it; no retry). `unverifiable`
 * bootstraps again after `refusalRetryMs` (exponential backoff); the first retry whose check passes wipes once
 * and the state recovers to `held`.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryPersistence, createMemoryStorage } from '@941design/marmot/storage/memory';
import {
  createPublishedBuildGuard, createStoreWipeGuard, startAccountLifecycle,
  type AccountClient, type AccountLifecycleOptions, type BootstrapInput, type IncompatibleWipePlan, type LeaseState,
} from '@/src/lib/marmot/client';
import { claimLegacyGroups, createIncompatibleWipePlan, deprecateAccountRows } from '@/src/lib/marmot/deprecation';
import { groupSessionWipeCheckpoint } from '@/src/lib/marmot/groupSessionWipeCheckpoint';
import { loadGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { createAccountHistoryStore } from '@/src/lib/marmot/history';

const hex = (n: number) => n.toString(16).padStart(64, '0');
let counter = 1;

function world() {
  const n = counter++;
  return { account: hex(0xa000 + n), peer: hex(0xb000 + n), g1: `s6-${n}-g1`, g2: `s6-${n}-g2` };
}
type World = ReturnType<typeof world>;

async function seed(w: World) {
  for (const id of [w.g1, w.g2]) {
    await saveGroup({ id, name: id, createdAt: 1, memberPubkeys: [w.account, w.peer], relays: ['wss://r'], accountPubkey: w.account });
    await createAccountHistoryStore(w.account).nextSeq(id);
  }
}

async function untouched(w: World) {
  for (const id of [w.g1, w.g2]) {
    expect((await loadGroup(id, w.account))?.deprecated, id).toBeUndefined();
    // `nextSeq` is monotonic and a history clear resets it to 1: seeded once, so the next value is 2.
    expect(await createAccountHistoryStore(w.account).nextSeq(id), id).toBe(2);
  }
}

const realPlan = (): IncompatibleWipePlan => createIncompatibleWipePlan({
  claim: (account) => claimLegacyGroups(account, { readLegacyAdmins: async () => 'unknown' }),
  deprecate: (account) => deprecateAccountRows(account, 'incompatible', {}),
});

/** One tab: a lifecycle over the shared persistence, with its own bundle id and view of `/version.json`. */
function openTab(w: World, persistence: ReturnType<typeof createMemoryPersistence>, tab: {
  bundled: string; published: () => string | null; refusalRetryMs?: number;
  /** The incompatibility surfaces only after bootstrap returned `ready` and the lease is held (monitoring path). */
  midSession?: boolean;
}) {
  const states: LeaseState[] = [];
  const fetches = vi.fn(async () => tab.published());
  const plan = realPlan();
  const deprecate = vi.fn((account: string) => plan.deprecateAccount(account));
  const start: NonNullable<AccountLifecycleOptions['start']> = async (input) => {
    const stores = await createMemoryStorage({ persistence }).openForWrite(w.account);
    try {
      await input.beforeClientConstruction!(stores);
      if (tab.midSession && (await stores.account.wipeMarker())?.reason !== 'incompatible') {
        // Ready first; the store is found incompatible while held. Teardown runs `beforeStoresClose` like the real client.
        let leased = true;
        setTimeout(() => {
          leased = false;
          input.clientEvents.storeIncompatible({ error: new Error('written by another build') } as never);
        }, 20);
        return {
          status: 'ready',
          account: {
            handle: { leaseHeld: () => leased }, ensure: { keyPackage: 'present' },
            teardown: async () => { try { await input.beforeStoresClose!(stores); } finally { await stores.close(); } },
          } as unknown as AccountClient,
        };
      }
      if ((await stores.account.wipeMarker())?.reason !== 'incompatible') {
        input.clientEvents.storeIncompatible({ error: new Error('written by another build') } as never);
        await input.beforeStoresClose!(stores);
        return { status: 'aborted' };
      }
      return {
        status: 'ready',
        account: { handle: { leaseHeld: () => true }, ensure: { keyPackage: 'present' }, teardown: async () => {} } as unknown as AccountClient,
      };
    } finally {
      if (!tab.midSession) await stores.close();
    }
  };
  const lifecycle = startAccountLifecycle({
    makeInput: (signal) => ({ signal, clientEvents: { storeIncompatible: () => {} } }) as unknown as BootstrapInput,
    start,
    wipeGuard: createStoreWipeGuard({
      buildGuard: createPublishedBuildGuard({ production: true, bundledBuildId: tab.bundled, fetchPublishedBuildId: fetches }),
    }),
    incompatibleWipe: { deprecateAccount: deprecate },
    wipeCheckpoint: groupSessionWipeCheckpoint,
    onState: (state) => states.push(state),
    onError: (error) => { throw error; },
    pollMs: 2,
    startupRetryMs: 2,
    refusalRetryMs: tab.refusalRetryMs ?? 5,
  });
  return { states, lifecycle, fetches, deprecate };
}

async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const libraryMarker = async (persistence: ReturnType<typeof createMemoryPersistence>, w: World) => {
  const stores = await createMemoryStorage({ persistence }).openForWrite(w.account);
  try { return await stores.account.wipeMarker(); } finally { await stores.close(); }
};

describe('AC-VER-3: the two-tab scenario', () => {
  it('a stale tab A (bundle N, published N+1) refuses: nothing is checkpointed, deprecated, cleared or wiped; it shows stale-build', async () => {
    const w = world();
    await seed(w);
    const persistence = createMemoryPersistence();
    const checkpointWrite = vi.spyOn(groupSessionWipeCheckpoint, 'write');
    const tabA = openTab(w, persistence, { bundled: 'N', published: () => 'N+1' });
    try {
      await until(() => tabA.states.some((s) => s.state === 'unsupported'));
      expect(tabA.states).toEqual([{ state: 'unsupported', reason: 'stale-build' }]);
      expect(tabA.fetches).toHaveBeenCalled();
      expect(tabA.deprecate).not.toHaveBeenCalled();
      expect(checkpointWrite).not.toHaveBeenCalled();
      expect(await groupSessionWipeCheckpoint.read(w.account)).toBeUndefined();
      expect(await libraryMarker(persistence, w)).toBeFalsy();
      await untouched(w);
    } finally {
      await tabA.lifecycle.stop();
      checkpointWrite.mockRestore();
    }
  });

  it('stale-build is terminal for the page load: no retry, still touching nothing', async () => {
    const w = world();
    await seed(w);
    const persistence = createMemoryPersistence();
    const tabA = openTab(w, persistence, { bundled: 'N', published: () => 'N+1', refusalRetryMs: 2 });
    try {
      await until(() => tabA.states.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(tabA.fetches).toHaveBeenCalledTimes(1);
      expect(tabA.states).toEqual([{ state: 'unsupported', reason: 'stale-build' }]);
      expect(tabA.deprecate).not.toHaveBeenCalled();
      expect(await libraryMarker(persistence, w)).toBeFalsy();
    } finally {
      await tabA.lifecycle.stop();
    }
  });

  it('a stale tab whose incompatibility surfaces after ready/held (monitoring path) ends stale-build, touching nothing', async () => {
    const w = world();
    await seed(w);
    const persistence = createMemoryPersistence();
    const checkpointWrite = vi.spyOn(groupSessionWipeCheckpoint, 'write');
    const tabA = openTab(w, persistence, { bundled: 'N', published: () => 'N+1', midSession: true });
    try {
      await until(() => tabA.states.some((s) => s.state === 'unsupported'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(tabA.states.map((s) => s.state === 'unsupported' ? s.reason : s.state)).toEqual(['held', 'waiting', 'stale-build']);
      expect(tabA.fetches).toHaveBeenCalledTimes(1);
      expect(tabA.deprecate).not.toHaveBeenCalled();
      expect(checkpointWrite).not.toHaveBeenCalled();
      expect(await groupSessionWipeCheckpoint.read(w.account)).toBeUndefined();
      expect(await libraryMarker(persistence, w)).toBeFalsy();
      await untouched(w);
    } finally {
      await tabA.lifecycle.stop();
      checkpointWrite.mockRestore();
    }
  });

  it('the current tab B (bundle N+1) passes the same check, wipes once and deprecates the rows, keeping their history', async () => {
    const w = world();
    await seed(w);
    const persistence = createMemoryPersistence();
    const tabB = openTab(w, persistence, { bundled: 'N+1', published: () => 'N+1' });
    try {
      await until(() => tabB.states.some((s) => s.state === 'held'));
      expect((await libraryMarker(persistence, w))?.reason).toBe('incompatible');
      for (const id of [w.g1, w.g2]) {
        expect((await loadGroup(id, w.account))?.deprecated?.reason, id).toBe('incompatible');
        // History is kept (AC-DEP-9): the sequence was not reset to 1.
        expect(await createAccountHistoryStore(w.account).nextSeq(id), id).toBe(2);
      }
    } finally {
      await tabB.lifecycle.stop();
    }
  });
});

describe('AC-VER-4: refusal reasons and retry within the same page load', () => {
  it('an unreadable /version.json ends bootstrap unsupported as unverifiable, then a later passing check wipes once and recovers to held', async () => {
    const w = world();
    await seed(w);
    const persistence = createMemoryPersistence();
    let published: string | null = null;
    const tab = openTab(w, persistence, { bundled: 'N', published: () => published });
    try {
      await until(() => tab.states.some((s) => s.state === 'unsupported'));
      expect(tab.states).toEqual([{ state: 'unsupported', reason: 'unverifiable' }]);
      expect(tab.deprecate).not.toHaveBeenCalled();
      expect(await libraryMarker(persistence, w)).toBeFalsy();

      published = 'N';
      await until(() => tab.states.some((s) => s.state === 'held'));
      expect(tab.states.map((s) => s.state === 'unsupported' ? s.reason : s.state)).toEqual(['unverifiable', 'held']);
      expect((await loadGroup(w.g1, w.account))?.deprecated?.reason).toBe('incompatible');
      expect((await libraryMarker(persistence, w))?.reason).toBe('incompatible');
    } finally {
      await tab.lifecycle.stop();
    }
  });

  it('unverifiable keeps retrying while unreadable (without touching anything) and recovers once the answer is readable', async () => {
    const w = world();
    await seed(w);
    const persistence = createMemoryPersistence();
    let published: string | null = null;
    const tab = openTab(w, persistence, { bundled: 'N', published: () => published });
    try {
      await until(() => tab.fetches.mock.calls.length >= 3);
      expect(tab.states).toEqual([{ state: 'unsupported', reason: 'unverifiable' }]);
      expect(tab.deprecate).not.toHaveBeenCalled();
      published = 'N';
      await until(() => tab.states.some((s) => s.state === 'held'));
      expect((await libraryMarker(persistence, w))?.reason).toBe('incompatible');
    } finally {
      await tab.lifecycle.stop();
    }
  });

  it('stop() ends a lifecycle that is waiting to retry an unverifiable build without waiting out the retry delay', async () => {
    const w = world();
    await seed(w);
    const tab = openTab(w, createMemoryPersistence(), { bundled: 'N', published: () => null, refusalRetryMs: 3_600_000 });
    await until(() => tab.states.length === 1);
    expect(tab.states).toEqual([{ state: 'unsupported', reason: 'unverifiable' }]);
    const started = Date.now();
    await tab.lifecycle.stop();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(tab.fetches).toHaveBeenCalledTimes(1);
    expect(tab.states).toHaveLength(1);
  });
});
