/**
 * Handover and sync composition (module `handover-sync`, story S5): the per-session wiring of
 *   - `handover.ts` (what an admin hands over, in messages under `MAX_ADMIN_MESSAGE_BYTES`),
 *   - `syncRequest.ts` (when an admin asks for one),
 *   - `ownDemotionDrop.ts` (what an admin drops when it stops being one), and
 *   - `requestForwarding.ts` (the legacy `admin=` request relayed by the link maker, and its AC-SEC-10 receiver)
 * to the link-admission service's hook slots and to the inbound handler's ports. `groupSessionMembership.ts` builds exactly
 * one per account session.
 *
 * Hooks registered with the service (`registerHooks`), all of which run OUTSIDE the library frame and so may send directly:
 *   - `onAdminsChanged`: every OBSERVING admin that is itself an active admin hands each newly promoted admin the whole
 *     handover (`AdminChannel.sendTo`, AC-HAND-1); the own promotion arms the wait of AC-HAND-2(b). A first sync of a session
 *     carries the stored overlay snapshot as `previous` (a promotion made while no session ran is an edge); `previous` undefined
 *     (nothing known: a fresh install) is no promotion edge at all.
 *   - `onOwnDemotion`: cancels the wait and drops keys, records, rows and badge (AC-HAND-4).
 *   - `onSessionStart` / `onRelayReconnect`: the sync requests of AC-HAND-2(a) and (c).
 *
 * Inbound ports (they run INSIDE the inbound serial chain, which runs inside the library frame):
 *   - `onSyncRequest`: decides synchronously (the answer rate limit) and LAUNCHES the answer from the session queue, never
 *     awaiting it. Awaiting enqueued work from inside the chain would deadlock (the enqueued job can itself wait on the chain),
 *     and `sendInboxRumor` rejects `reentrant` inside the frame.
 *   - `onRequestForwarded`: the AC-SEC-10 receiver. It awaits only storage and the acceptance core's group lock (lock order:
 *     inbound chain, then the lock), nothing it enqueued.
 *   - `onHandoverMerged`: a `link-handover` was applied (also one parked earlier and released by an admin-list change); ends
 *     the promotion wait.
 *
 * Answers are rate limited per `(group, asker)`: a co-admin that floods `link-sync-request` cannot make this account re-send its
 * whole state more often than `SYNC_ANSWER_MIN_INTERVAL_MS` (an honest asker sends at most once per promotion wait and per
 * `SYNC_MIN_INTERVAL_MS`). Answering and receiving twice is harmless either way (the merge is an idempotent union).
 *
 * Sends are launched and tracked, not awaited by the hook: the session queue is never held on the network (`idle()` settles
 * them; teardown does not wait for them). Reason codes are the only thing reported; no key, nonce, requester or payload is
 * ever logged.
 */
import type { InboxRumorHandler } from '@941design/marmot';
import type { InviteLink } from '../inviteLinkStorage';
import type { AcceptRequestResult } from '../joinRequestHandler';
import type { PendingJoinRequest } from '../joinRequestStorage';
import type { AdminChannel } from './adminChannel';
import type { AdminInboundForwarded, AdminInboundSyncRequest } from './adminChannelInbound';
import { createHandoverBuilder, createHandoverSender, type HandoverBuilderDeps } from './handover';
import type { LinkAdmissionHooks } from './linkAdmissionService';
import { createOwnDemotionDrop } from './ownDemotionDrop';
import { createForwardedRequestReceiver, createLegacyRequestForwarder, type ForwardingDecision } from './requestForwarding';
import { createSyncRequester, type SyncRequestDecision } from './syncRequest';

/** The minimum spacing of two answers to the same asker for the same group. */
export const SYNC_ANSWER_MIN_INTERVAL_MS = 30_000;
/** Bound of the answer-limiter memory (one entry per group and asker; a group has a handful of admins). */
const MAX_ANSWER_ENTRIES = 512;

interface HandoverSyncDeps {
  /** The session account (hex). */
  ownPubkey: string;
  channel: AdminChannel;
  /** Link store reads and the lease-guarded removal. `loadGroup` returns every account's records of the group. */
  links: {
    loadGroup(groupId: string): Promise<readonly InviteLink[]>;
    get(nonce: string): Promise<InviteLink | undefined>;
    remove(nonce: string): Promise<void>;
  };
  tombstones: HandoverBuilderDeps['tombstones'];
  /** The pending-request store (read by the forwarder to confirm the maker's own row). */
  requests: { loadAll(): Promise<readonly PendingJoinRequest[]> };
  /** The session's `isSettledApproval` seam (lead note N-S4). */
  isSettledApproval: HandoverBuilderDeps['isSettledApproval'];
  /** The shared acceptance core's forwarded entry. */
  acceptance: { acceptForwarded(input: { eventId: string; requester: string; nonce: string; groupId: string; nickname?: string }, linkPubkey?: string): Promise<AcceptRequestResult> };
  /** Removes the group's own pending rows selected by `shouldDrop`, under the acceptance lock; resolves the count (see `ownDemotionDrop.ts`). */
  dropRows(groupId: string, shouldDrop: (nonce: string) => Promise<boolean>): Promise<number>;
  inbound: { runExclusive<T>(job: () => Promise<T>): Promise<T> };
  /** A record left the link store: the link-key receive path closes it and drops its seen-set. */
  notifyLinkRemoved(groupId: string, nonce: string): void;
  /** `true` / `false` from the live group state's ACTIVE admin list; `undefined` when the group is not held or unreadable. */
  isActiveAdminOf(groupId: string, pubkey: string): boolean | undefined;
  /** The groups attached to the live set (every administered group is one). */
  attachedGroupIds(): readonly string[];
  /** Starts a job outside the library frame (production: the session queue). */
  defer(job: () => Promise<void>): void;
  allowed(): boolean;
  now(): number;
  onError(error: unknown): void;
  /** Diagnostics, reason codes only. */
  onDecision?(decision: SyncRequestDecision | ForwardingDecision | { side: 'answer'; outcome: 'answered' | 'rate-limited'; reason: string }): void;
  /** Test seams. */
  handoverWaitMs?: number;
  syncMinIntervalMs?: number;
  syncAnswerMinIntervalMs?: number;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
}

