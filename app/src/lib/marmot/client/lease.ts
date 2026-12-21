import { bootstrapAccountClient, type AccountClient, type BootstrapInput, type BootstrapResult } from './createClient';
import { ensureKeyPackage } from './keyPackageEnsure';
import { resumeWipeCleanup, type BuildRefusal, type IncompatibleWipePlan, type StoreWipeGuard, type WipeCheckpoint } from './wipe';

type UnsupportedReason = Extract<BootstrapResult, { status: 'unsupported' }>['reason'];
type StartupFailure = 'signer-timeout' | 'startup';

export type LeaseState =
  | { state: 'waiting' }
  | { state: 'held'; account: AccountClient }
  | { state: 'retrying'; reason: StartupFailure }
  | { state: 'unsupported'; reason: UnsupportedReason | 'store-incompatible' | 'startup' | BuildRefusal };

export interface AccountLifecycle {
  whenReady(): Promise<void>;
  stop(): Promise<void>;
}

export interface AccountLifecycleOptions {
  makeInput(signal: AbortSignal): BootstrapInput;
  onState(state: LeaseState): void;
  /** App-side step of an incompatible wipe (deprecate, never delete); the incompatible path never clears group data. */
  incompatibleWipe: IncompatibleWipePlan;
  wipeCheckpoint: WipeCheckpoint;
  onError(error: unknown): void;
  isCurrent?(): boolean;
  start?: (input: BootstrapInput) => Promise<BootstrapResult>;
  /** One guard per page load (it enforces at most one incompatible wipe) with its build guard injected. Required: no implicit default. */
  wipeGuard: StoreWipeGuard;
  shouldYield?(): boolean;
  pollMs?: number;
  keyPackageRetryMs?: number;
  startupRetryMs?: number;
  /**
   * Initial delay before the bootstrap is retried after the build guard could not verify the published build
   * (`unverifiable`; default 60 s, doubling per consecutive refusal up to 10 min). A refusal does not use up the
   * page's single wipe attempt, so a retry whose check passes wipes once. `stale-build` is terminal for the page
   * load (only a reload resolves it) and is never retried.
   */
  refusalRetryMs?: number;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Own the client's lease and handoff until the account effect is torn down. */
export function startAccountLifecycle(options: AccountLifecycleOptions): AccountLifecycle {
  const stopped = new AbortController();
  const start = options.start ?? bootstrapAccountClient;
  const wipeGuard = options.wipeGuard;
  const pollMs = options.pollMs ?? 500;
  const keyPackageRetryMs = options.keyPackageRetryMs ?? 5_000;
  const startupRetryMs = options.startupRetryMs ?? 2_000;
  const refusalRetryMs = options.refusalRetryMs ?? 60_000;
  const refusalRetryCapMs = Math.max(refusalRetryMs, 600_000);
  let nextRefusalMs = refusalRetryMs;
  const isCurrent = options.isCurrent ?? (() => true);
  let lastState: LeaseState | undefined;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });

  function emit(state: LeaseState) {
    if (stopped.signal.aborted) return;
    if (lastState && state.state === lastState.state &&
        (state.state === 'waiting' ||
          ('reason' in state && 'reason' in lastState && state.reason === lastState.reason))) return;
    lastState = state;
    options.onState(state);
    resolveReady();
  }

  async function monitor(account: AccountClient, signal: AbortSignal) {
    let needsKeyPackage = account.ensure.keyPackage === 'failed';
    const retryInboxRelayList = account.retryInboxRelayList;
    let needsInboxRelayList = !!retryInboxRelayList && account.ensure.inboxRelayList === 'failed';
    const isLive = () => !signal.aborted && account.handle.leaseHeld() && isCurrent();
    let running = false;
    let retryAt = Date.now() + keyPackageRetryMs;
    const report = (error: unknown) => { if (isLive()) options.onError(error); };
    async function retryEnsures() {
      if (needsKeyPackage && isLive()) {
        try {
          await ensureKeyPackage(account.handle.client);
          needsKeyPackage = false;
        } catch (error) {
          report(error);
        }
      }
      if (retryInboxRelayList && needsInboxRelayList && isLive()) {
        try {
          await retryInboxRelayList();
          needsInboxRelayList = false;
        } catch (error) {
          report(error);
        }
      }
    }
    try {
      if (isLive()) emit({ state: 'held', account });
      while (isLive()) {
        await wait(pollMs, signal);
        if (!isLive() || (!running && options.shouldYield?.())) break;
        if ((needsKeyPackage || needsInboxRelayList) && !running && Date.now() >= retryAt) {
          running = true;
          void retryEnsures()
            .finally(() => {
              retryAt = Date.now() + keyPackageRetryMs;
              running = false;
            });
        }
      }
    } finally {
      // A held snapshot should no longer permit group operations while teardown drains.
      emit({ state: 'waiting' });
      await account.teardown();
    }
  }

  async function run() {
    let nextRetryMs = startupRetryMs;
    while (!stopped.signal.aborted) {
      if (!isCurrent()) {
        emit({ state: 'unsupported', reason: 'startup' });
        return;
      }
      const attempt = new AbortController();
      const stopAttempt = () => attempt.abort();
      stopped.signal.addEventListener('abort', stopAttempt, { once: true });
      let incompatible = false;
      let incompatibleError: unknown;
      let wiped = false;
      let refusal: BuildRefusal | undefined;
      let monitoring = false;
      let retryReason: StartupFailure | undefined;
      try {
        const input = options.makeInput(attempt.signal);
        const result = await start({
          ...input,
          isCurrent,
          signal: attempt.signal,
          clientEvents: {
            ...input.clientEvents,
            storeIncompatible(event) {
              incompatible = true;
              incompatibleError = event.error;
              attempt.abort();
              input.clientEvents.storeIncompatible(event);
            },
          },
          async beforeClientConstruction(stores) {
            if (!isCurrent()) throw new Error('The device was reset while waiting for the account lease');
            await resumeWipeCleanup(stores, options.wipeCheckpoint, options.incompatibleWipe);
            await input.beforeClientConstruction?.(stores);
          },
          async beforeStoresClose(stores) {
            if (incompatible && !stopped.signal.aborted && isCurrent()) {
              const outcome = await wipeGuard.wipe(
                stores, options.incompatibleWipe, options.wipeCheckpoint,
                () => !stopped.signal.aborted && isCurrent(),
                stopped.signal,
              );
              wiped = outcome === 'wiped';
              if (outcome === 'stale-build' || outcome === 'unverifiable') refusal = outcome;
            }
            await input.beforeStoresClose?.(stores);
          },
        });
        if (result.status === 'ready') {
          nextRetryMs = startupRetryMs;
          nextRefusalMs = refusalRetryMs;
          monitoring = true;
          await monitor(result.account, attempt.signal);
        } else if (result.status === 'lease-held') {
          nextRetryMs = startupRetryMs;
          nextRefusalMs = refusalRetryMs;
          emit({ state: 'waiting' });
        } else if (result.status === 'unsupported') {
          emit({ state: 'unsupported', reason: result.reason });
          return;
        } else if (result.status === 'signer-timeout') {
          retryReason = result.status;
        }
      } catch (error) {
        // A rejected read may have emitted storeIncompatible before bootstrap
        // closed the account. Retry only that read's error after a committed
        // wipe or a build-guard refusal (which handles the retry below).
        // Teardown errors must remain fatal even after the wipe.
        if (!(wiped || refusal) || error !== incompatibleError) {
          if (stopped.signal.aborted) return;
          if (!isCurrent()) {
            emit({ state: 'unsupported', reason: 'startup' });
            return;
          }
          options.onError(error);
          if (incompatible || monitoring || error instanceof AggregateError) {
            emit({ state: 'unsupported', reason: incompatible ? (refusal ?? 'store-incompatible') : 'startup' });
            return;
          }
          retryReason = 'startup';
        }
      } finally {
        stopped.signal.removeEventListener('abort', stopAttempt);
      }
      if (incompatible && !wiped) {
        if (refusal) {
          // Nothing was touched and the attempt is kept: report why. A stale bundle can only be fixed by a
          // reload, so that is terminal; an unverifiable build is bootstrapped again later with backoff, and the
          // state recovers (held) if a retry passes the guard and the wipe goes through.
          emit({ state: 'unsupported', reason: refusal });
          if (refusal === 'stale-build') return;
          await wait(nextRefusalMs, stopped.signal);
          nextRefusalMs = Math.min(nextRefusalMs * 2, refusalRetryCapMs);
          continue;
        }
        emit({ state: 'unsupported', reason: 'store-incompatible' });
        return;
      }
      if (retryReason) {
        emit({ state: 'retrying', reason: retryReason });
        await wait(nextRetryMs, stopped.signal);
        nextRetryMs = Math.min(nextRetryMs * 2, 30_000);
      } else {
        await wait(pollMs, stopped.signal);
      }
    }
  }

  const done = Promise.resolve().then(run).finally(resolveReady);
  return {
    whenReady: () => ready,
    stop() {
      stopped.abort();
      return done;
    },
  };
}
