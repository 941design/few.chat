import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPublishedBuildId } from '@/src/lib/publishedBuild';
import { proceedBuildGuard } from '../../helpers/proceedBuildGuard';
import type { WritableStores } from '@941design/marmot/storage';
import {
  type BuildGuard,
  createPublishedBuildGuard,
  createStoreWipeGuard,
  startAccountLifecycle,
  type AccountClient,
  type AccountLifecycleOptions,
  type BootstrapInput,
  type LeaseState,
} from '@/src/lib/marmot/client';

const pollMs = 10;
const abortSignal = () => new AbortController().signal;
const makeInput = (signal = abortSignal()) => ({
  signal,
  clientEvents: { storeIncompatible: () => {} },
}) as unknown as BootstrapInput;

function fakeStores(held: () => boolean, trace: string[]) {
  let marker: any;
  return {
    lease: { get held() { return held(); } },
    account: {
      account: 'account',
      wipeMarker: vi.fn(async () => marker),
      wipe: vi.fn(async (_opts: unknown) => { trace.push('wipe'); marker = { at: Date.now(), reason: 'incompatible', engine: 'e', tsMls: 't' }; return marker; }),
    },
  } as unknown as WritableStores;
}

type Start = NonNullable<AccountLifecycleOptions['start']>;
function rig(start: Start, deprecateAccount = vi.fn(async (_pubkey: string) => {}), isCurrent?: () => boolean, buildGuard: BuildGuard = proceedBuildGuard) {
  const states: LeaseState[] = [];
  const onError = vi.fn();
  const intents = new Map<string, any>();
  const wipeCheckpoint = { read: async (pk: string) => intents.get(pk), write: async (pk: string, previousMarker: any) => { intents.set(pk, { previousMarker }); }, clear: async (pk: string) => { intents.delete(pk); } };
  const lifecycle = startAccountLifecycle({
    makeInput,
    start,
    wipeGuard: createStoreWipeGuard({ buildGuard }),
    onState: (state) => states.push(state),
    onError,
    isCurrent,
    incompatibleWipe: { deprecateAccount },
    wipeCheckpoint,
    pollMs,
    startupRetryMs: 20,
    keyPackageRetryMs: 50,
  });
  return { states, lifecycle, deprecateAccount, onError, wipeCheckpoint };
}

afterEach(() => vi.useRealTimers());

