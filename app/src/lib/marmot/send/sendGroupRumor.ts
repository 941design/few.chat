/**
 * sendGroupRumor — the one way the app sends an application rumor into a group
 * (seam `SendGroupRumor`, AC-SEND-1; D6, D13).
 *
 * The app builds the rumor itself, because the optimistic row needs the final id before the
 * send: `id = getEventHash(rumor)` (nostr-tools), `pubkey` = the OWN account (never taken from
 * a caller or a message), `created_at` in seconds. The library re-derives the id on receive and
 * binds `rumor.pubkey` to the MLS sender, so the id the optimistic row carries is the id the
 * sink echo carries (own-row reconciliation by `rumor.id`).
 *
 * `group.send({type:'application', rumor})` is called EXACTLY ONCE per prepared send and is
 * never retried automatically: a proposal staged on the group is queued by the library and delivered
 * after the next commit (AC-SEND-2), and a failure is surfaced by the row tracker (failed/retry).
 *
 * RETRY RULE (S6): a retry MUST re-send the identical stored rumor (same id, same `created_at`): use
 * `sender.retry(group, rumorId)`, never `sendGroupRumor` with the same content again. Peers dedupe by
 * rumor id, so a retry of a send that did reach the group (a lost ack, a `publish-failed` the library still
 * publishes later) is harmless, while a rebuilt rumor would carry a new id and show as a second message.
 *
 * Guarded sends match their pending intent by operation reference, including when other
 * producers send concurrently. Unguarded clients match by diffing the journal around the
 * send and bind only an unambiguous new intent. If the intent is already gone, send
 * rejection, the unconfirmed timer and branch switches still drive failure detection.
 *
 * Unconfirmed timer: started once the group is `synced()` (AC-PIPE-15: before the first post-load sync a
 * resolved `send()` only recorded an `awaiting-sync` intent, nothing is published), so an offline
 * start never fails a row for the time the sync takes. `synced()` rejecting (fenced, disposed, not a
 * member) fails the row.
 *
 * The own-row tracker is REQUIRED: every send is registered before `group.send` and resolved /
 * rejected into it, so no send can silently escape the failure detection (D6).
 */
import { getEventHash } from 'nostr-tools/pure';
import type { CleanupReference } from '@941design/marmot';
import type { Rumor } from '@941design/nostr-events/event';
import { hasEditMarkerTag } from '@/src/lib/messageEdits/rumor';
import { forgetGroupTexts, forgetText, rememberText } from './interruptedText';
import { newOrdinaryPublicationRef } from '../publicationRefs';
import { assertGroupNotDeprecated, type DeprecatedGroupPredicate } from '../deprecatedGroupGuard';
import type { OwnRowTracker } from './ownRowTracker';

/** The slice of `MarmotGroup` the helper uses. */
export interface SendableGroup {
  readonly id: string;
  send: (intent: { readonly type: 'application'; readonly rumor: Rumor; readonly operationRef?: string; readonly requiresCleanup?: CleanupReference }) => Promise<unknown>;
  /** When present, the unconfirmed timer starts only once this resolves, and a rejection fails the row. */
  synced?: () => Promise<void>;
  /** The durable outbound intents used to associate a row with its publication. */
  pendingIntents: () => Promise<ReadonlyArray<{
    readonly intentId: string;
    readonly state: string;
    readonly kind: string;
    readonly operationRef?: string;
  }>>;
}

/** What `sendGroupRumor` resolves with: the canonical rumor id and whatever `group.send` resolved with. */
interface SendGroupRumorResult {
  id: string;
  result: unknown;
}

/** A built, tracked, not yet sent rumor. */
interface PreparedGroupRumor {
  /** `getEventHash(rumor)`: the id of the optimistic row. */
  readonly id: string;
  readonly rumor: Rumor;
  readonly operationRef?: string;
  /** Sends the rumor: `group.send` is called once however often this is called (later calls return the first promise). */
  send: () => Promise<SendGroupRumorResult>;
}

