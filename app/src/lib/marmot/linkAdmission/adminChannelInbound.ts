/**
 * Admin-channel INBOUND handling (module `admin-channel-inbound`; AC-SEC-1, AC-SEC-2, AC-SEC-3, AC-SEC-4, AC-SEC-9,
 * AC-CHAN-5; parking decision of AC-SEC-5).
 *
 * This is the receive side of the admin channel (`adminChannel.ts` defines the wire types, `adminChannelTransportV1.ts`
 * the send side). `createAdminChannelInbound` returns the library inbox handler registered for
 * `APP_INBOX_KINDS.adminChannel`, replacing the placeholder that `groupSessionMembership.ts` used to register, plus
 * `reevaluateParked(groupId)` which the composition root (S12) calls when a group's admin list changes.
 *
 * Pipeline of one delivery, each step dropping silently (the handler RESOLVES for every invalid, unauthorized or
 * malformed input; only a local storage failure rejects, so the library redelivers):
 *   1. wrong kind, malformed sender, no rumor id, own message, already applied rumor id (in-memory, applied only);
 *   2. content too large (`MAX_ADMIN_MESSAGE_BYTES`), not JSON, or structurally invalid: dropped. A well-formed message
 *      of a type outside the six defined ones is IGNORED (AC-CHAN-5);
 *   3. authentication (AC-SEC-1): the receiver is an admin of the message's `groupId` AND the seal-authenticated
 *      author (`rumor.pubkey`, the library has checked seal.pubkey === rumor.pubkey) is a current admin of it, both read
 *      from the receiver's own live group state. A failing message is PARKED only when the receiver is a member of the
 *      group and the author is a current member (AC-SEC-5; the bounded container is `parkingStore.ts`), else dropped;
 *   4. application, per type (below).
 *
 * Application rules:
 *   - `link-created`: the wire `makerPubkey` must equal the seal author (AC-SEC-3), the relay set must be non-empty
 *     (D-S8), no `deleted` tombstone of `(groupId, nonce)` may exist (a `link-created` after its `link-deleted` never
 *     revives the link, AC-ADM-7). The record is built ONLY by `buildReplicatedLinkRecord`, which owns the AC-SEC-3
 *     clamp `min(createdAt, receivedAt) + 24 h` and rejects a record already past it (there is no second clamp here),
 *     and inserted ONLY by `insertLinkRecordIfAbsent` (insert-only): an existing record bound to another group or key
 *     is a conflict (AC-SEC-2) and stays byte-identical; the same record again changes nothing (no re-dating).
 *   - `link-deleted` / `request-resolved` (AC-SEC-4): apply only when the nonce is unknown or maps locally to the SAME
 *     `groupId` (another group's link is never touched); a `deleted` / `denied` / `approved` tombstone keyed by
 *     `groupId` is recorded either way, so an unknown nonce is covered once its link or request arrives. Any current
 *     admin may delete any link of the group (no owner check). `request-resolved` consumes pending rows on their own
 *     `(groupId, nonce, requester)` even when the link record is gone.
 *   - `link-handover` (AC-SEC-9): tombstones first (a deletion drops the local LIVE record of that nonce and group:
 *     deletion wins; denial / approval suppress only their own triple), then expired-record stubs, then live links,
 *     each through the same builders and insert-only writers as `link-created` but WITHOUT the maker == author check
 *     (the handover sender only needs AC-SEC-1). Items are validated one by one: a bad item is skipped, the rest still
 *     apply. Existing records or stubs are never re-inserted or re-dated, so the merge is a union that does not depend
 *     on order or repetition.
 *   - `link-sync-request` and `request-forwarded` are authenticated here (AC-SEC-1) and then only DISPATCHED to the
 *     injected ports `onSyncRequest` / `onRequestForwarded`. Answering a sync request (a `link-handover` via `sendTo`)
 *     and the AC-SEC-10 rules of a forwarded request belong to S5; this module sends nothing.
 *
 * Library frame. The handler runs INSIDE a library inbox frame on the serial inbox queue: it validates, persists and
 * returns. It calls no account-scope client method (gates are synchronous reads of already-loaded group state behind
 * async ports) and sends nothing (`sendInboxRumor` would reject `reentrant`). The two dispatch ports and
 * `onLinksChanged` run inside the frame and must follow the same rule (S5 / S12 enqueue follow-up work). A port that
 * rejects is a local storage failure of its owner and propagates, so the delivery is retried.
 *
 * Concurrency. Every application runs on one promise chain, so a `link-created` and a `link-deleted` of the same nonce
 * can never interleave between the tombstone check and the insert. Cross-tab writes are covered by the session lease.
 *
 * Secrets. Messages carry link PRIVATE KEYS (D-S1V). Nothing here logs, stores outside the injected ports, or reports
 * a payload: `onDecision` and `onError` receive reason codes and counts only.
 */
