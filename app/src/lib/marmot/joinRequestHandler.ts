/**
 * Join request handler — processes kind 21059 join request rumors.
 *
 * Validates nonce against invite link storage, checks mute status,
 * checks for existing membership, deduplicates by pubkey+groupId,
 * and persists PendingJoinRequest to IDB.
 *
 * The library binds the requester to the gift-wrap seal before delivering
 * the rumor to the inbox extension.
 */

import type { InboxRumorHandler } from '@941design/marmot';
import { getInviteLink, isExpired } from './inviteLinkStorage';
import type { InviteLink } from './inviteLinkStorage';
import {
  putPendingJoinRequest,
  loadAllPendingJoinRequests,
  deletePendingJoinRequest,
  hasSeenJoinRequestRumor,
  markJoinRequestRumorSeen,
} from './joinRequestStorage';
import type { PendingJoinRequest } from './joinRequestStorage';
import { PENDING_JOIN_REQUEST_TTL_MS, isPendingJoinRequestExpired } from './joinRequestTtl';
import { APP_INBOX_KINDS } from './kinds';
import type { DenyLayer } from './invitations';
import { truncateUtf8, MAX_NAME_BYTES } from '@/src/lib/contactCard';

export const JOIN_REQUEST_KIND: number = APP_INBOX_KINDS.joinRequest;

interface JoinRequestPayload {
  type: 'join_request';
  nonce: string;
  name: string;
  requesterName?: string;
}

/**
 * Parse the content of a kind 21059 rumor.
 * Returns null if the content is not a valid join request.
 */