interface GroupRumorSenderOptions {
  /** Lowercase hex pubkey of the OWN account: the rumor's `pubkey`. */
  ownPubkey: string;
  tracker: OwnRowTracker;
  /** Checks the captured session at the SDK write boundary. */
  assertLease?: () => void;
  /** Must match the application's client bootstrap opt-in. */
  guardApplicationPublications?: boolean;
  /** Seconds since epoch; default `Math.floor(Date.now() / 1000)`. */
  nowSeconds?: () => number;
  /**
   * Whether a group is deprecated (read-only history, AC-VIEW-2). `prepare`, `sendGroupRumor` and `retry` refuse
   * such a group with `GroupDeprecatedError` BEFORE a row is registered or anything is sent, so no send path
   * (message, reaction, edit, delete, vote, poll, notice) can reach a deprecated group through this sender.
   */
  isGroupDeprecated?: DeprecatedGroupPredicate;
}

interface SendRumorOptions {
  createdAt?: number;
  /** Conditioned notices have their own durable publication record. */
  publication?: { operationRef: string; requiresCleanup: CleanupReference };
}

export interface GroupRumorSender {
  /** Builds the canonical rumor and registers the optimistic row with the tracker. Does not send. */
  prepare: (group: SendableGroup, kind: number, content: string, tags: string[][], options?: { createdAt?: number; operationRef?: string; userText?: boolean }) => PreparedGroupRumor;
  /** Builds and sends a canonical rumor. The notice coordinator owns conditioned-send recovery. */
  sendGroupRumor: (group: SendableGroup, kind: number, content: string, tags: string[][], options?: SendRumorOptions) => Promise<SendGroupRumorResult>;
  /**
   * Retry of a `failed` row: re-sends the IDENTICAL stored rumor (same id) through `group.send` and returns
   * the row to `sending`. Rejects (without sending) for a row that is not `failed`. Never rebuilds the rumor.
   */
  retry: (group: SendableGroup, rumorId: string) => Promise<SendGroupRumorResult>;
  /** The group was left / purged: forgets its tracked rows and the sender's per-group bookkeeping. */
  forgetGroup: (groupId: string) => void;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** App rumor kinds that are SIGNALS folded into an aggregate (kind registry: reaction 7, delete 5, poll 10/11/12). */
const SIGNAL_KINDS: ReadonlySet<number> = new Set([5, 7, 10, 11, 12]);

/**
 * Whether the rumor is an own optimistic SIGNAL a recompute must re-apply while it is `sending`: a reaction,
 * a delete, a poll create/vote/close, or an edit-marked kind-9 replacement. A plain kind-9 chat message (or an
 * image message) is a row, not a signal: it is never carried over a recompute.
 */
export function isSignalRumor(rumor: Pick<Rumor, 'kind' | 'tags'>): boolean {
  return SIGNAL_KINDS.has(rumor.kind) || (rumor.kind === 9 && hasEditMarkerTag(rumor.tags));
}

/** Pure: the canonical unsigned rumor for `ownPubkey`, id = `getEventHash`. */
export function buildGroupRumor(ownPubkey: string, kind: number, content: string, tags: readonly (readonly string[])[], createdAt: number): Rumor {
  if (!HEX64.test(ownPubkey)) throw new TypeError('buildGroupRumor: ownPubkey must be 64 lowercase hex chars');
  if (!Number.isInteger(kind) || kind < 0 || kind > 65535) throw new TypeError('buildGroupRumor: kind must be an integer in 0..65535');
  if (typeof content !== 'string') throw new TypeError('buildGroupRumor: content must be a string');
  if (!Array.isArray(tags) || tags.some((t) => !Array.isArray(t) || t.some((v) => typeof v !== 'string'))) {
    throw new TypeError('buildGroupRumor: tags must be string[][]');
  }
  if (!Number.isInteger(createdAt) || createdAt < 0) throw new TypeError('buildGroupRumor: createdAt must be a non-negative integer');
  const unsigned = { pubkey: ownPubkey, created_at: createdAt, kind, tags: tags.map((t) => [...t]), content };
  return { ...unsigned, id: getEventHash(unsigned) };
}

export function createGroupRumorSender(options: GroupRumorSenderOptions): GroupRumorSender {
  if (!options || typeof options.ownPubkey !== 'string' || !HEX64.test(options.ownPubkey)) {
    throw new TypeError('createGroupRumorSender: ownPubkey (64 lowercase hex chars) is required');
  }
  const tracker = options.tracker;
  for (const method of ['register', 'attemptOf', 'sendResolved', 'waitForConfirmationSync', 'sendRejected', 'bindIntent', 'bindOperationRef', 'retry', 'forgetGroup'] as const) {
    if (!tracker || typeof tracker[method] !== 'function') throw new TypeError(`createGroupRumorSender: tracker.${method} is required`);
  }
  const { ownPubkey, assertLease } = options;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const sendApplication = async (group: SendableGroup, intent: Parameters<SendableGroup['send']>[0]) => {
    assertLease?.();
    return group.send(intent);
  };

  /** Intent ids already bound to a row, per group (bounded): a new intent is attributed only once. */
  const claimed = new Map<string, Set<string>>();
  const MAX_CLAIMED = 1000;
  const claim = (groupId: string, intentId: string) => {
    let set = claimed.get(groupId);
    if (!set) claimed.set(groupId, (set = new Set()));
    set.add(intentId);
    if (set.size > MAX_CLAIMED) set.delete(set.values().next().value as string);
  };

  type IntentView = { intentId: string; state: string; operationRef?: string };
  let warnedNoPendingIntents = false;
  const applicationIntents = async (group: SendableGroup): Promise<IntentView[] | undefined> => {
    if (typeof group.pendingIntents !== 'function') {
      if (!warnedNoPendingIntents) {
        warnedNoPendingIntents = true;
        console.warn('[sendGroupRumor] group has no pendingIntents(): intentFailed cannot be matched to own sends (trigger b inert); rows fail through send() rejection, the unconfirmed timer or a branch switch only');
      }
      return undefined;
    }
    try {
      return (await group.pendingIntents()).filter((i) => i.kind === 'application');
    } catch {
      return undefined;
    }
  };
  /** Sends `rumor` once and reports into the tracker. Shared by `prepare().send()` and `retry`. */
  const newOperationRef = () => options.guardApplicationPublications ? newOrdinaryPublicationRef() : undefined;
  const dispatch = async (group: SendableGroup, rumor: Rumor, operationRef: string | undefined): Promise<SendGroupRumorResult> => {
    // Results of THIS attempt only: a retry bumps the row's generation, and an older attempt that settles
    // late (a first send rejecting after a branch switch + retry) must not touch the retried row.
    const attempt = tracker.attemptOf(group.id, rumor.id);
    if (operationRef !== undefined) tracker.bindOperationRef(group.id, rumor.id, operationRef, attempt);
    // Only the unguarded path needs a snapshot from before send.
    const before = operationRef === undefined ? applicationIntents(group) : undefined;
    const ownIntent = async () => {
      const after = await applicationIntents(group);
      if (operationRef !== undefined) return after?.find((intent) => intent.operationRef === operationRef);
      const previous = await before;
      if (!previous || !after) return undefined;
      const known = new Set(previous.map((intent) => intent.intentId));
      const taken = claimed.get(group.id);
      const fresh = after.filter((intent) => !known.has(intent.intentId) && !taken?.has(intent.intentId));
      if (fresh.length !== 1) return undefined;
      claim(group.id, fresh[0].intentId);
      return fresh[0];
    };
    let result: unknown;
    try {
      result = await sendApplication(group, { type: 'application', rumor, ...(operationRef === undefined ? {} : { operationRef }) });
    } catch (err) {
      const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
      // `send-rejected` of a rumor the library still holds queued (AC-INVITE-3: the commit it waited for went
      // terminal, "the rumor stays queued"): it goes out after the next confirmed commit, the row stays sending.
      const intent = code === 'send-rejected' ? await ownIntent() : undefined;
      if (intent?.state === 'queued') {
        tracker.bindIntent(group.id, rumor.id, intent.intentId, attempt, { queuedAfterRejection: true });
      } else {
        tracker.sendRejected(group.id, rumor.id, attempt);
      }
      throw err;
    }
    if (typeof group.synced === 'function') {
      // Detached: `send()` resolves now, the timer starts when the group has synced (may never, offline).
      tracker.waitForConfirmationSync(group.id, rumor.id, group.synced.bind(group), attempt);
    }
    const intent = await ownIntent();
    if (intent) {
      tracker.bindIntent(group.id, rumor.id, intent.intentId, attempt);
    }
    if (typeof group.synced !== 'function') tracker.sendResolved(group.id, rumor.id, attempt);
    return { id: rumor.id, result };
  };

  const assertGroup = (group: SendableGroup) => {
    if (!group || typeof group.id !== 'string' || typeof group.send !== 'function') throw new TypeError('sendGroupRumor: group must have id and send');
    assertGroupNotDeprecated(group.id, options.isGroupDeprecated);
  };

  const prepare: GroupRumorSender['prepare'] = (group, kind, content, tags, options) => {
    assertGroup(group);
    let createdAt = options?.createdAt ?? nowSeconds();
    let rumor = buildGroupRumor(ownPubkey, kind, content, tags, createdAt);
    // Same content in the same second is the same id: a second send would collapse into the first row.
    // Bump created_at until the id is not tracked (a distinct message must have a distinct id). RESIDUAL: this
    // guards TRACKED rows only; a row the tracker already pruned / forgotten (or one of an earlier session) is
    // not seen, so the same content sent again in the same second as such a row can still collide with it.
    while (tracker.statusOf(group.id, rumor.id) !== undefined) {
      if (options?.createdAt !== undefined) throw new Error('sendGroupRumor: rumor with fixed timestamp is already tracked');
      rumor = buildGroupRumor(ownPubkey, kind, content, tags, ++createdAt);
    }
    tracker.register(group.id, rumor.id, { rumor, signal: isSignalRumor(rumor), userText: options?.userText });
    const operationRef = options?.operationRef ?? newOperationRef();
    let started: Promise<SendGroupRumorResult> | undefined;
    return {
      id: rumor.id,
      rumor,
      operationRef,
      send() {
        started ??= dispatch(group, rumor, operationRef);
        return started;
      },
    };
  };

  return {
    prepare,
    sendGroupRumor: (group, kind, content, tags, options) => {
      if (!options?.publication) return prepare(group, kind, content, tags, options).send();
      assertGroup(group);
      const rumor = buildGroupRumor(ownPubkey, kind, content, tags, options.createdAt ?? nowSeconds());
      return sendApplication(group, { type: 'application', rumor, ...options.publication }).then((result) => ({ id: rumor.id, result }));
    },
    retry: async (group, rumorId) => {
      assertGroup(group);
      assertLease?.();
      const rumor = tracker.retry(group.id, rumorId);
      if (!rumor) throw new Error(`sendGroupRumor.retry: row ${rumorId} is not failed or is unknown`);
      const operationRef = newOperationRef();
      if (!operationRef || !tracker.isUserText(group.id, rumorId)) return dispatch(group, rumor, operationRef);
      const attempt = tracker.attemptOf(group.id, rumorId);
      rememberText(ownPubkey, group.id, rumorId, rumor.content, rumor.created_at, operationRef, true);
      try {
        return await dispatch(group, rumor, operationRef);
      } finally {
        if (tracker.attemptOf(group.id, rumorId) === attempt) forgetText(ownPubkey, group.id, rumorId, operationRef);
      }
    },
    forgetGroup: (groupId) => {
      claimed.delete(groupId);
      tracker.forgetGroup(groupId);
      forgetGroupTexts(ownPubkey, groupId);
    },
  };
}