describe('Account lifecycle', () => {
  it('resolves whenReady in the waiting tab and takes over after the first lease is released', async () => {
    vi.useFakeTimers();
    let held = false;
    const actions: string[] = [];
    const start: Start = async () => {
      if (held) return { status: 'lease-held' };
      held = true;
      const account = {
        handle: { leaseHeld: () => held },
        ensure: { keyPackage: 'present' },
        async teardown() {
          actions.push('dispose', 'close');
          held = false;
        },
      } as AccountClient;
      return { status: 'ready', account };
    };

    const first = rig(start);
    await first.lifecycle.whenReady();
    const second = rig(start);
    await second.lifecycle.whenReady();
    expect(first.states.map(({ state }) => state)).toEqual(['held']);
    expect(second.states).toEqual([{ state: 'waiting' }]);
    await vi.advanceTimersByTimeAsync(4 * pollMs);
    expect(second.states).toEqual([{ state: 'waiting' }]);

    await first.lifecycle.stop();
    await vi.advanceTimersByTimeAsync(pollMs);
    expect(second.states.map(({ state }) => state)).toEqual(['waiting', 'held']);
    await second.lifecycle.stop();
    expect(actions).toEqual(['dispose', 'close', 'dispose', 'close']);
  });

  it.each(['signer-timeout', 'startup'] as const)('recovers from a transient %s without a reload', async (reason) => {
    vi.useFakeTimers();
    const account = {
      handle: { leaseHeld: () => true },
      ensure: { keyPackage: 'present', inboxRelayList: 'ok' },
      teardown: vi.fn(async () => {}),
    } as unknown as AccountClient;
    const start = vi.fn<Start>().mockResolvedValue({ status: 'ready', account });
    if (reason === 'signer-timeout') start.mockResolvedValueOnce({ status: 'signer-timeout' });
    else start.mockRejectedValueOnce(new Error('temporary startup failure'));

    const { states, lifecycle } = rig(start);
    await lifecycle.whenReady();
    expect(states).toEqual([{ state: 'retrying', reason }]);
    await vi.advanceTimersByTimeAsync(19);
    expect(start).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(states).toEqual([{ state: 'retrying', reason }, { state: 'held', account }]);
    await lifecycle.stop();
    expect(account.teardown).toHaveBeenCalledOnce();
  });

  it('retries a failed inbox relay list while leased and stops trying once it succeeds', async () => {
    vi.useFakeTimers();
    const failure = new Error('relay lookup timed out');
    const retryInboxRelayList = vi.fn<() => Promise<void>>().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const account = {
      handle: { leaseHeld: () => true },
      ensure: { keyPackage: 'present', inboxRelayList: 'failed' },
      retryInboxRelayList,
      teardown: vi.fn(async () => {}),
    } as unknown as AccountClient;
    const { lifecycle, onError } = rig(async () => ({ status: 'ready', account }));
    await lifecycle.whenReady();
    await vi.advanceTimersByTimeAsync(200);
    expect(retryInboxRelayList).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
    await lifecycle.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(retryInboxRelayList).toHaveBeenCalledTimes(2);
  });

  it('refuses to construct a client when a device reset completes during lease acquisition', async () => {
    vi.useFakeTimers();
    let current = true;
    let leaseAcquired = false;
    const createClient = vi.fn();
    const close = vi.fn();
    const stores = fakeStores(() => leaseAcquired, []);
    const start = vi.fn<Start>(async (input) => {
      if (!leaseAcquired) return { status: 'lease-held' };
      // A waiting tab may get the lease before its account-change event is delivered.
      current = false;
      try {
        await input.beforeClientConstruction!(stores);
        createClient();
        return { status: 'aborted' };
      } finally {
        close();
      }
    });
    const { lifecycle, states } = rig(start, undefined, () => current);
    await lifecycle.whenReady();
    leaseAcquired = true;
    await vi.advanceTimersByTimeAsync(4 * pollMs);
    expect(createClient).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledTimes(2);
    expect(states).toEqual([{ state: 'waiting' }, { state: 'unsupported', reason: 'startup' }]);
    await lifecycle.stop();
  });

  it('wipes after disposal and before lease release, restarts once, then reports unsupported', async () => {
    vi.useFakeTimers();
    const trace: string[] = [];
    const stores = fakeStores(() => true, trace);
    const start: Start = async (input) => {
      trace.push('client');
      input.clientEvents.storeIncompatible({} as never);
      expect(input.signal?.aborted).toBe(true);
      trace.push('dispose');
      await input.beforeStoresClose!(stores);
      trace.push('close');
      return { status: 'aborted' };
    };
    const deprecate = vi.fn(async (_pubkey: string) => { trace.push('deprecate'); });
    const { states, lifecycle } = rig(start, deprecate);

    await vi.advanceTimersByTimeAsync(pollMs);
    await lifecycle.whenReady();
    // Amended for the deprecating wipe (AC-DEP-4): rows are deprecated BEFORE the library wipe (and again,
    // idempotently, by the resume tail after it); nothing is cleared wholesale.
    expect(trace).toEqual(['client', 'dispose', 'deprecate', 'wipe', 'deprecate', 'close', 'client', 'dispose', 'close']);
    expect(stores.account.wipe).toHaveBeenCalledExactlyOnceWith({ reason: 'incompatible' });
    expect(deprecate.mock.calls).toEqual([['account'], ['account']]);
    expect(states).toEqual([{ state: 'unsupported', reason: 'store-incompatible' }]);
    await lifecycle.stop();
  });

  it('does not run the cleanup tail or restart if the library wipe fails', async () => {
    vi.useFakeTimers();
    const stores = fakeStores(() => true, []);
    const failure = new Error('IDB unavailable');
    vi.mocked(stores.account.wipe).mockRejectedValue(failure);
    const start = vi.fn<Start>(async (input) => {
      input.clientEvents.storeIncompatible({} as never);
      await input.beforeStoresClose!(stores);
      return { status: 'aborted' };
    });
    const { states, lifecycle, deprecateAccount, onError } = rig(start);
    await lifecycle.whenReady();
    await vi.advanceTimersByTimeAsync(3 * pollMs);
    expect(states).toEqual([{ state: 'unsupported', reason: 'store-incompatible' }]);
    // Only the pre-wipe deprecation ran; the post-wipe tail never did.
    expect(deprecateAccount).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(start).toHaveBeenCalledTimes(1);
    await lifecycle.stop();
  });

  it('never restarts if close fails after a successful wipe', async () => {
    const stores = fakeStores(() => true, []);
    const failure = new Error('close failed');
    const start = vi.fn<Start>(async (input) => {
      input.clientEvents.storeIncompatible({} as never);
      await input.beforeStoresClose!(stores);
      throw failure;
    });
    const { states, lifecycle, onError } = rig(start);
    await lifecycle.whenReady();
    expect(start).toHaveBeenCalledTimes(1);
    expect(states).toEqual([{ state: 'unsupported', reason: 'store-incompatible' }]);
    expect(onError).toHaveBeenCalledWith(failure);
    await lifecycle.stop();
  });

  it('reacquires the lease after teardown rejects the read that reported incompatibility', async () => {
    vi.useFakeTimers();
    const trace: string[] = [];
    const stores = fakeStores(() => true, trace);
    const failure = new Error('incompatible envelope');
    const start = vi.fn<Start>(async (input) => {
      if (trace.includes('closed')) {
        return { status: 'ready', account: {
          handle: { leaseHeld: () => true },
          ensure: { keyPackage: 'present' },
          teardown: async () => {},
        } as unknown as AccountClient };
      }
      input.clientEvents.storeIncompatible({ error: failure } as never);
      trace.push('disposed');
      await input.beforeStoresClose!(stores);
      trace.push('closed');
      throw failure;
    });
    const { states, lifecycle, deprecateAccount, onError } = rig(start);
    await vi.advanceTimersByTimeAsync(pollMs);
    await lifecycle.whenReady();
    expect(states.map(({ state }) => state)).toEqual(['held']);
    expect(trace).toEqual(['disposed', 'wipe', 'closed']);
    expect(start).toHaveBeenCalledTimes(2);
    expect(deprecateAccount.mock.calls).toEqual([['account'], ['account']]);
    expect(onError).not.toHaveBeenCalled();
    await lifecycle.stop();
  });

  it('a build-guard refusal on a start that rejects with the incompatible error is handled as a refusal, then a passing check wipes once', async () => {
    vi.useFakeTimers();
    const trace: string[] = [];
    const stores = fakeStores(() => true, trace);
    const failure = new Error('incompatible envelope');
    const verdicts: Array<'unverifiable' | 'proceed'> = ['unverifiable', 'proceed'];
    const start = vi.fn<Start>(async (input) => {
      if (trace.includes('wipe')) {
        return { status: 'ready', account: {
          handle: { leaseHeld: () => true }, ensure: { keyPackage: 'present' }, teardown: async () => {},
        } as unknown as AccountClient };
      }
      input.clientEvents.storeIncompatible({ error: failure } as never);
      await input.beforeStoresClose!(stores);
      throw failure;
    });
    const { states, lifecycle, deprecateAccount, onError } = rig(start, undefined, undefined, { check: async () => verdicts.shift()! });
    await lifecycle.whenReady();
    expect(states).toEqual([{ state: 'unsupported', reason: 'unverifiable' }]);
    expect(onError).not.toHaveBeenCalled();
    expect(deprecateAccount).not.toHaveBeenCalled();
    expect(trace).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000 + pollMs);
    expect(states.map((s) => s.state === 'unsupported' ? s.reason : s.state)).toEqual(['unverifiable', 'held']);
    expect(trace).toEqual(['wipe']);
    expect(onError).not.toHaveBeenCalled();
    await lifecycle.stop();
  });

  it('stop() while the build guard is pending: no checkpoint, deprecation or wipe', async () => {
    const stores = fakeStores(() => true, []);
    let release!: () => void;
    const buildGuard: BuildGuard = { check: () => new Promise((resolve) => { release = () => resolve('proceed'); }) };
    let guardReached!: () => void;
    const reached = new Promise<void>((resolve) => { guardReached = resolve; });
    const start = vi.fn<Start>(async (input) => {
      input.clientEvents.storeIncompatible({} as never);
      const closing = input.beforeStoresClose!(stores);
      guardReached();
      await closing;
      return { status: 'aborted' };
    });
    const { states, lifecycle, deprecateAccount, wipeCheckpoint } = rig(start, undefined, undefined, buildGuard);
    const write = vi.spyOn(wipeCheckpoint, 'write');
    await reached;
    const stopped = lifecycle.stop();
    release();
    await stopped;
    expect(write).not.toHaveBeenCalled();
    expect(deprecateAccount).not.toHaveBeenCalled();
    expect(stores.account.wipe).not.toHaveBeenCalled();
    expect(states).toEqual([]);
  });

  it('a build guard that throws leaves the lifecycle unsupported (store-incompatible) with the error reported, nothing touched', async () => {
    const stores = fakeStores(() => true, []);
    const failure = new Error('guard exploded');
    const start = vi.fn<Start>(async (input) => {
      input.clientEvents.storeIncompatible({} as never);
      await input.beforeStoresClose!(stores);
      return { status: 'aborted' };
    });
    const { states, lifecycle, deprecateAccount, onError } = rig(start, undefined, undefined, { check: async () => { throw failure; } });
    await lifecycle.whenReady();
    expect(states).toEqual([{ state: 'unsupported', reason: 'store-incompatible' }]);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(deprecateAccount).not.toHaveBeenCalled();
    expect(stores.account.wipe).not.toHaveBeenCalled();
    await lifecycle.stop();
  });

  it('retries an unverifiable build with exponential backoff (60 s, 120 s, 240 s, ...) capped at 600 s', async () => {
    vi.useFakeTimers();
    const stores = fakeStores(() => true, []);
    const start = vi.fn<Start>(async (input) => {
      input.clientEvents.storeIncompatible({} as never);
      await input.beforeStoresClose!(stores);
      return { status: 'aborted' };
    });
    const { states, lifecycle } = rig(start, undefined, undefined, { check: async () => 'unverifiable' });
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(1);
    const gaps = [60_000, 120_000, 240_000, 480_000, 600_000, 600_000];
    let calls = 1;
    for (const gap of gaps) {
      await vi.advanceTimersByTimeAsync(gap - 1);
      expect(start).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      calls++;
      expect(start).toHaveBeenCalledTimes(calls);
    }
    expect(states).toEqual([{ state: 'unsupported', reason: 'unverifiable' }]);
    await lifecycle.stop();
  });

  it.each(['ready', 'lease-held'] as const)(
    'an unverifiable backoff grown to 240 s resets to 60 s once a retry reaches %s, before a fresh unverifiable refusal',
    async (recovery) => {
      vi.useFakeTimers();
      const stores = fakeStores(() => true, []);
      let leased = true;
      const account = { handle: { leaseHeld: () => leased }, ensure: { keyPackage: 'present' }, teardown: vi.fn(async () => {}) } as unknown as AccountClient;
      const refuse = async (input: BootstrapInput) => {
        input.clientEvents.storeIncompatible({} as never);
        await input.beforeStoresClose!(stores);
        return { status: 'aborted' } as const;
      };
      let call = 0;
      const start = vi.fn<Start>(async (input) => {
        call++;
        if (call === 3) return recovery === 'ready' ? { status: 'ready', account } : { status: 'lease-held' };
        return refuse(input);
      });
      const { lifecycle } = rig(start, undefined, undefined, { check: async () => 'unverifiable' });
      await vi.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(start).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(start).toHaveBeenCalledTimes(3);
      // The recovery attempt is over (the held lease is released / the waiting poll elapses); call 4 is a fresh refusal.
      leased = false;
      await vi.advanceTimersByTimeAsync(5 * pollMs);
      expect(start).toHaveBeenCalledTimes(4);
      // The backoff restarted at 60 s (not the grown 240 s).
      await vi.advanceTimersByTimeAsync(59_000);
      expect(start).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(start).toHaveBeenCalledTimes(5);
      await lifecycle.stop();
    },
  );

  it('a refusal followed by a teardown error is terminal and reports the refusal reason, not store-incompatible', async () => {
    const stores = fakeStores(() => true, []);
    const failure = new Error('teardown failed');
    const start = vi.fn<Start>(async (input) => {
      input.clientEvents.storeIncompatible({ error: new Error('incompatible') } as never);
      await input.beforeStoresClose!(stores);
      throw failure;
    });
    const { states, lifecycle, onError } = rig(start, undefined, undefined, { check: async () => 'stale-build' });
    await lifecycle.whenReady();
    expect(states).toEqual([{ state: 'unsupported', reason: 'stale-build' }]);
    expect(onError).toHaveBeenCalledWith(failure);
    expect(start).toHaveBeenCalledTimes(1);
    await lifecycle.stop();
  });

  it('stop() cancels a pending build check instead of waiting out a hanging /version.json fetch', async () => {
    const stores = fakeStores(() => true, []);
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
    const buildGuard = createPublishedBuildGuard({
      production: true,
      bundledBuildId: 'N',
      fetchPublishedBuildId: (signal) => fetchPublishedBuildId({ fetchImpl, signal, timeoutMs: 3_600_000 }),
    });
    let guardReached!: () => void;
    const reached = new Promise<void>((resolve) => { guardReached = resolve; });
    const start = vi.fn<Start>(async (input) => {
      input.clientEvents.storeIncompatible({} as never);
      const closing = input.beforeStoresClose!(stores);
      guardReached();
      await closing;
      return { status: 'aborted' };
    });
    const { states, lifecycle, deprecateAccount } = rig(start, undefined, undefined, buildGuard);
    await reached;
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    await lifecycle.stop();
    expect(states).toEqual([]);
    expect(deprecateAccount).not.toHaveBeenCalled();
    expect(stores.account.wipe).not.toHaveBeenCalled();
  });

  it('aborts an in-flight bootstrap on stop and disposes an account that resolves late', async () => {
    const teardown = vi.fn(async () => {});
    let complete!: () => void;
    const start = vi.fn<Start>(async () => {
      await new Promise<void>((resolve) => { complete = resolve; });
      return {
        status: 'ready',
        account: { handle: { leaseHeld: () => true }, ensure: {}, teardown } as unknown as AccountClient,
      };
    });
    const { states, lifecycle } = rig(start);
    await Promise.resolve();
    const stopped = lifecycle.stop();
    expect(start.mock.calls[0][0].signal?.aborted).toBe(true);
    complete();
    await stopped;
    expect(states).toEqual([]);
    expect(teardown).toHaveBeenCalledTimes(1);
  });
});