import type { InboxRumorHandler } from '@941design/marmot';
import {
  buildReplicatedExpiredStub,
  buildReplicatedLinkRecord,
  deleteInviteLink,
  getInviteLink,
  insertExpiredStubIfAbsent,
  insertLinkRecordIfAbsent,
  type ExpiredLinkStub,
  type InviteLink,
  type LinkInsertOutcome,
} from '../inviteLinkStorage';
import { APP_INBOX_KINDS } from '../kinds';
import {
  MAX_ADMIN_MESSAGE_BYTES,
  isAdminMessageType,
  type AdminMessage,
  type AdminMessageType,
  type LinkCreatedMessage,
  type LinkDeletedMessage,
  type LinkHandoverMessage,
  type RequestForwardedMessage,
  type RequestResolvedMessage,
  type WireLinkRecord,
  type WireLinkStub,
  type WireTombstone,
} from './adminChannel';
import type { ParkingStore } from './parkingStore';
import { isStored, tombstoneExpiryBasis, type AddTombstoneOutcome, type TombstoneStore } from './tombstoneStore';

/** The generated nonce format (`inviteLinkGeneration`: 16 random bytes as 32 lowercase hex characters). */
const NONCE_PATTERN = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/i;
/** Upper bound of a wire `groupId` (library group ids are 64 hex characters; the bound only stops an absurd key). */
const MAX_GROUP_ID_LENGTH = 256;
/** Rumor ids remembered as applied, so a library redelivery of an applied message does no second work. */
const APPLIED_ID_CACHE = 512;

const lowerHex = (value: unknown): string | undefined => (typeof value === 'string' && HEX64.test(value) ? value.toLowerCase() : undefined);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isSafeExpiry = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isNonce = (value: unknown): value is string => typeof value === 'string' && NONCE_PATTERN.test(value);

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** Roster reads from the receiver's OWN live group state (`groupGates`); a group that is not held is nobody's: fail closed. */
interface AdminInboundGates {
  isGroupAdmin(groupId: string, pubkeyHex: string): Promise<boolean>;
  isGroupMember(groupId: string, pubkeyHex: string): Promise<boolean>;
}

/** The link store as this module uses it (the LinkRecord seam). */
interface AdminInboundLinkPort {
  get(nonce: string): Promise<InviteLink | undefined>;
  insertLive(link: InviteLink, allowed: (link: InviteLink) => boolean): Promise<LinkInsertOutcome>;
  insertStub(stub: ExpiredLinkStub, allowed: (link: InviteLink) => boolean): Promise<LinkInsertOutcome>;
  remove(nonce: string): Promise<void>;
}

/** The production link port: the exported `inviteLinkStorage` functions, resolved at call time. */
export function createAdminInboundLinkPort(account?: string): AdminInboundLinkPort {
  return {
    get: (nonce) => getInviteLink(nonce, account),
    insertLive: (link, allowed) => insertLinkRecordIfAbsent(link, allowed, account),
    insertStub: (stub, allowed) => insertExpiredStubIfAbsent(stub, allowed, account),
    remove: (nonce) => deleteInviteLink(nonce, account),
  };
}

export const adminInboundLinkPort = createAdminInboundLinkPort();

/**
 * An approval tombstone was stored (`outcome` is the store's, `added` for a first record). `origin` tells a direct
 * `request-resolved approved` (AC-ADM-3: the receiver arms its confirmation timer) from a handover-carried tombstone
 * (AC-ADM-11: never restored, so no timer).
 */
interface ApprovalRecordedEvent {
  groupId: string;
  nonce: string;
  requester: string;
  origin: 'resolved' | 'handover';
  outcome: AddTombstoneOutcome;
}

/** A link record was added to or removed from the local store (S12 keeps its link-key subscriptions in step). */
export interface AdminInboundLinkChange {
  groupId: string;
  nonce: string;
  change: 'added' | 'removed';
}

export interface AdminInboundSyncRequest {
  groupId: string;
  /** The seal-authenticated asker (lowercase hex), an admin of the group. */
  requester: string;
  sourceId: string;
}

export interface AdminInboundForwarded {
  groupId: string;
  /** The seal-authenticated forwarder (lowercase hex), an admin of the group. AC-SEC-10 (S5) judges it further. */
  author: string;
  sourceId: string;
  receivedAt: number;
  message: RequestForwardedMessage;
}