export function createHandoverSync(deps: HandoverSyncDeps) {
  if (!deps) throw new TypeError('createHandoverSync: dependencies are required');
  for (const [name, value] of [
    ['channel.send', deps.channel?.send], ['channel.sendTo', deps.channel?.sendTo], ['links.loadGroup', deps.links?.loadGroup],
    ['links.get', deps.links?.get], ['links.remove', deps.links?.remove], ['tombstones.listForHandover', deps.tombstones?.listForHandover],
    ['requests.loadAll', deps.requests?.loadAll], ['isSettledApproval', deps.isSettledApproval], ['acceptance.acceptForwarded', deps.acceptance?.acceptForwarded],
    ['dropRows', deps.dropRows], ['inbound.runExclusive', deps.inbound?.runExclusive], ['notifyLinkRemoved', deps.notifyLinkRemoved],
    ['isActiveAdminOf', deps.isActiveAdminOf], ['attachedGroupIds', deps.attachedGroupIds], ['defer', deps.defer], ['allowed', deps.allowed],
    ['now', deps.now], ['onError', deps.onError],
  ] as const) {
    if (typeof value !== 'function') throw new TypeError(`createHandoverSync: required dependency "${name}" is missing`);
  }
  if (typeof deps.ownPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(deps.ownPubkey)) {
    throw new TypeError('createHandoverSync: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const own = deps.ownPubkey.toLowerCase();
  const answerMinIntervalMs = deps.syncAnswerMinIntervalMs ?? SYNC_ANSWER_MIN_INTERVAL_MS;
  let disposed = false;
  const live = () => !disposed && deps.allowed();
  const isActiveAdmin = (groupId: string): boolean => deps.isActiveAdminOf(groupId, own) === true;

  const builder = createHandoverBuilder({ ownPubkey: own, links: deps.links, tombstones: deps.tombstones, isSettledApproval: deps.isSettledApproval, now: deps.now });
  const sender = createHandoverSender({ builder, channel: deps.channel, allowed: live, onError: deps.onError });

  const requester = createSyncRequester({
    channel: deps.channel,
    isActiveAdmin,
    // "Never synced on this device": the account holds no admission state of the group at all (no link record, no tombstone).
    hasSyncedState: async (groupId) => {
      const records = await deps.links.loadGroup(groupId);
      if (records.some((record) => record.groupId === groupId && record.ownerPubkey?.toLowerCase() === own)) return true;
      return (await deps.tombstones.listForHandover(groupId)).length > 0;
    },
    defer: deps.defer,
    allowed: live,
    now: deps.now,
    onError: deps.onError,
    onDecision: deps.onDecision as ((decision: SyncRequestDecision) => void) | undefined,
    handoverWaitMs: deps.handoverWaitMs,
    syncMinIntervalMs: deps.syncMinIntervalMs,
    timers: deps.timers,
  });

  const demotion = createOwnDemotionDrop({
    ownPubkey: own,
    links: deps.links,
    dropRows: deps.dropRows,
    inbound: deps.inbound,
    notifyRemoved: deps.notifyLinkRemoved,
    isActiveAdmin: (groupId) => deps.isActiveAdminOf(groupId, own),
    allowed: live,
    onError: deps.onError,
  });

  const forwarder = createLegacyRequestForwarder({
    ownPubkey: own,
    links: deps.links,
    requests: deps.requests,
    channel: deps.channel,
    isActiveAdmin: (groupId) => deps.isActiveAdminOf(groupId, own),
    defer: deps.defer,
    allowed: live,
    onError: deps.onError,
    onDecision: deps.onDecision as ((decision: ForwardingDecision) => void) | undefined,
  });

  const receiveForwarded = createForwardedRequestReceiver({
    ownPubkey: own,
    links: deps.links,
    isActiveAdmin: async (groupId, pubkey) => deps.isActiveAdminOf(groupId, pubkey) === true,
    acceptance: deps.acceptance,
    allowed: live,
    onDecision: deps.onDecision as ((decision: ForwardingDecision) => void) | undefined,
  });

  /** Launched sends (promotion handovers, answers): tracked for `idle()`, never awaited by the caller. */
  const inFlight = new Set<Promise<unknown>>();
  const launch = (work: () => Promise<unknown>): void => {
    // Started from a hook or from the session queue, never inline in a library frame; the queue is not held on the network.
    const started = (async () => {
      try {
        await work();
      } catch {
        try {
          deps.onError(Object.assign(new Error('handover job failed'), { code: 'job-failed' }));
        } catch {
          /* diagnostics only */
        }
      }
    })();
    inFlight.add(started);
    const done = () => { inFlight.delete(started); };
    void started.then(done, done);
  };

  /** The answer limiter of `onSyncRequest`: when each `(group, asker)` was last answered. */
  const answeredAt = new Map<string, number>();
  const note = (outcome: 'answered' | 'rate-limited', reason: string) => {
    try {
      deps.onDecision?.({ side: 'answer', outcome, reason });
    } catch {
      /* diagnostics only */
    }
  };

  const hooks: Required<Pick<LinkAdmissionHooks, 'onAdminsChanged' | 'onOwnDemotion' | 'onSessionStart' | 'onRelayReconnect'>> = {
    // AC-HAND-1: every observing admin hands each newly promoted admin the whole handover; AC-HAND-2(b): the own promotion waits.
    async onAdminsChanged(change) {
      if (!live()) return;
      const now = change.current.map((admin) => admin.toLowerCase());
      if (!now.includes(own)) return;
      // The group is attached (its admin list was just read): the requests of an offline maker that waited for it go out.
      launch(() => forwarder.release(change.groupId));
      // Without a known earlier list (a fresh install) there is no promotion edge.
      if (change.previous === undefined) return;
      const before = new Set(change.previous.map((admin) => admin.toLowerCase()));
      // A sender that was not an admin before this change holds nothing to hand over, and an (empty) handover from it would end
      // a co-promoted admin's AC-HAND-2(b) wait: only an admin of the PREVIOUS list hands over.
      if (!before.has(own)) { requester.onOwnPromotion(change.groupId); return; }
      for (const promoted of new Set(now)) {
        if (promoted === own || before.has(promoted)) continue;
        launch(() => sender.send(change.groupId, promoted));
      }
    },
    // AC-HAND-4: no wait, and everything that lets this account read requests for the group is dropped.
    async onOwnDemotion(groupId) {
      requester.onOwnDemotion(groupId);
      await demotion.drop(groupId);
    },
    // AC-HAND-2(a)/(c) at session start: every administered group (the requester skips the ones this account does not administer).
    async onSessionStart(session) {
      requester.onSessionStart(session.groupIds);
      // Every held group is attached (or the grace period ran out): what still waits for a group never will.
      launch(() => forwarder.release(undefined, true));
    },
    // AC-HAND-2(c) on a relay recovery.
    async onRelayReconnect() {
      requester.onRelayReconnect(deps.attachedGroupIds());
    },
  };

  return {
    hooks,
    /** Inbound port: a `link-sync-request` from an authenticated admin. Synchronous; the answer is launched, never awaited. */
    onSyncRequest(request: AdminInboundSyncRequest): void {
      if (!live()) return;
      const key = `${request.groupId}\u0000${request.requester}`;
      const at = deps.now();
      const last = answeredAt.get(key);
      if (last !== undefined && at - last < answerMinIntervalMs) return note('rate-limited', 'sync-answer-rate-limited');
      answeredAt.set(key, at);
      if (answeredAt.size > MAX_ANSWER_ENTRIES) {
        for (const [entry, when] of answeredAt) if (at - when >= answerMinIntervalMs) answeredAt.delete(entry);
        if (answeredAt.size > MAX_ANSWER_ENTRIES) answeredAt.delete(answeredAt.keys().next().value as string);
      }
      note('answered', 'sync-answer-queued');
      try {
        deps.defer(async () => { launch(() => sender.send(request.groupId, request.requester)); });
      } catch {
        deps.onError(Object.assign(new Error('sync answer not queued'), { code: 'defer-threw' }));
      }
    },
    /** Inbound port: an authenticated `request-forwarded` (AC-SEC-10). */
    onRequestForwarded: (forwarded: AdminInboundForwarded): Promise<void> => receiveForwarded(forwarded),
    /** Inbound port: a `link-handover` was applied for the group. Synchronous. */
    onHandoverMerged(groupId: string): void {
      requester.onHandoverReceived(groupId);
    },
    /** Wraps the legacy join-request inbox handler: it forwards what the maker accepted from an old client (AC-COMPAT-2). */
    forwardLegacyRequests: (inner: InboxRumorHandler): InboxRumorHandler => forwarder.wrap(inner),
    /** Settles every launched send, request and forward (tests). */
    async idle(): Promise<void> {
      for (;;) {
        await Promise.allSettled([...inFlight]);
        await requester.idle();
        await forwarder.idle();
        if (inFlight.size === 0) return;
      }
    },
    dispose(): void {
      disposed = true;
      requester.dispose();
      answeredAt.clear();
    },
  };
}

