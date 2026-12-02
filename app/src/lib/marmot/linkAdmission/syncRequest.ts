/**
 * Sync request triggers (module `handover-sync`; AC-HAND-2, AC-HAND-6): when an admin asks its co-admins for a handover.
 *
 * `link-sync-request { groupId }` goes to every other admin of the group (`AdminChannel.send`); any admin that receives it
 * answers the asker with a `link-handover` (`handoverSync.ts`). The asker sends it automatically, on exactly these triggers:
 *   (a) `never-synced`   - at session start, for a group this account administers while it holds NO admission state for it on
 *                          this device (no link record of its own, no tombstone: a fresh install, cleared storage, a restore);
 *   (b) `promotion-timeout` - `HANDOVER_WAIT_MS` after the account's OWN promotion, when no `link-handover` arrived since
 *                          (an arriving handover, even an empty one, cancels the wait);
 *   (c) `session-start` / `relay-reconnect` - once per session start and on every relay recovery, for every group the account
 *                          administers, at most once per `SYNC_MIN_INTERVAL_MS` per group.
 * Only (c) is rate limited: (a) and (b) are one-shot by construction (a session start, one promotion), and a limiter that also
 * held them back would silence a promotion that follows a recent request. Every send updates the per-group clock, so a (c)
 * trigger right after an (a) or (b) request is limited.
 *
 * Limiter state is in memory (per session): "once per session start" is itself per session, and the interval bounds a flapping
 * relay inside one. A request that the channel refuses (the admin list is unreadable) does not consume the interval.
 *
 * Calling context. `request` sends on the admin channel, so it must never start inside the library frame. Every entry is called
 * from a hook (outside the frame); the promotion wait is a timer, and its firing goes through the injected `defer` (the session
 * queue), never inline. The sends are LAUNCHED (tracked, not awaited) so a hook never holds the session queue on the network;
 * `idle()` settles them (tests, dispose). Authority is the ACTIVE admin list (`isActiveAdmin`), never the raw listed admins.
 *
 * Failures are reported as reason codes only. Nothing here reads, logs or stores a link key, a nonce or a record.
 */
import type { AdminChannel } from './adminChannel';

/** How long a newly promoted admin waits for a `link-handover` before it asks for one (AC-HAND-2(b)). */
export const HANDOVER_WAIT_MS = 60_000;
/** The minimum spacing of the session-start / relay-reconnect requests of one group (AC-HAND-2(c)). */
export const SYNC_MIN_INTERVAL_MS = 10 * 60_000;

type SyncTriggerReason = 'never-synced' | 'promotion-timeout' | 'session-start' | 'relay-reconnect';

/** What one trigger decided. A machine code, never content. */
export interface SyncRequestDecision {
  groupId: string;
  reason: SyncTriggerReason;
  outcome: 'sent' | 'rate-limited' | 'not-admin' | 'refused' | 'failed' | 'not-allowed';
}