export interface AdminChannelInboundDeps {
  /** The receiving account (hex, any case). */
  ownPubkey: string;
  gates: AdminInboundGates;
  links: AdminInboundLinkPort;
  /** Session-bound `allowed()` is wired into the real store at construction (S12 asserts it). */
  tombstones: Pick<TombstoneStore, 'add' | 'isDeleted' | 'enforceCap'>;
  parking: Pick<ParkingStore, 'park' | 'listForGroup' | 'remove'>;
  pending: {
    /** Removes the pending join-request rows of exactly `(groupId, nonce, requester)`; resolves the count. */
    consumeMatching(groupId: string, nonce: string, requester: string): Promise<number>;
  };
  /** S5 answers a sync request (a handover via `sendTo`, through the enqueue seam, never from inside this frame). */
  onSyncRequest(request: AdminInboundSyncRequest): void | Promise<void>;
  /** S5 applies the AC-SEC-10 rules to an authenticated forwarded request. */
  onRequestForwarded(forwarded: AdminInboundForwarded): void | Promise<void>;
  /**
   * True when the group is held locally (known at bootstrap) but not yet attached to the live set, so the gates cannot
   * answer yet. A fresh delivery for such a group is REJECTED so the library redelivers it (bounded by its processing
   * failure budget, `DEFAULT_MAX_PROCESSING_FAILURES`) once the group attaches. A group that is not held at all is dropped.
   */
  isHeldUnattached?: (groupId: string) => Promise<boolean>;
  /** False once the session's account is cleared or the lease is lost: nothing is applied or written after that. */
  allowed: () => boolean;
  now: () => number;
  /**
   * An approval tombstone was stored for `groupId`, so a pending row of it is now hidden (it is kept in storage, AC-ADM-3).
   * The composition root refreshes the visible pending list. Synchronous, never awaited; its errors are swallowed.
   */
  onApprovalRecorded?: (event: ApprovalRecordedEvent) => void | Promise<void>;
  /** Synchronous, never awaited; its errors are swallowed. */
  onLinksChanged?: (change: AdminInboundLinkChange) => void;
  /**
   * A `link-handover` of `groupId` was applied (S5: it ends the promotion wait of the sync triggers, AC-HAND-2(b)). Fires for a
   * handover released from the parking store as well, and for an EMPTY one. Synchronous, never awaited; its errors are swallowed.
   */
  onHandoverMerged?: (groupId: string) => void;
  /** Diagnostics: reason codes and counts only, never message content. */
  onDecision?: (decision: AdminInboundDecision) => void;
  /** A local storage failure, reported before it is rethrown. */
  onError?: (error: unknown) => void;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

type AdminInboundOutcome = 'applied' | 'parked' | 'dropped' | 'rejected' | 'ignored';

export interface AdminInboundDecision {
  outcome: AdminInboundOutcome;
  /** A machine code, never content. */
  reason: string;
  type?: AdminMessageType;
  /** Handover only: how many items of each kind were applied / skipped. */
  counts?: Record<string, number>;
}

interface ReevaluateParkedResult {
  /** Parked messages that now pass AC-SEC-1 and were applied (and removed). */
  applied: number;
  /** Parked messages that pass AC-SEC-1 now but are invalid or conflicting (removed). */
  rejected: number;
  /** Parked messages that still fail the admin check (kept until their 24 h expiry). */
  kept: number;
}

interface AdminChannelInbound {
  /** Register with `extensions.registerInboxHandler(APP_INBOX_KINDS.adminChannel, ...)`. */
  handler: InboxRumorHandler;
  /**
   * Re-runs AC-SEC-1 for every parked message of `groupId` (S12 calls this when the group's admin list or roster
   * changes). A message that now passes is applied exactly once and removed; one that still fails is kept (a group that
   * is momentarily not held must not cost a parked message; the 24 h TTL bounds it). The clamp uses the message's
   * ORIGINAL receipt time, so parking never extends a link's life. Rejects only for a local storage failure.
   */
  reevaluateParked(groupId: string): Promise<ReevaluateParkedResult>;
  /**
   * Runs `job` on the same promise chain as every application and re-evaluation, after everything queued before it. The
   * composition root (S12) routes LOCAL link deletion through it, so a local deletion (tombstone, then removal) cannot
   * interleave between a `link-created`'s tombstone check and its insert. `job` must not call `runExclusive`,
   * `reevaluateParked` or the handler (it would wait on itself).
   */
  runExclusive<T>(job: () => Promise<T>): Promise<T>;
}

// ---------------------------------------------------------------------------
// Parsing (structure only; field-level validation of records happens in the builders)
// ---------------------------------------------------------------------------

type Parsed = { kind: 'message'; message: AdminMessage } | { kind: 'ignored' } | { kind: 'malformed'; reason: string };

/** Validates an untrusted value (a parsed rumor body or a parked row) as an `AdminMessage`. */
function validateMessage(raw: unknown): Parsed {
  if (!isObject(raw)) return { kind: 'malformed', reason: 'not-an-object' };
  if (!isAdminMessageType(raw.type)) return { kind: 'ignored' };
  const groupId = raw.groupId;
  if (typeof groupId !== 'string' || groupId.length === 0 || groupId.length > MAX_GROUP_ID_LENGTH) return { kind: 'malformed', reason: 'invalid-group' };
  switch (raw.type) {
    case 'link-created':
      if (!isObject(raw.link)) return { kind: 'malformed', reason: 'invalid-link' };
      break;
    case 'link-deleted':
      if (!isNonce(raw.nonce)) return { kind: 'malformed', reason: 'invalid-nonce' };
      break;
    case 'link-handover':
      if (!Array.isArray(raw.links) || !Array.isArray(raw.stubs) || !Array.isArray(raw.tombstones)) return { kind: 'malformed', reason: 'invalid-handover' };
      break;
    case 'link-sync-request':
      break;
    case 'request-resolved':
      if (!isNonce(raw.nonce)) return { kind: 'malformed', reason: 'invalid-nonce' };
      if (!lowerHex(raw.requester)) return { kind: 'malformed', reason: 'invalid-requester' };
      if (raw.outcome !== 'approved' && raw.outcome !== 'denied') return { kind: 'malformed', reason: 'invalid-outcome' };
      break;
    case 'request-forwarded':
      if (!isNonce(raw.nonce)) return { kind: 'malformed', reason: 'invalid-nonce' };
      if (!isObject(raw.seal) || !isObject(raw.rumor)) return { kind: 'malformed', reason: 'invalid-forwarded' };
      break;
  }
  return { kind: 'message', message: raw as unknown as AdminMessage };
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function parseContent(content: unknown): Parsed {
  if (typeof content !== 'string') return { kind: 'malformed', reason: 'invalid-content' };
  if (content.length > MAX_ADMIN_MESSAGE_BYTES || utf8Length(content) > MAX_ADMIN_MESSAGE_BYTES) return { kind: 'malformed', reason: 'oversize' };
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return { kind: 'malformed', reason: 'not-json' };
  }
  return validateMessage(raw);
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** The session's account was cleared or its lease lost: same shape as the composition root's `assertLease` failure. */
function sessionNotWritable(): Error {
  return Object.assign(new Error('Admin channel session is not writable'), { code: 'disposed' as const });
}

/** A fresh delivery for a group that is held but not attached yet: thrown so the library redelivers it. */
class GroupNotAttachedError extends Error {
  constructor() {
    super('admin channel delivery for a held group that is not attached yet');
    this.name = 'GroupNotAttachedError';
  }
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createAdminChannelInbound: required dependency "${name}" is missing`);
}

type Authorization = 'authorized' | 'parkable' | 'unauthorized' | 'unreadable' | 'unattached';

interface Context {
  /** Seal author, lowercase hex. */
  author: string;
  /** Id of the delivery (rumor id): parking dedup key and applied-cache key. */
  sourceId: string;
  /** When the message was first received: the AC-SEC-3 clamp basis. */
  receivedAt: number;
}

export function createAdminChannelInbound(deps: AdminChannelInboundDeps): AdminChannelInbound {
  if (!deps) throw new TypeError('createAdminChannelInbound: dependencies are required');
  requireFn(deps.gates?.isGroupAdmin, 'gates.isGroupAdmin');
  requireFn(deps.gates?.isGroupMember, 'gates.isGroupMember');
  requireFn(deps.links?.get, 'links.get');
  requireFn(deps.links?.insertLive, 'links.insertLive');
  requireFn(deps.links?.insertStub, 'links.insertStub');
  requireFn(deps.links?.remove, 'links.remove');
  requireFn(deps.tombstones?.add, 'tombstones.add');
  requireFn(deps.tombstones?.isDeleted, 'tombstones.isDeleted');
  requireFn(deps.tombstones?.enforceCap, 'tombstones.enforceCap');
  requireFn(deps.parking?.park, 'parking.park');
  requireFn(deps.parking?.listForGroup, 'parking.listForGroup');
  requireFn(deps.parking?.remove, 'parking.remove');
  requireFn(deps.pending?.consumeMatching, 'pending.consumeMatching');
  requireFn(deps.onSyncRequest, 'onSyncRequest');
  requireFn(deps.onRequestForwarded, 'onRequestForwarded');
  requireFn(deps.allowed, 'allowed');
  requireFn(deps.now, 'now');
  const own = lowerHex(deps.ownPubkey);
  if (!own) throw new TypeError('createAdminChannelInbound: required dependency "ownPubkey" must be a 64-char hex pubkey');
  const { gates, links, tombstones, parking, pending, now } = deps;
  const allowedLink = () => deps.allowed();

  const emit = (decision: AdminInboundDecision): AdminInboundDecision => {
    try {
      deps.onDecision?.(decision);
    } catch {
      /* diagnostics never affect handling */
    }
    return decision;
  };
  const notify = (groupId: string, nonce: string, change: 'added' | 'removed') => {
    try {
      deps.onLinksChanged?.({ groupId, nonce, change });
    } catch {
      /* a subscriber's failure never undoes a stored change */
    }
  };

  const applied = new Set<string>();
  const remember = (sourceId: string) => {
    applied.add(sourceId);
    if (applied.size > APPLIED_ID_CACHE) applied.delete(applied.values().next().value as string);
  };

  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const decision = (outcome: AdminInboundOutcome, reason: string, type?: AdminMessageType, counts?: Record<string, number>): AdminInboundDecision => ({
    outcome,
    reason,
    ...(type ? { type } : {}),
    ...(counts ? { counts } : {}),
  });

  /**
   * AC-SEC-1 plus the AC-SEC-5 parking eligibility, from the receiver's own group state. A gate accessor failure never
   * throws (fail closed: 'unreadable'). A failure of `isHeldUnattached` (an overlay storage read) DOES propagate, so the
   * library retries the delivery within its budget instead of dropping it.
   */
  const authorize = async (groupId: string, author: string): Promise<Authorization> => {
    const failClosed = (error: unknown): Authorization => {
      // Group state that cannot be read: fail closed (a redelivery loop on corrupt state helps nobody) and say so.
      try {
        deps.onError?.(error);
      } catch {
        /* diagnostics only */
      }
      return 'unreadable';
    };
    try {
      const [receiverAdmin, authorAdmin] = await Promise.all([gates.isGroupAdmin(groupId, own), gates.isGroupAdmin(groupId, author)]);
      if (receiverAdmin && authorAdmin) return 'authorized';
    } catch (error) {
      return failClosed(error);
    }
    if (deps.isHeldUnattached && (await deps.isHeldUnattached(groupId))) return 'unattached';
    try {
      const [receiverMember, authorMember] = await Promise.all([gates.isGroupMember(groupId, own), gates.isGroupMember(groupId, author)]);
      return receiverMember && authorMember ? 'parkable' : 'unauthorized';
    } catch (error) {
      return failClosed(error);
    }
  };

  const localLinkOfGroup = async (groupId: string, nonce: string): Promise<{ link?: InviteLink; foreign: boolean }> => {
    const link = await links.get(nonce);
    if (!link) return { foreign: false };
    return link.groupId === groupId ? { link, foreign: false } : { foreign: true };
  };

  // -- link records ---------------------------------------------------------

  /** One live wire record (`link-created` or a handover entry). `requireMaker`: the seal author for `link-created`. */
  const applyLiveRecord = async (groupId: string, wire: unknown, receivedAt: number, requireMaker?: string): Promise<string> => {
    if (!isObject(wire)) return 'invalid-record';
    const record = wire as Partial<WireLinkRecord> & Record<string, unknown>;
    if (!isNonce(record.nonce)) return 'invalid-nonce';
    if (requireMaker !== undefined && lowerHex(record.makerPubkey) !== requireMaker) return 'maker-mismatch';
    if (!Array.isArray(record.relays) || record.relays.length === 0) return 'empty-relays';
    if (await tombstones.isDeleted(groupId, record.nonce)) return 'tombstoned';
    const built = buildReplicatedLinkRecord({
      nonce: record.nonce,
      groupId,
      createdAt: record.createdAt as number,
      expiresAt: record.expiresAt as number,
      privateKey: record.privateKey as string,
      relays: record.relays as string[],
      makerPubkey: record.makerPubkey as string,
      receiverPubkey: own,
      receivedAt,
      relayListEventId: typeof record.relayListEventId === 'string' ? record.relayListEventId : undefined,
    });
    if (!built) return 'invalid-record';
    const outcome = await links.insertLive(built, allowedLink);
    if (outcome === 'inserted') {
      // A deletion that landed between the tombstone check above and the insert would otherwise leave a revived link.
      // A local deletion runs on this same chain (`runExclusive`), so only a cross-tab deletion can still land here.
      if (await tombstones.isDeleted(groupId, built.nonce)) {
        const { link } = await localLinkOfGroup(groupId, built.nonce);
        if (link && link.expiredStub !== true) {
          await links.remove(built.nonce);
          notify(groupId, built.nonce, 'removed');
        }
        return 'tombstoned';
      }
      notify(groupId, built.nonce, 'added');
    }
    return outcome === 'exists-conflict' ? 'conflict' : outcome;
  };

  const applyStub = async (groupId: string, wire: unknown, receivedAt: number): Promise<string> => {
    if (!isObject(wire)) return 'invalid-record';
    const stub = wire as Partial<WireLinkStub> & Record<string, unknown>;
    if (!isNonce(stub.nonce)) return 'invalid-nonce';
    const built = buildReplicatedExpiredStub({
      nonce: stub.nonce,
      groupId,
      createdAt: stub.createdAt as number,
      expiresAt: stub.expiresAt as number,
      makerPubkey: stub.makerPubkey,
      receiverPubkey: own,
      receivedAt,
    });
    if (!built) return 'invalid-record';
    const outcome = await links.insertStub(built, allowedLink);
    return outcome === 'exists-conflict' ? 'conflict' : outcome;
  };

  // -- tombstones -------------------------------------------------------------

  /**
   * Records a `deleted` tombstone and drops the local LIVE record of that nonce and group (deletion wins).
   * The wire `expiresAt` is used only when it is a non-negative safe integer, else the local basis. The local record is
   * NOT removed when the tombstone was refused (`rejected`: invalid input): nothing then
   * stops a replayed `link-created` from reviving it, and a refused write must not have side effects. It IS removed when
   * the cap `evicted` the incoming tombstone: the deletion is genuine and wins locally, only its replay memory was shed.
   */
  const applyDeletion = async (groupId: string, nonce: string, receivedAt: number, wireExpiresAt?: unknown): Promise<string> => {
    // A nonce bound to ANOTHER group locally yields no `link` here: that link is never touched. A handover deletion
    // therefore records its tombstone anyway, while a direct `link-deleted` for such a nonce is rejected up front
    // (`group-mismatch`). Both are harmless: the tombstone is scoped by group, so it only covers THIS group's future
    // link of the same nonce and cannot affect the other group's link.
    const { link } = await localLinkOfGroup(groupId, nonce);
    const expiresAt = isSafeExpiry(wireExpiresAt) ? wireExpiresAt : tombstoneExpiryBasis(link, receivedAt);
    const result = await tombstones.add({ kind: 'deleted', groupId, nonce, expiresAt });
    if (result.outcome === 'rejected' && result.reason === 'not-allowed') return 'not-allowed';
    if (result.outcome === 'rejected') return `tombstone-${result.outcome}`;
    if (link && link.expiredStub !== true) {
      await links.remove(nonce);
      notify(groupId, nonce, 'removed');
    }
    return isStored(result) ? 'tombstoned' : `tombstone-${result.outcome}`;
  };

  const applyResolution = async (
    groupId: string,
    kind: 'denied' | 'approved',
    nonce: string,
    requester: string,
    receivedAt: number,
    wireExpiresAt?: unknown,
    origin: 'resolved' | 'handover' = 'handover',
  ): Promise<string> => {
    // AC-ADM-6: a direct denial of a requester who already holds a leaf is ignored (nothing recorded, nothing consumed).
    if (kind === 'denied' && origin === 'resolved' && (await gates.isGroupMember(groupId, requester))) return 'denial-for-member';
    const { link } = await localLinkOfGroup(groupId, nonce);
    const expiresAt = isSafeExpiry(wireExpiresAt) ? wireExpiresAt : tombstoneExpiryBasis(link, receivedAt);
    const result = await tombstones.add({ kind, groupId, nonce, requester, expiresAt });
    if (result.outcome === 'rejected' && result.reason === 'not-allowed') return 'not-allowed';
    // AC-ADM-4: a denial removes the row for good, matched on the row's own (groupId, nonce, requester) (the link record
    // may be long gone). AC-ADM-3: an approval only HIDES the row, by its approval tombstone; the row stays in storage so
    // it can be restored when the Add never arrives (hide-then-restore). The visible list filters on the tombstone.
    if (kind === 'denied') await pending.consumeMatching(groupId, nonce, requester);
    else if (isStored(result)) {
      try {
        await deps.onApprovalRecorded?.({ groupId, nonce, requester, origin, outcome: result.outcome });
      } catch {
        /* a subscriber's failure never undoes a stored tombstone */
      }
    }
    return isStored(result) ? 'tombstoned' : `tombstone-${result.outcome}`;
  };

  // -- per-type application -----------------------------------------------------

  const applyLinkCreated = async (message: LinkCreatedMessage, ctx: Context): Promise<AdminInboundDecision> => {
    const reason = await applyLiveRecord(message.groupId, message.link, ctx.receivedAt, ctx.author);
    switch (reason) {
      case 'inserted':
        return decision('applied', 'link-inserted', message.type);
      case 'exists-same':
        return decision('applied', 'already-held', message.type);
      case 'not-allowed':
        return decision('dropped', 'not-allowed', message.type);
      default:
        return decision('rejected', reason, message.type);
    }
  };

  const applyLinkDeleted = async (message: LinkDeletedMessage, ctx: Context): Promise<AdminInboundDecision> => {
    const { foreign } = await localLinkOfGroup(message.groupId, message.nonce);
    if (foreign) return decision('rejected', 'group-mismatch', message.type);
    const reason = await applyDeletion(message.groupId, message.nonce, ctx.receivedAt);
    return reason === 'not-allowed' ? decision('dropped', reason, message.type) : decision('applied', reason, message.type);
  };

  const applyRequestResolved = async (message: RequestResolvedMessage, ctx: Context): Promise<AdminInboundDecision> => {
    const { foreign } = await localLinkOfGroup(message.groupId, message.nonce);
    if (foreign) return decision('rejected', 'group-mismatch', message.type);
    const requester = lowerHex(message.requester)!;
    const kind = message.outcome === 'approved' ? 'approved' : 'denied';
    const reason = await applyResolution(message.groupId, kind, message.nonce, requester, ctx.receivedAt, undefined, 'resolved');
    if (reason === 'not-allowed') return decision('dropped', reason, message.type);
    return reason === 'denial-for-member' ? decision('ignored', reason, message.type) : decision('applied', reason, message.type);
  };

  const applyHandover = async (message: LinkHandoverMessage, ctx: Context): Promise<AdminInboundDecision> => {
    const counts: Record<string, number> = { tombstones: 0, stubs: 0, links: 0, skipped: 0, conflicts: 0 };
    const skip = (reason: string) => {
      if (reason === 'conflict') counts.conflicts++;
      else counts.skipped++;
    };
    // 1. Tombstones first, so a deletion in this payload also suppresses its live record below (order independence).
    for (const raw of message.tombstones as unknown[]) {
      if (!deps.allowed()) return decision('dropped', 'not-allowed', message.type, counts);
      const wire = isObject(raw) ? (raw as Partial<WireTombstone> & Record<string, unknown>) : undefined;
      if (!wire || !isNonce(wire.nonce)) {
        skip('invalid-tombstone');
        continue;
      }
      if (wire.kind === 'deleted') {
        const reason = await applyDeletion(message.groupId, wire.nonce, ctx.receivedAt, wire.expiresAt);
        if (reason === 'not-allowed') return decision('dropped', reason, message.type, counts);
        if (reason === 'tombstoned') counts.tombstones++;
        else skip(reason);
      } else if (wire.kind === 'denied' || wire.kind === 'approved') {
        const requester = lowerHex((wire as { requester?: unknown }).requester);
        if (!requester) {
          skip('invalid-tombstone');
          continue;
        }
        const reason = await applyResolution(message.groupId, wire.kind, wire.nonce, requester, ctx.receivedAt, wire.expiresAt);
        if (reason === 'not-allowed') return decision('dropped', reason, message.type, counts);
        if (reason === 'tombstoned') counts.tombstones++;
        else skip(reason);
      } else {
        skip('invalid-tombstone');
      }
    }
    // 2. Expired-record stubs (insert-only: never re-dated), then the per-group cap.
    let stubsInserted = 0;
    for (const raw of message.stubs as unknown[]) {
      if (!deps.allowed()) return decision('dropped', 'not-allowed', message.type, counts);
      const reason = await applyStub(message.groupId, raw, ctx.receivedAt);
      if (reason === 'inserted') {
        counts.stubs++;
        stubsInserted++;
      } else if (reason === 'not-allowed') return decision('dropped', reason, message.type, counts);
      else if (reason !== 'exists-same') skip(reason);
    }
    if (stubsInserted > 0) await tombstones.enforceCap(message.groupId);
    // 3. Live links: same builder and insert-only writer as link-created, without the maker == author check.
    for (const raw of message.links as unknown[]) {
      if (!deps.allowed()) return decision('dropped', 'not-allowed', message.type, counts);
      const reason = await applyLiveRecord(message.groupId, raw, ctx.receivedAt);
      if (reason === 'inserted') counts.links++;
      else if (reason === 'not-allowed') return decision('dropped', reason, message.type, counts);
      else if (reason !== 'exists-same') skip(reason);
    }
    return decision('applied', 'handover-merged', message.type, counts);
  };

  const apply = async (message: AdminMessage, ctx: Context): Promise<AdminInboundDecision> => {
    if (!deps.allowed()) return decision('dropped', 'not-allowed', message.type);
    switch (message.type) {
      case 'link-created':
        return applyLinkCreated(message, ctx);
      case 'link-deleted':
        return applyLinkDeleted(message, ctx);
      case 'link-handover': {
        const merged = await applyHandover(message, ctx);
        if (merged.outcome === 'applied') {
          try {
            deps.onHandoverMerged?.(message.groupId);
          } catch {
            /* a subscriber's failure never undoes a merged handover */
          }
        }
        return merged;
      }
      case 'request-resolved':
        return applyRequestResolved(message, ctx);
      case 'link-sync-request':
        await deps.onSyncRequest({ groupId: message.groupId, requester: ctx.author, sourceId: ctx.sourceId });
        return decision('applied', 'sync-request-dispatched', message.type);
      case 'request-forwarded':
        await deps.onRequestForwarded({ groupId: message.groupId, author: ctx.author, sourceId: ctx.sourceId, receivedAt: ctx.receivedAt, message });
        return decision('applied', 'forwarded-dispatched', message.type);
    }
  };

  /** Authenticates and applies one parsed message. `fresh`: first delivery (may park / drop); else a parked re-evaluation. */
  const decide = async (message: AdminMessage, ctx: Context, fresh: boolean): Promise<AdminInboundDecision> => {
    if (ctx.author === own) return decision('dropped', 'self-authored', message.type);
    const authorization = await authorize(message.groupId, ctx.author);
    if (authorization === 'authorized') {
      const result = await apply(message, ctx);
      if (result.outcome === 'applied') remember(ctx.sourceId);
      return result;
    }
    if (authorization === 'unattached') {
      // Held but not attached yet: a fresh delivery is redelivered by the library; a parked re-evaluation waits.
      if (fresh) throw new GroupNotAttachedError();
      return decision('parked', 'group-not-attached', message.type);
    }
    if (!fresh) return decision('parked', authorization === 'unreadable' ? 'group-state-unreadable' : 'still-not-admin', message.type);
    if (authorization === 'unreadable') return decision('dropped', 'group-state-unreadable', message.type);
    if (authorization === 'unauthorized') return decision('dropped', 'not-admin', message.type);
    const parked = await parking.park({ author: ctx.author, groupId: message.groupId, message, sourceId: ctx.sourceId });
    if (parked.outcome === 'rejected') return decision('dropped', `park-${parked.reason}`, message.type);
    return decision('parked', parked.outcome === 'duplicate' ? 'already-parked' : 'parked', message.type);
  };

  const handler: InboxRumorHandler = async (rumor) => {
    if (rumor.kind !== APP_INBOX_KINDS.adminChannel) return;
    const author = lowerHex(rumor.pubkey);
    if (!author) return;
    if (typeof rumor.id !== 'string' || rumor.id.length === 0) return;
    if (applied.has(rumor.id)) return;
    // Writes after session loss THROW instead of resolving: a resolved handler lets the library mark the wrap seen, and
    // the library only fences that against a lost lease / a disposed client, not against this session's own disposal
    // (S12 decision). A rejection never marks it seen; the library redelivers it to the next session (a counted
    // handler-failed deferral at worst, uncounted once its client is disposed).
    if (!deps.allowed()) throw sessionNotWritable();
    const parsed = parseContent(rumor.content);
    if (parsed.kind === 'ignored') {
      emit(decision('ignored', 'unknown-type'));
      return;
    }
    if (parsed.kind === 'malformed') {
      emit(decision('dropped', parsed.reason));
      return;
    }
    const ctx: Context = { author, sourceId: rumor.id, receivedAt: now() };
    try {
      const decided = await serial(() => decide(parsed.message, ctx, true));
      emit(decided);
      // A write refused mid-message (the session ended while it ran) is a failure, not a drop: see above.
      if (decided.outcome === 'dropped' && decided.reason === 'not-allowed') throw sessionNotWritable();
    } catch (error) {
      if (error instanceof GroupNotAttachedError) {
        emit(decision('rejected', 'group-not-attached', parsed.message.type));
        throw error;
      }
      try {
        deps.onError?.(error);
      } catch {
        /* diagnostics only */
      }
      throw error;
    }
  };

  const reevaluateParked = (groupId: string): Promise<ReevaluateParkedResult> => {
    if (typeof groupId !== 'string' || groupId.length === 0) return Promise.resolve({ applied: 0, rejected: 0, kept: 0 });
    // Single-flight per group: the whole listing and re-evaluation runs inside the serial chain, so two concurrent
    // calls cannot both list the same row and dispatch it twice.
    return serial(async () => {
      const result: ReevaluateParkedResult = { applied: 0, rejected: 0, kept: 0 };
      const rows = await parking.listForGroup(groupId);
      for (const row of rows) {
        if (applied.has(row.sourceId)) {
          // Already applied (a removal that did not stick): never apply it again.
          await parking.remove([row]);
          continue;
        }
        const parsed = validateMessage(row.message);
        if (parsed.kind !== 'message' || parsed.message.groupId !== groupId) {
          // A stored row that is no longer a valid message can never apply.
          await parking.remove([row]);
          result.rejected++;
          continue;
        }
        const ctx: Context = { author: row.author, sourceId: row.sourceId, receivedAt: row.receivedAt };
        let outcome: AdminInboundDecision;
        try {
          outcome = emit(await decide(parsed.message, ctx, false));
        } catch (error) {
          try {
            deps.onError?.(error);
          } catch {
            /* diagnostics only */
          }
          throw error;
        }
        if (outcome.outcome === 'applied' || outcome.outcome === 'rejected') {
          await parking.remove([row]);
          if (outcome.outcome === 'applied') result.applied++;
          else result.rejected++;
        } else {
          result.kept++;
        }
      }
      return result;
    });
  };

  return { handler, reevaluateParked, runExclusive: serial };
}