export function parseJoinRequestContent(content: string): JoinRequestPayload | null {
  try {
    const parsed = JSON.parse(content);
    if (
      parsed &&
      parsed.type === 'join_request' &&
      typeof parsed.nonce === 'string' &&
      typeof parsed.name === 'string'
    ) {
      const trimmedRequesterName =
        typeof parsed.requesterName === 'string' ? parsed.requesterName.trim() : '';
      const requesterName = trimmedRequesterName.length > 0 ? trimmedRequesterName : undefined;
      return {
        type: 'join_request',
        nonce: parsed.nonce,
        name: parsed.name,
        requesterName,
      };
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Library inbox handler (D7 / D8, AC-JOIN-1 / AC-JOIN-5 / AC-BLK-1 join-request leg)
// ---------------------------------------------------------------------------

/**
 * Bounds of the pending-request store. Any sender that holds a link nonce can mint unlimited throwaway requester keys,
 * so the inbox handler (the only receive path) refuses to store beyond these, silently and without a bell:
 * `MAX_PENDING_JOIN_REQUESTS_PER_GROUP` per group, and a request older than `PENDING_JOIN_REQUEST_TTL_MS` no longer
 * counts and is deleted when the next request arrives (and when the list is loaded or the request approved). There is
 * deliberately NO global cap: a flood through one group's invite nonce can only fill that group's own allowance, never
 * block requests for other groups.
 */
export const MAX_PENDING_JOIN_REQUESTS_PER_GROUP = 50;
export { PENDING_JOIN_REQUEST_TTL_MS };

/** The slice of an invite link the core reads (`expiredStub`: a stub is expired, `isExpired` treats it as such, D-S8). */
type InviteLinkSlice = Pick<InviteLink, 'groupId' | 'muted' | 'expiresAt' | 'createdAt' | 'expiredStub' | 'ownerPubkey'>;

/**
 * How a request reached this admin. The core only CARRIES it (into the accepted result); the transport-binding rules
 * (the decrypting key must belong to the link of the nonce, AC-SEC-7; the forwarding author must be the link maker,
 * AC-SEC-10) are enforced by the entry's owner (S3 / S5) BEFORE it calls the core.
 */
export interface ReceivedVia {
  kind: 'legacy' | 'link-key' | 'forwarded';
  /** The link public key (lowercase hex) the request was addressed to, when the path knows it. */
  linkPubkey?: string;
}

/** One request, already stripped of its transport. */
export interface AcceptRequestInput {
  /** The join-request rumor id: the stored row's key and the remembered (seen) id. */
  eventId: string;
  /** The requester's pubkey as the transport authenticated it (any case; the core lowercases). Never a content field. */
  requester: string;
  nonce: string;
  /** Carried by admin-channel transports. When present it must equal the link's group; the legacy path resolves it from the nonce. */
  groupId?: string;
  /** Raw requester name; capped on receive by the core (the sender is untrusted). */
  nickname?: string;
  receivedVia: ReceivedVia;
}

export type AcceptRejectReason =
  | 'malformed'
  | 'blocked'
  | 'seen'
  | 'unknown-link'
  | 'muted'
  | 'expired'
  | 'group-mismatch'
  | 'tombstoned'
  | 'member'
  | 'duplicate'
  | 'full';

export type AcceptRequestResult =
  | { outcome: 'accepted'; request: PendingJoinRequest; receivedVia: ReceivedVia }
  | { outcome: 'rejected'; reason: AcceptRejectReason };

type AcceptRequest = (input: AcceptRequestInput) => Promise<AcceptRequestResult>;

/** The ports of the transport-independent acceptance core. */
export interface AcceptRequestDeps {
  /** Block predicate (S9). Called on EVERY arrival, before anything is looked up, stored or rung. */
  denyLayer: Pick<DenyLayer, 'isBlocked'>;
  /** Invite-link lookup by nonce (production: `getInviteLink`). */
  inviteLinks: { get: (nonce: string) => Promise<InviteLinkSlice | undefined> };
  /**
   * The CURRENT member pubkeys of a group (leaf holders), from the app's own synchronous roster snapshot (production:
   * the attached groups' `members()`). Sync and client-free: an inbox handler never awaits an account-scope client call.
   * An unknown group yields `[]` (the approval resolves an already-member requester as a no-op success).
   */
  memberPubkeys: (groupId: string) => readonly string[];
  /**
   * The pending-request store (production: `loadAllPendingJoinRequests` / `putPendingJoinRequest` /
   * `deletePendingJoinRequest`). `loadAll` is the ONE scan per arrival: dedup and both caps are decided on it, and
   * `save` stores without scanning again. The production store is shared by every local account and keyed by rumor id;
   * a row is scoped to its account only through the group id, so this core never filters by account (unchanged).
   */
  requests: {
    loadAll: () => Promise<readonly PendingJoinRequest[]>;
    save: (request: PendingJoinRequest) => Promise<void>;
    /** Deletes one stored request by id (TTL pruning, and the compensation of a write that raced a tombstone). */
    remove: (eventId: string) => Promise<void>;
  };
  /**
   * Deletion / denial / approval tombstones (S9, ASYNC). `has(groupId, nonce, requester)` is true for a deleted
   * `(groupId, nonce)` and for a denied or approved `(groupId, nonce, requester)`. Required: a core without it would
   * silently admit a request an admin already denied, approved or deleted.
   */
  tombstones: {
    has: (groupId: string, nonce: string, requester?: string) => Promise<boolean>;
    /**
     * Optional: true for an APPROVED `(groupId, nonce, requester)`. An approval only HIDES its row (AC-ADM-3, restorable
     * when the Add never arrives), so the purge of a rejected redelivery must leave that row alone. Production passes the
     * whole tombstone store; absent, no row is treated as approved.
     */
    isApproved?: (groupId: string, nonce: string, requester: string) => Promise<boolean>;
    /**
     * Optional, with `isApproved` and `isDeleted`: together they let the core tell an APPROVAL-ONLY tombstone from a
     * denial or deletion. An approval-only match stores the row HIDDEN (no bell, `onStoredHidden`) instead of rejecting,
     * so the AC-ADM-3 restore (`removeApproval`) finds the row on every admin, also on one that first received the
     * request while the approval already existed (VQ-S3-017). Absent any of the three, every tombstone rejects (fail closed).
     */
    isDenied?: (groupId: string, nonce: string, requester: string) => Promise<boolean>;
    isDeleted?: (groupId: string, nonce: string) => Promise<boolean>;
  };
  /** Remembered rumor ids (production: `hasSeenJoinRequestRumor` / `markJoinRequestRumorSeen`). */
  seen: { has: (rumorId: string) => Promise<boolean>; add: (rumorId: string) => Promise<void> };
  /** Clock, ms (the link expiry check and `receivedAt`). */
  now: () => number;
  /** A request was stored (the bell, AC-RECV-7). Called once per new row, on every entry; a throw is reported, never propagated. */
  onReceived: (request: PendingJoinRequest) => void;
  /**
   * A row that had already rung the bell was removed again without going through a denial or approval (a redelivery
   * rejected by a tombstone purged it): the bell's counterpart, so the badge falls by exactly one. Never called for a row
   * that did not ring. Optional; a throw is reported, never propagated.
   */
  onRetracted?: (request: PendingJoinRequest) => void;
  /**
   * A row was stored HIDDEN because an approval tombstone already matched it (no bell rang): the composition root must
   * not decrement the badge for it when it hides or consumes it. Synchronous; a throw is reported, never propagated.
   */
  onStoredHidden?: (request: PendingJoinRequest) => void;
  /**
   * True while the approval of `(groupId, nonce, requester)` can still be RESTORED in this session, i.e. a confirmation
   * timer is armed for that triple (AC-ADM-3). An approval-only tombstone stores the request hidden ONLY while this
   * holds: a hidden row outlives its tombstone (the row lives 30 days, the tombstone at most ~3), so a row nothing can
   * restore would resurface as pending once the tombstone lapsed (AC-ADM-11). Otherwise the request is rejected
   * `tombstoned` as for a denial. Absent, no approval is restorable (fail closed). Synchronous.
   */
  isRestorable?: (groupId: string, nonce: string, requester: string) => boolean;
  /**
   * The session account (lowercase hex). When set, a link record whose `ownerPubkey` is set and differs is not this
   * account's link (the invite-link store is shared by every local account, keyed by nonce) and rejects `unknown-link`.
   * A record without an owner is accepted. Production always injects it.
   */
  ownPubkey?: string;
  onError?: (error: unknown) => void;
}

const PUBKEY_PATTERN = /^[0-9a-f]{64}$/;

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createAcceptRequest: required dependency "${name}" is missing`);
}

function validateDeps(deps: AcceptRequestDeps): void {
  if (!deps) throw new TypeError('createAcceptRequest: dependencies are required');
  requireFn(deps.denyLayer?.isBlocked, 'denyLayer.isBlocked');
  requireFn(deps.inviteLinks?.get, 'inviteLinks.get');
  requireFn(deps.memberPubkeys, 'memberPubkeys');
  requireFn(deps.requests?.loadAll, 'requests.loadAll');
  requireFn(deps.requests?.save, 'requests.save');
  requireFn(deps.requests?.remove, 'requests.remove');
  requireFn(deps.tombstones?.has, 'tombstones.has');
  requireFn(deps.seen?.has, 'seen.has');
  requireFn(deps.seen?.add, 'seen.add');
  requireFn(deps.now, 'now');
  requireFn(deps.onReceived, 'onReceived');
}

/**
 * A per-key in-process lock: `run` executes `fn` after every earlier job of the same key settled; a failed job never
 * blocks the next. NOT reentrant: a job must never `run` on its own key (it would wait on itself).
 */
interface GroupLock {
  run<T>(groupId: string, fn: () => Promise<T>): Promise<T>;
}

function createGroupLock(): GroupLock {
  const chains = new Map<string, Promise<unknown>>();
  return {
    run<T>(groupId: string, fn: () => Promise<T>): Promise<T> {
      const tail = chains.get(groupId) ?? Promise.resolve();
      const job = tail.then(fn, fn);
      const settled = job.then(() => undefined, () => undefined);
      chains.set(groupId, settled);
      void settled.then(() => { if (chains.get(groupId) === settled) chains.delete(groupId); });
      return job;
    },
  };
}

/**
 * The transport-independent acceptance core (AC-RECV-6). ONE function applies the request validation for the legacy
 * inbox path, the link-key path and `request-forwarded`: for the same input and the same admin state every entry
 * yields the same accept/reject outcome. The caller (the entry) has authenticated the requester and bound the
 * transport; the core never reads a rumor, a wrap or a key.
 *
 * Order of checks, each rejecting silently (nothing stored, no bell):
 *   1. the requester or rumor id is malformed (defence in depth);
 *   2. the requester is blocked (`DenyLayer.isBlocked`, BEFORE anything else, so a blocked sender leaves no trace: not
 *      even a remembered rumor id);
 *   3. the rumor id was already accepted (library redelivery, or a replay after the request was consumed);
 *   4. unknown nonce (or a link owned by ANOTHER local account: `ownPubkey`), muted link, expired link (an expired-record
 *      stub counts as expired), a carried group id that is not the link's group;
 *   5. a tombstone: the link was deleted, or this requester was denied on this link (AC-ADM-5), or approved AND also denied or
 *      deleted. An APPROVAL-ONLY tombstone does not reject WHILE it is restorable (`isRestorable`: a confirmation timer is
 *      armed): the request is stored HIDDEN (no bell, `onStoredHidden`) so the AC-ADM-3 restore finds it on every admin
 *      (VQ-S3-017). A settled approval (handover-carried, or its timer gone) rejects `tombstoned`: a hidden row outlives its
 *      tombstone and would resurface (AC-ADM-11). A redelivery rejected here also purges any row of that request a
 *      failed earlier attempt left behind (see below);
 *   6. the requester already is a member (current leaf members);
 *   7. a pending request of the same requester and group exists (dedup by pubkey + group; the rumor id is NOT
 *      remembered: a flood of duplicates must not push other senders' remembered ids out of the bounded seen store);
 *   8. the group is full: it already holds `MAX_PENDING_JOIN_REQUESTS_PER_GROUP` live requests (older than
 *      `PENDING_JOIN_REQUEST_TTL_MS` is not live). Other groups are unaffected (no global cap).
 *
 * Serialization (the tombstone store and the pending store are two databases; there is no atomic "insert unless
 * tombstoned"). Three mechanisms, for different hazards:
 *   - a per-group, in-process lock (`GroupLock`) serializes steps 7-8, the save, the re-check AND the bell, so two
 *     concurrent arrivals (the entries are not all serial like the inbox queue) cannot both pass dedup / the cap and
 *     double-insert. The session shares the SAME lock with every consumer of pending rows (`runExclusive`): a consumer
 *     therefore sees a group's store in one of two states only, a row whose bell already rang or no row at all, never a
 *     row between its save and its bell (whose consume would decrement a badge that was never raised);
 *   - the tombstone is RE-CHECKED after the write: a tombstone that landed between step 5 and the save (a denial or an
 *     approval, which write their tombstone BEFORE consuming matching rows) either shows up in the re-check, which removes
 *     the row again and rejects `tombstoned` with no bell, or was written after the save, in which case the writer's own
 *     consume of matching rows (under the same lock) finds this row, already rung, and compensates the badge;
 *   - what the tombstone guarantees per kind: a DENIAL consumes the requester's rows on this link and suppresses every later
 *     arrival; an APPROVAL only hides its row (the row stays for restore, AC-ADM-3) and suppresses later arrivals; a
 *     link DELETION suppresses every later arrival of the nonce but does NOT consume the rows already stored (link expiry
 *     and request validation retire those).
 * A STORAGE failure (including an unreadable tombstone store: fail closed) is reported and RETHROWN: the library defers
 * the wrap and redelivers it (at-least-once). The seen-mark is written only after the request was saved and rung. If the
 * re-check itself throws, the row is removed best-effort before the rethrow, so the redelivery starts clean and rings
 * once. If that removal (or the compensation of a tombstoned write) fails too, the row survives UNRUNG, and the redelivery
 * is rejected: at step 5 the purge removes the leftover row of a denied or deleted request (never an approved one) and
 * the badge is touched only if that row had rung (`onRetracted`); a leftover of a request that is NOT tombstoned is
 * rejected as `duplicate` and never rings (a double fault, accepted). The bell rings right after the re-check, BEFORE
 * the seen-mark, and a failing seen-mark is reported but never rethrown (a rethrow after the bell would redeliver and
 * ring again; the pending duplicate check already drops that replay). The core never logs a payload or a key.
 */
export function createAcceptRequest(deps: AcceptRequestDeps, lock: GroupLock = createGroupLock()): AcceptRequest {
  validateDeps(deps);
  const { denyLayer, inviteLinks, memberPubkeys, requests, tombstones, seen, now, onReceived } = deps;
  const onError = deps.onError ?? ((e: unknown) => console.error('[marmot/joinRequests] accept', e));
  const ownPubkey = typeof deps.ownPubkey === 'string' ? deps.ownPubkey.toLowerCase() : undefined;
  const exclusive = lock.run;
  /** Rows this core saved whose bell did not ring (a failed compensation); the purge must not decrement for them. */
  const unrung = new Set<string>();

  const reject = (reason: AcceptRejectReason): AcceptRequestResult => ({ outcome: 'rejected', reason });

  /** Best-effort removal of a row this arrival saved; never throws. */
  const removeQuietly = async (eventId: string): Promise<void> => {
    try {
      await requests.remove(eventId);
      unrung.delete(eventId);
    } catch (e) {
      onError(e);
    }
  };

  /**
   * AC-ADM-5: a request a tombstone rejects must not stay visible. Removes every stored row of the same rumor id or of
   * the same (group, nonce, requester), except the hidden row of an APPROVAL. Under the group lock, so it never races a
   * denial's own consume (whichever runs first removes the row, the other finds none). Best-effort: a failure is reported.
   */
  const purgeTombstoned = async (groupId: string, nonce: string, requester: string, eventId: string): Promise<void> => {
    try {
      if (await tombstones.isApproved?.(groupId, nonce, requester)) return;
      await exclusive(groupId, async () => {
        const rows = (await requests.loadAll()).filter((r) => r.eventId === eventId || (r.groupId === groupId && r.nonce === nonce && r.pubkeyHex.toLowerCase() === requester));
        for (const row of rows) {
          await requests.remove(row.eventId);
          if (unrung.delete(row.eventId)) continue;
          try {
            deps.onRetracted?.(row);
          } catch (e) {
            onError(e);
          }
        }
      });
    } catch (e) {
      onError(e);
    }
  };

  /**
   * True exactly when the matching tombstone is an approval, no denial or deletion matches, AND the approval is still
   * restorable (a confirmation timer is armed): the row is then stored hidden. A settled approval rejects instead.
   */
  const isApprovalOnly = async (groupId: string, nonce: string, requester: string): Promise<boolean> => {
    const { isApproved, isDenied, isDeleted } = tombstones;
    if (!isApproved || !isDenied || !isDeleted) return false;
    if (!(await isApproved(groupId, nonce, requester))) return false;
    if (await isDenied(groupId, nonce, requester) || await isDeleted(groupId, nonce)) return false;
    try {
      return deps.isRestorable?.(groupId, nonce, requester) === true;
    } catch (e) {
      onError(e);
      return false;
    }
  };

  return async (input) => {
    const requester = typeof input?.requester === 'string' ? input.requester.toLowerCase() : '';
    if (!PUBKEY_PATTERN.test(requester)) return reject('malformed');
    if (typeof input.eventId !== 'string' || input.eventId.length === 0) return reject('malformed');
    if (typeof input.nonce !== 'string' || input.receivedVia === undefined) return reject('malformed');
    if (denyLayer.isBlocked(requester)) return reject('blocked');
    try {
      if (await seen.has(input.eventId)) return reject('seen');
      const link = await inviteLinks.get(input.nonce);
      if (!link || link.muted) return reject(link ? 'muted' : 'unknown-link');
      // The link store is shared by every local account: a link another account owns is unknown to this one.
      if (ownPubkey !== undefined && typeof link.ownerPubkey === 'string' && link.ownerPubkey.length > 0 && link.ownerPubkey.toLowerCase() !== ownPubkey) return reject('unknown-link');
      const at = now();
      if (isExpired(link, at)) return reject('expired');
      if (input.groupId !== undefined && input.groupId !== link.groupId) return reject('group-mismatch');
      const groupId = link.groupId;
      if (await tombstones.has(groupId, input.nonce, requester) && !(await isApprovalOnly(groupId, input.nonce, requester))) {
        await purgeTombstoned(groupId, input.nonce, requester, input.eventId);
        return reject('tombstoned');
      }
      if (memberPubkeys(groupId).some((m) => m.toLowerCase() === requester)) return reject('member');

      const stored = await exclusive<PendingJoinRequest | AcceptRejectReason>(groupId, async () => {
        const all = await requests.loadAll();
        const live: PendingJoinRequest[] = [];
        for (const r of all) {
          if (isPendingJoinRequestExpired(r, at)) {
            try {
              await requests.remove(r.eventId);
            } catch (e) {
              onError(e); // a failed prune never blocks the arrival
            }
          } else live.push(r);
        }
        const inGroup = live.filter((r) => r.groupId === groupId);
        // One row per (group, link, requester). A row of the same requester on ANOTHER link that an approval hides
        // (its Add is still pending) does not count: a request on a different link must appear (AC-ADM-5).
        let duplicate = false;
        for (const r of inGroup) {
          if (r.pubkeyHex !== requester) continue;
          if (r.nonce === input.nonce || !(await tombstones.isApproved?.(groupId, r.nonce, requester))) {
            duplicate = true;
            break;
          }
        }
        if (duplicate) return 'duplicate';
        if (inGroup.length >= MAX_PENDING_JOIN_REQUESTS_PER_GROUP) return 'full';
        // Cap on receive: the sender is untrusted, so this is the actual security control.
        const nickname = typeof input.nickname === 'string' && input.nickname.length > 0 ? truncateUtf8(input.nickname, MAX_NAME_BYTES) : undefined;
        const request: PendingJoinRequest = { pubkeyHex: requester, nonce: input.nonce, groupId, receivedAt: at, nickname, eventId: input.eventId };
        await requests.save(request);
        unrung.add(request.eventId);
        // Re-check after the write (see the serialization note above). A throw here must not leave an unrung row behind.
        let tombstoned: boolean;
        let hidden = false;
        try {
          tombstoned = await tombstones.has(groupId, input.nonce, requester);
          if (tombstoned) {
            hidden = await isApprovalOnly(groupId, input.nonce, requester);
            tombstoned = !hidden;
          }
        } catch (e) {
          await removeQuietly(request.eventId);
          throw e;
        }
        if (tombstoned) {
          await requests.remove(request.eventId);
          unrung.delete(request.eventId);
          return 'tombstoned';
        }
        unrung.delete(request.eventId);
        if (hidden) {
          // Approval-only: kept but hidden, no bell (the badge counts visible rows only).
          try {
            deps.onStoredHidden?.(request);
          } catch (e) {
            onError(e);
          }
          return request;
        }
        // The bell rings INSIDE the lock: a consumer holding the lock sees this row only once it has rung.
        try {
          onReceived(request);
        } catch (e) {
          onError(e);
        }
        return request;
      });
      if (typeof stored === 'string') return reject(stored);

      try {
        await seen.add(input.eventId);
      } catch (e) {
        onError(e);
      }
      return { outcome: 'accepted', request: stored, receivedVia: input.receivedVia };
    } catch (e) {
      onError(e);
      throw e;
    }
  };
}

/** The entry fields a caller supplies; the entry itself fixes `receivedVia`. */
type TransportRequestInput = Omit<AcceptRequestInput, 'receivedVia'>;

/**
 * The acceptance core and its three entries, sharing ONE per-group serialization (build one per session and hand the
 * same instance to every transport):
 *   - `inboxHandler`: the library inbox handler of the legacy path (kind 21059), `receivedVia.kind === 'legacy'`;
 *   - `acceptViaLinkKey`: the link-key path (S3), `receivedVia.kind === 'link-key'` with the key's public part;
 *   - `acceptForwarded`: `request-forwarded` (S5), `receivedVia.kind === 'forwarded'`.
 * The entries add no rule of their own; the transport-binding checks are their owners' (S3 / S5).
 */
export interface JoinRequestAcceptance {
  acceptRequest: AcceptRequest;
  inboxHandler: InboxRumorHandler;
  acceptViaLinkKey: (input: TransportRequestInput, linkPubkey: string) => Promise<AcceptRequestResult>;
  acceptForwarded: (input: TransportRequestInput, linkPubkey?: string) => Promise<AcceptRequestResult>;
  /**
   * The per-group lock the core writes under. EVERY consumer of a group's pending rows that also adjusts the badge
   * (an inbound `request-resolved denied`, S4's local deny / approve) runs its consume inside it, so it never observes a
   * row between its save and its bell. `fn` must never await a job that itself needs this lock (the lock is not
   * reentrant) nor anything that waits on the acceptance entries. No cycle exists today: the lock holders (the core's
   * arrival job, the purge, a consume) await only storage and synchronous callbacks; the S10 inbound chain may wait for
   * the lock (it awaits `runExclusive` from `consumeMatching`), but nothing under the lock ever waits on that chain.
   */
  runExclusive<T>(groupId: string, fn: () => Promise<T>): Promise<T>;
}

export function createJoinRequestAcceptance(deps: AcceptRequestDeps): JoinRequestAcceptance {
  const lock = createGroupLock();
  const acceptRequest = createAcceptRequest(deps, lock);
  const malformed: AcceptRequestResult = { outcome: 'rejected', reason: 'malformed' };
  const keyOf = (linkPubkey: unknown): string | null => (typeof linkPubkey === 'string' && PUBKEY_PATTERN.test(linkPubkey.toLowerCase()) ? linkPubkey.toLowerCase() : null);
  return {
    acceptRequest,
    inboxHandler: legacyInboxHandler(acceptRequest),
    // A malformed link key (never throws synchronously) is a malformed request: nothing stored, no bell.
    acceptViaLinkKey: async (input, linkPubkey) => {
      const key = keyOf(linkPubkey);
      return key === null ? malformed : acceptRequest({ ...input, receivedVia: { kind: 'link-key', linkPubkey: key } });
    },
    acceptForwarded: async (input, linkPubkey) => {
      const key = linkPubkey === undefined ? undefined : keyOf(linkPubkey);
      return key === null ? malformed : acceptRequest({ ...input, receivedVia: { kind: 'forwarded', linkPubkey: key } });
    },
    runExclusive: lock.run,
  };
}

/**
 * Handler for `extensions.registerInboxHandler(APP_INBOX_KINDS.joinRequest, ...)`.
 *
 * It runs INSIDE a library frame on the serial inbox queue (it blocks all inbox dispatch, Welcomes included), so it
 * follows the inbox-handler rules: it validates, persists and returns; it calls no account-scope client method and
 * enqueues nothing (approval is a separate UI-driven, queue-run step). Its own work: the kind and sender shape, then
 * `parseJoinRequestContent`; everything else is `acceptRequest`. The requester is `rumor.pubkey` (lowercased), never a
 * field of the content. The requester name travels only inside the rumor content (inside the gift wrap).
 */
function legacyInboxHandler(acceptRequest: AcceptRequest): InboxRumorHandler {
  return async (rumor) => {
    if (rumor.kind !== JOIN_REQUEST_KIND) return;
    const sender = typeof rumor.pubkey === 'string' ? rumor.pubkey.toLowerCase() : '';
    if (!PUBKEY_PATTERN.test(sender)) return;
    if (typeof rumor.id !== 'string' || rumor.id.length === 0) return;
    const payload = parseJoinRequestContent(rumor.content);
    if (!payload) return;
    await acceptRequest({ eventId: rumor.id, requester: sender, nonce: payload.nonce, nickname: payload.requesterName, receivedVia: { kind: 'legacy' } });
  };
}

/** The legacy inbox handler over its ports (see `legacyInboxHandler`); equivalent to `createJoinRequestAcceptance(deps).inboxHandler`. */
export function createJoinRequestInboxHandler(deps: AcceptRequestDeps): InboxRumorHandler {
  return createJoinRequestAcceptance(deps).inboxHandler;
}

/**
 * The production ports of `createJoinRequestInboxHandler` (idb-backed stores). Each member is a thin wrapper resolved
 * at call time, so importing this module never reads a storage export eagerly.
 */
export const joinRequestStorePorts = {
  inviteLinks: { get: (nonce: string) => getInviteLink(nonce) },
  requests: {
    loadAll: () => loadAllPendingJoinRequests(),
    save: (request: PendingJoinRequest) => putPendingJoinRequest(request),
    remove: (eventId: string) => deletePendingJoinRequest(eventId),
  },
  seen: {
    has: (rumorId: string) => hasSeenJoinRequestRumor(rumorId),
    add: (rumorId: string) => markJoinRequestRumorSeen(rumorId, Date.now()),
  },
} as const;