interface SyncRequesterDeps {
  channel: Pick<AdminChannel, 'send'>;
  /** True while the own account is an ACTIVE admin of the group in the live session (listed AND holding a leaf). */
  isActiveAdmin(groupId: string): boolean;
  /** True when this device holds admission state of the own account for the group (a link record or a tombstone). */
  hasSyncedState(groupId: string): Promise<boolean>;
  /** Starts a job outside the library frame (production: the session queue). */
  defer(job: () => Promise<void>): void;
  /** False once the session is disposed or the lease is lost. */
  allowed(): boolean;
  now(): number;
  /** Receives sanitized, reason-code-only errors. */
  onError(error: unknown): void;
  /** Diagnostics: one decision per trigger. */
  onDecision?(decision: SyncRequestDecision): void;
  /** Test seams. */
  handoverWaitMs?: number;
  syncMinIntervalMs?: number;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createSyncRequester: required dependency "${name}" is missing`);
}

export function createSyncRequester(deps: SyncRequesterDeps) {
  if (!deps) throw new TypeError('createSyncRequester: dependencies are required');
  for (const [name, value] of [
    ['channel.send', deps.channel?.send], ['isActiveAdmin', deps.isActiveAdmin], ['hasSyncedState', deps.hasSyncedState],
    ['defer', deps.defer], ['allowed', deps.allowed], ['now', deps.now], ['onError', deps.onError],
  ] as const) requireFn(value, name);
  const waitMs = deps.handoverWaitMs ?? HANDOVER_WAIT_MS;
  const minIntervalMs = deps.syncMinIntervalMs ?? SYNC_MIN_INTERVAL_MS;
  const timers = deps.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  /** When each group was last asked (ms): the limiter of trigger (c). */
  const lastRequestAt = new Map<string, number>();
  /** The promotion waits (b): one timer per group. */
  const waits = new Map<string, unknown>();
  /** Groups a handover arrived for while the own account is an admin (or was just promoted): their wait is over. */
  const handedOver = new Set<string>();
  const inFlight = new Set<Promise<unknown>>();
  let disposed = false;

  const decide = (groupId: string, reason: SyncTriggerReason, outcome: SyncRequestDecision['outcome']): SyncRequestDecision => {
    const decision: SyncRequestDecision = { groupId, reason, outcome };
    try {
      deps.onDecision?.(decision);
    } catch {
      /* diagnostics only */
    }
    return decision;
  };
  const report = (message: string, code: string) => {
    try {
      deps.onError(Object.assign(new Error(message), { code }));
    } catch {
      /* diagnostics only */
    }
  };
  const live = () => !disposed && deps.allowed();
  const track = <T>(work: Promise<T>): Promise<T> => {
    inFlight.add(work);
    const done = () => { inFlight.delete(work); };
    void work.then(done, done);
    return work;
  };

  /** One request: the admin and limiter checks, then ONE `send` to every other admin. Never rejects. */
  const request = async (groupId: string, reason: SyncTriggerReason): Promise<SyncRequestDecision> => {
    if (!live()) return decide(groupId, reason, 'not-allowed');
    let admin: boolean;
    try {
      admin = deps.isActiveAdmin(groupId);
    } catch {
      admin = false;
    }
    if (!admin) return decide(groupId, reason, 'not-admin');
    const at = deps.now();
    const last = lastRequestAt.get(groupId);
    const limited = reason === 'session-start' || reason === 'relay-reconnect';
    if (limited && last !== undefined && at - last < minIntervalMs) return decide(groupId, reason, 'rate-limited');
    // Recorded BEFORE the send: a second trigger while this one is in flight must not send again.
    lastRequestAt.set(groupId, at);
    try {
      const sent = await deps.channel.send(groupId, { type: 'link-sync-request', groupId });
      if (sent.refused) {
        // Nothing was sent (the admin list could not be read): the interval is not spent.
        if (last === undefined) lastRequestAt.delete(groupId); else lastRequestAt.set(groupId, last);
        report('sync request refused', sent.refused);
        return decide(groupId, reason, 'refused');
      }
      for (const outcome of sent.outcomes) if (outcome.status !== 'delivered') report('sync request delivery failed', outcome.reason ?? outcome.status);
      return decide(groupId, reason, 'sent');
    } catch {
      report('sync request failed', 'send-threw');
      return decide(groupId, reason, 'failed');
    }
  };

  const clearWait = (groupId: string) => {
    const handle = waits.get(groupId);
    if (handle === undefined) return;
    timers.clearTimeout(handle);
    waits.delete(groupId);
  };

  /** Session start (a) and (c): one request per administered group. Launched, not awaited. */
  const startOf = (groupIds: readonly string[]): void => {
    for (const groupId of groupIds) {
      track((async () => {
        let synced = true;
        try {
          synced = await deps.hasSyncedState(groupId);
        } catch {
          // Unknown state: the plain session-start request (still limited) is the safe reading.
        }
        return request(groupId, synced ? 'session-start' : 'never-synced');
      })());
    }
  };

  return {
    /** Trigger (a) / (c) at session start: every group in `groupIds`. */
    onSessionStart(groupIds: readonly string[]): void {
      if (!live()) return;
      startOf(groupIds);
    },
    /** Trigger (c) on a relay recovery: every group in `groupIds`, limited by `SYNC_MIN_INTERVAL_MS`. */
    onRelayReconnect(groupIds: readonly string[]): void {
      if (!live()) return;
      for (const groupId of groupIds) track(request(groupId, 'relay-reconnect'));
    },
    /**
     * Trigger (b): the own account was just promoted. Arms the wait; a handover that already arrived for the group (a parked
     * one applied right before this hook ran) means there is nothing to wait for.
     */
    onOwnPromotion(groupId: string): void {
      if (!live()) return;
      clearWait(groupId);
      if (handedOver.has(groupId)) return;
      const handle = timers.setTimeout(() => {
        waits.delete(groupId);
        // The timer callback runs wherever the host runs it: the send starts from the session queue.
        try {
          deps.defer(async () => { await track(request(groupId, 'promotion-timeout')); });
        } catch {
          report('sync request defer failed', 'defer-threw');
        }
      }, waitMs);
      (handle as { unref?: () => void } | undefined)?.unref?.();
      waits.set(groupId, handle);
    },
    /** A `link-handover` of the group was applied: the promotion wait is over, and so is the need to ask. */
    onHandoverReceived(groupId: string): void {
      handedOver.add(groupId);
      clearWait(groupId);
    },
    /** The own account is no admin of the group any more: no wait, no remembered handover, and a future promotion starts clean. */
    onOwnDemotion(groupId: string): void {
      clearWait(groupId);
      handedOver.delete(groupId);
    },
    /** Settles every launched request (tests, teardown). */
    async idle(): Promise<void> {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    dispose(): void {
      disposed = true;
      for (const groupId of [...waits.keys()]) clearWait(groupId);
      handedOver.clear();
      lastRequestAt.clear();
    },
  };
}

