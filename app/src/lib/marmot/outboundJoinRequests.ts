/**
 * outboundJoinRequests.ts — Outbound join-request record store (S4,
 * epic: group-invite-link-onboarding).
 *
 * IndexedDB-backed record of join requests THIS device has sent, keyed by
 * requester account and nonce. Legacy nonce-only rows remain available to the UI.
 *
 * Written only on a SUCCESSFUL join-request send (joinRequestSender.ts) — a
 * failed send writes nothing (AC-AUTO-1). Consulted by the auto-accept
 * correlation (invitations/autoAccept.ts) to match an invitation's sponsor
 * against an admin this device requested to join.
 *
 * Pure of React (AC-BOUND-1): the `useOutboundJoinRequests` hook lives in
 * `src/hooks/useOutboundJoinRequests.ts` and reads this module's
 * subscribe/snapshot surface.
 *
 * Correlation starts from `adminPubkeyHex` (the sponsor of the invitation) and is
 * narrowed by the group NAME the sponsor claims (invite context; see
 * invitations/autoAccept.ts). The `nonce` never reaches the Welcome (it lives solely
 * in the join-request rumor, a separate message — see DD-3 / AC-AUTO-4) and MUST NOT
 * be used as a Welcome-side correlation key; it remains the record's storage key
 * purely for identity/lookup purposes on the sender's own device.
 *
 * Admission proofs (cross-admin admission, S7): a Welcome from an admin other than `adminPubkeyHex` is auto-accepted only
 * against a link-key-signed admission proof (invitations/autoAccept.ts, linkAdmission/admissionProof.ts). The proofs
 * received for a send live on that send's record (`admissionProofs`), so the consent matcher, which runs synchronously
 * inside the claim transaction, reads them from the very row it decides on: persisted before matching by construction,
 * wiped with the row, bounded per send. The record holds the link PUBLIC key only (`linkPubkey`); a proof carries a
 * signature, never the link private key.
 */

import { createStore, entries, clear, get, promisifyRequest } from 'idb-keyval';
import { MAX_ADMISSION_PROOFS_PER_REQUEST, normaliseAdmissionProof, type AdmissionProof } from './linkAdmission/admissionProof';

export interface OutboundJoinRequestRecord {
  /** Hex nonce from the invite link, never read back from an inbound Welcome. */
  nonce: string;
  /** Authenticated requester account. Missing on legacy rows, which confer no automatic consent. */
  accountPubkey?: string;
  /** The admin's pubkey (hex), matched against the Welcome's authenticated sponsor. */
  adminPubkeyHex: string;
  /** Lowercase hex public key of the link the request was addressed to; absent for an old-format (`admin=`) send. */
  linkPubkey?: string;
  /** The group name from the invite link, used to disambiguate when this
   *  admin has more than one unexpired record (AC-AUTO-4a). */
  groupName: string;
  /** Date.now() at send time. */
  sentAt: number;
  /** Exact group of the Welcome bound to this send, when known. */
  claimedGroupId?: string;
  /** Missing on fresh sends. A claim survives failed accepts and deletes. */
  claimedInvitationId?: string;
  /**
   * Lowercase sponsor of the Welcome that acquired the claim (the approving admin, which may differ from `adminPubkeyHex`).
   * A resumed claim uses it for the blocked-sponsor and context-name checks; legacy claims without it fall back to `admin=`.
   */
  claimedSponsor?: string;
  /**
   * Link-key-signed admission proofs received for this send (at most `MAX_ADMISSION_PROOFS_PER_REQUEST`, one per
   * approver and group), persisted by `addAdmissionProofToOutboundJoinRequest` after the handler verified them against
   * `linkPubkey`. Re-verified by the consent matcher at decision time. Absent on a send that received none.
   */
  admissionProofs?: AdmissionProof[];
}

export interface OutboundJoinRequestConsent extends OutboundJoinRequestRecord {
  accountPubkey: string;
}

type StoredOutboundJoinRequestConsent = OutboundJoinRequestConsent & { claimToken?: string };

export type OutboundJoinRequestClaimResult =
  | { kind: 'unavailable' }
  | { kind: 'existing' }
  | { kind: 'acquired'; token: string };

/** A synchronous consent check used inside the IndexedDB write transaction. */
export type MatchOutboundJoinRequest = (record: Readonly<OutboundJoinRequestConsent>, checkedAt: number) => boolean;

// ---------------------------------------------------------------------------
// IDB store
// ---------------------------------------------------------------------------

const outboundJoinRequestStore = createStore('few-outbound-join-requests', 'requests');
const ownedKey = (accountPubkey: string, nonce: string): [string, string] => [accountPubkey, nonce];
const requestLocks = new Map<string, Promise<void>>();

/** Orders cancellation against the final consent check and SDK handoff. */
export async function withOutboundJoinRequestLock<T>(accountPubkey: string | undefined, nonce: string, run: () => Promise<T>): Promise<T> {
  const key = `few-outbound-join:${JSON.stringify([accountPubkey, nonce])}`;
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request(key, run);
  const result = (requestLocks.get(key) ?? Promise.resolve()).then(run);
  const tail = result.then(() => undefined, () => undefined);
  requestLocks.set(key, tail);
  void tail.then(() => {
    if (requestLocks.get(key) === tail) requestLocks.delete(key);
  });
  return result;
}

export function createOutboundJoinRequestStore() {
  return outboundJoinRequestStore;
}

// ---------------------------------------------------------------------------
// Bounds (AC-AUTO-6)
// ---------------------------------------------------------------------------

/** Global cap on total stored records, consistent with the existing
 *  pending-invitation cap (epic-walled-garden-v2 AC-INVITE-3). */
export const OUTBOUND_JOIN_REQUEST_CAP = 256;

/** Minimum record lifetime: admin approval can legitimately lag by days, so
 *  the TTL floor is generous (>= 7 days, AC-AUTO-6). */
export const OUTBOUND_JOIN_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function isOutboundJoinRequestExpired(record: Pick<OutboundJoinRequestRecord, 'sentAt'>, now: number): boolean {
  return now - record.sentAt >= OUTBOUND_JOIN_REQUEST_TTL_MS;
}

// ---------------------------------------------------------------------------
// Joined-via-request marker (S13, AC-ADM-9 competing Welcome)
//
// When a request's claim is consumed (the join completed), the same transaction leaves a per-account marker
// `{ groupId, expiresAt = sentAt + TTL }` in this store under a key no request can have (`[account, '\u0000joined:' + groupId]`,
// no `nonce` on the value, so every record reader rejects it). It is what lets the requester recognise a LATER Welcome of
// that group (the second approver's) as part of the same admission, for the lifetime of the consumed request only.
// ---------------------------------------------------------------------------

const markerKey = (accountPubkey: string, groupId: string): [string, string] => [accountPubkey, `\u0000joined:${groupId}`];

interface JoinedGroupMarker { joinedGroupMarker: true; accountPubkey: string; groupId: string; expiresAt: number }

const isJoinedGroupMarker = (value: unknown): value is JoinedGroupMarker =>
  !!value && typeof value === 'object' && (value as { joinedGroupMarker?: unknown }).joinedGroupMarker === true;

/** True while an unexpired marker of `(account, groupId)` exists; an expired one is deleted on the way. A read failure rejects. */
export async function hasJoinedGroupMarker(accountPubkey: string, groupId: string, now = Date.now()): Promise<boolean> {
  if (!accountPubkey || !groupId) return false;
  const key = markerKey(accountPubkey, groupId);
  const found = await get<unknown>(key, outboundJoinRequestStore);
  if (!isJoinedGroupMarker(found) || found.accountPubkey !== accountPubkey || found.groupId !== groupId) return false;
  if (now < found.expiresAt) return true;
  await outboundJoinRequestStore('readwrite', (store) => { store.delete(key); return promisifyRequest(store.transaction); }).catch(() => undefined);
  return false;
}

/** Group leave / purge: the account's marker of the group goes with it. */
export async function deleteJoinedGroupMarker(accountPubkey: string, groupId: string): Promise<void> {
  const key = markerKey(accountPubkey, groupId);
  await outboundJoinRequestStore('readwrite', (store) => { store.delete(key); return promisifyRequest(store.transaction); });
}

/** Account wipe (one account) or full wipe (none): every marker goes; requests are untouched. */
export async function clearJoinedGroupMarkers(accountPubkey?: string): Promise<void> {
  await outboundJoinRequestStore('readwrite', (store) => {
    const scan = store.openCursor();
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      const value = cursor.value as unknown;
      if (isJoinedGroupMarker(value) && (accountPubkey === undefined || value.accountPubkey === accountPubkey)) store.delete(cursor.primaryKey);
      cursor.continue();
    };
    return promisifyRequest(store.transaction);
  });
}

/** Drops every expired marker of every local account; resolves the count. */
export async function pruneJoinedGroupMarkers(now = Date.now()): Promise<number> {
  let removed = 0;
  await outboundJoinRequestStore('readwrite', (store) => {
    const scan = store.openCursor();
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      const value = cursor.value as unknown;
      if (isJoinedGroupMarker(value) && now >= value.expiresAt) { store.delete(cursor.primaryKey); removed++; }
      cursor.continue();
    };
    return promisifyRequest(store.transaction);
  });
  return removed;
}

/** A pre-upgrade binding can already have joined while its exact group is being recovered. */
export function hasUnresolvedOutboundJoinClaim(record: OutboundJoinRequestRecord): boolean {
  return record.claimedInvitationId !== undefined && record.claimedGroupId === undefined;
}

// ---------------------------------------------------------------------------
// Reactive read layer (S2, epic: invite-link-awaiting-landing)
//
// Additive on top of the async CRUD above — no wire behavior, storage keys,
// TTL value, or auto-accept correlation semantics change here. Mirrors
// pendingInvitations.ts's _snapshot/_listeners/_emit()/subscribe()/
// getSnapshot() shape, with one addition pendingInvitations.ts does not need:
// a `_loaded` flag, since this store is IDB-backed (async) rather than
// localStorage-backed (always synchronously "loaded").
// ---------------------------------------------------------------------------

const EMPTY_SNAPSHOT: readonly OutboundJoinRequestRecord[] = [];

let _snapshot: readonly OutboundJoinRequestRecord[] = EMPTY_SNAPSHOT;
const _listeners = new Set<() => void>();
let _loaded = false;
let _loadStarted = false;
let snapshotRefresh = Promise.resolve();

/**
 * Recomputes the cached snapshot from a full record set, filtering to
 * unexpired-only (AC-STORE-2: the TTL filter is evaluated at snapshot-compute
 * time — i.e. exactly here, at each mutation/load point — not lazily inside
 * `getSnapshot()` on every call, which would defeat the stable-reference
 * guarantee below since "now" changes constantly).
 *
 * Replaces `_snapshot` with a NEW array reference only when the filtered
 * visible fields differ from the current snapshot.
 */
function _recomputeSnapshot(all: OutboundJoinRequestRecord[]): void {
  const now = Date.now();
  const unexpired = all.filter((record) => !isOutboundJoinRequestExpired(record, now));

  const unchanged =
    unexpired.length === _snapshot.length &&
    unexpired.every((record, i) => {
      const previous = _snapshot[i];
      return record.nonce === previous.nonce &&
        record.accountPubkey === previous.accountPubkey &&
        record.adminPubkeyHex === previous.adminPubkeyHex &&
        record.linkPubkey === previous.linkPubkey &&
        record.groupName === previous.groupName &&
        record.sentAt === previous.sentAt &&
        record.claimedGroupId === previous.claimedGroupId &&
        record.claimedInvitationId === previous.claimedInvitationId;
    });
  if (unchanged) return;

  _snapshot = unexpired;
}

function _emit(): void {
  _listeners.forEach((listener) => listener());
}

function _ensureLoadStarted(): void {
  if (_loadStarted) return;
  _loadStarted = true;
  void refreshSnapshotAfterMutation();
}

/**
 * Subscribe to reactive-store changes — for useSyncExternalStore. Kicks off
 * the async initial load on the first-ever subscribe (idempotent alongside
 * the module-init-time trigger below via the `_loadStarted` guard).
 */
export function subscribe(listener: () => void): () => void {
  _listeners.add(listener);
  _ensureLoadStarted();
  return () => _listeners.delete(listener);
}

/** Synchronous, cached snapshot accessor — for useSyncExternalStore. Never
 *  performs I/O; the underlying array is treated as immutable. */
export function getSnapshot(): OutboundJoinRequestRecord[] {
  return _snapshot as OutboundJoinRequestRecord[];
}

/** Stable empty snapshot for SSR/static export — mirrors pendingInvitations.ts
 *  / unreadStore.ts's getServerSnapshot() pattern. */
export function getServerSnapshot(): OutboundJoinRequestRecord[] {
  return EMPTY_SNAPSHOT as OutboundJoinRequestRecord[];
}

/** Whether the async initial load has resolved (success or failure). */
export function isOutboundJoinRequestsLoaded(): boolean {
  return _loaded;
}

/** Synchronous `loaded`-flag accessor for useSyncExternalStore. Returns a
 *  PRIMITIVE boolean so useSyncExternalStore's Object.is check detects the
 *  one-shot false→true transition even when the loaded record set is empty
 *  (see `useOutboundJoinRequests` for why that case is the bug this fixes). */
export function getLoadedSnapshot(): boolean {
  return _loaded;
}

/** SSR/static-export loaded snapshot — always false before hydration. */
export function getLoadedServerSnapshot(): boolean {
  return false;
}

// Kick off the initial load at module-init time in a browser environment, not
// only on first subscribe — mirrors pendingInvitations.ts's bottom-of-file
// `if (typeof window !== 'undefined')` guard, but fires the async load
// without awaiting, so a component calling
// `getSnapshot()` before ever subscribing still eventually sees loaded data.
// The first-subscribe trigger in `subscribe()` above is a redundant guard for
// SSR/module-eval environments where `window` may not exist yet at import
// time but a subscribe happens later client-side; both paths are idempotent
// via `_loadStarted`.
if (typeof window !== 'undefined') {
  _ensureLoadStarted();
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/**
 * Persist a send under its account and nonce, or its nonce for legacy callers.
 *
 * At capacity, evict the oldest unbound send. A bound row survives eviction
 * and same-nonce saves until its claim is consumed or explicitly cleared.
 * Returns whether consent was saved. Never throws: a storage failure here must not surface as
 * a user-visible error on a send that has ALREADY succeeded at the relay
 * layer (AC-AUTO-1 only governs whether a record is written, not whether
 * `sendJoinRequest` itself succeeds).
 */
export async function saveOutboundJoinRequest(record: OutboundJoinRequestRecord): Promise<boolean> {
  let saved = false;
  try {
    const key = record.accountPubkey === undefined ? record.nonce : ownedKey(record.accountPubkey, record.nonce);
    const { claimedGroupId: _groupId, claimedInvitationId: _invitationId, claimedSponsor: _sponsor, ...send } = record;
    await outboundJoinRequestStore('readwrite', (store) => {
      const read = store.get(key);
      read.onsuccess = () => {
        const existing = read.result as StoredOutboundJoinRequestConsent | undefined;
        if (existing !== undefined) {
          if (existing.claimedInvitationId === undefined) {
            store.put(send, key);
            saved = true;
          } else {
            saved = sameSend(existing, send);
          }
          return;
        }
        const count = store.count();
        count.onsuccess = () => {
          if (count.result < OUTBOUND_JOIN_REQUEST_CAP) {
            store.put(send, key);
            saved = true;
            return;
          }
          const scan = store.openCursor();
          let oldest: { key: IDBValidKey; sentAt: number } | undefined;
          let requests = 0; // joined-group markers are not sends: they never count toward the cap
          scan.onsuccess = () => {
            const cursor = scan.result;
            if (!cursor) {
              if (requests < OUTBOUND_JOIN_REQUEST_CAP) {
                store.put(send, key);
                saved = true;
              } else if (oldest) {
                store.delete(oldest.key);
                store.put(send, key);
                saved = true;
              }
              return;
            }
            const candidate = cursor.value as StoredOutboundJoinRequestConsent;
            if (!isJoinedGroupMarker(candidate)) requests += 1;
            if (!isJoinedGroupMarker(candidate) && candidate.claimedInvitationId === undefined && (!oldest || candidate.sentAt <= oldest.sentAt)) {
              oldest = { key: cursor.primaryKey, sentAt: candidate.sentAt };
            }
            cursor.continue();
          };
        };
      };
      return promisifyRequest(store.transaction);
    });
  } catch {
    // Never throw — see doc comment above.
    saved = false;
  }

  await refreshSnapshotAfterMutation();
  return saved;
}

function refreshSnapshotAfterMutation(options: {
  onReadFailure?: () => void;
} = {}): Promise<void> {
  // Publish in read order, including the initial load, so an older snapshot cannot undo a later cancellation.
  const refresh = snapshotRefresh.then(async () => {
    try {
      const persisted = await entries<IDBValidKey, StoredOutboundJoinRequestConsent>(outboundJoinRequestStore);
      _recomputeSnapshot(persisted.filter(([, value]) => !isJoinedGroupMarker(value)).map(([, { claimToken: _token, admissionProofs: _proofs, ...record }]) => record));
    } catch {
      options.onReadFailure?.();
    } finally {
      _loaded = true;
      _emit();
    }
  });
  snapshotRefresh = refresh.catch(() => undefined);
  return snapshotRefresh;
}

function sameSend(record: OutboundJoinRequestRecord, expected: OutboundJoinRequestRecord): boolean {
  return record.accountPubkey === expected.accountPubkey && record.nonce === expected.nonce &&
    record.adminPubkeyHex === expected.adminPubkeyHex && record.groupName === expected.groupName &&
    record.sentAt === expected.sentAt;
}

function removeDeletedFromSnapshot(deleted: OutboundJoinRequestRecord): void {
  _recomputeSnapshot(_snapshot.filter((record) => !sameSend(record, deleted)));
}

function associateSnapshot(expected: OutboundJoinRequestRecord, invitationId: string, groupId: string): void {
  _recomputeSnapshot(_snapshot.map((record) => sameSend(record, expected)
    ? { ...record, claimedGroupId: groupId, claimedInvitationId: invitationId } : record));
}

function isAccountRecord(
  key: IDBValidKey,
  record: OutboundJoinRequestRecord,
  accountPubkey: string,
): record is OutboundJoinRequestConsent {
  return accountPubkey.length > 0 && record.accountPubkey === accountPubkey &&
    Array.isArray(key) && key.length === 2 && key[0] === accountPubkey && key[1] === record.nonce;
}

/** Enumerate existing claims for exact outcome reconciliation, including expired sends. */
export async function loadBoundOutboundJoinRequests(accountPubkey: string): Promise<OutboundJoinRequestConsent[]> {
  const all = await entries<IDBValidKey, OutboundJoinRequestConsent & { claimToken?: string }>(outboundJoinRequestStore);
  return all.flatMap(([key, { claimToken: _token, ...record }]) =>
    isAccountRecord(key, record, accountPubkey) &&
      typeof record.claimedInvitationId === 'string' && record.claimedInvitationId.length > 0 ? [record] : [],
  );
}

/**
 * Scoped reads require the account to match both the key and the row.
 * The one-argument form reads legacy records for manual use.
 */
export async function loadUnexpiredOutboundJoinRequestsForAdmin(
  adminPubkeyHex: string,
): Promise<OutboundJoinRequestRecord[]>;
export async function loadUnexpiredOutboundJoinRequestsForAdmin(
  accountPubkey: string,
  adminPubkeyHex: string,
): Promise<OutboundJoinRequestConsent[]>;
export async function loadUnexpiredOutboundJoinRequestsForAdmin(
  accountPubkey: string,
  adminPubkeyHex?: string,
): Promise<OutboundJoinRequestRecord[]> {
  const all = await entries<IDBValidKey, OutboundJoinRequestRecord & { claimToken?: string }>(outboundJoinRequestStore);
  const now = Date.now();
  return all.flatMap(([key, { claimToken: _token, ...record }]) => {
    if (record.adminPubkeyHex !== (adminPubkeyHex ?? accountPubkey) || isOutboundJoinRequestExpired(record, now)) return [];
    const matches = adminPubkeyHex === undefined
      ? key === record.nonce && record.accountPubkey === undefined
      : isAccountRecord(key, record, accountPubkey);
    return matches ? [record] : [];
  });
}

/** The unexpired send of one nonce for this account (with its admission proofs), or `undefined`. A read failure rejects. */
export async function loadOutboundJoinRequest(accountPubkey: string, nonce: string): Promise<OutboundJoinRequestConsent | undefined> {
  if (!accountPubkey) return undefined;
  const key = ownedKey(accountPubkey, nonce);
  const found = await get<StoredOutboundJoinRequestConsent>(key, outboundJoinRequestStore);
  if (!found) return undefined;
  const { claimToken: _token, ...record } = found;
  return isAccountRecord(key, record, accountPubkey) && !isOutboundJoinRequestExpired(record, Date.now()) ? record : undefined;
}

/**
 * This account's unexpired sends that carry a link public key (`linkPubkey`): the candidates for a Welcome from an admin
 * other than the URL's `admin=` (admission proof, S7). Legacy `admin=` sends and other accounts' rows are not returned.
 */
export async function loadUnexpiredLinkedOutboundJoinRequests(accountPubkey: string): Promise<OutboundJoinRequestConsent[]> {
  const all = await entries<IDBValidKey, StoredOutboundJoinRequestConsent>(outboundJoinRequestStore);
  const now = Date.now();
  return all.flatMap(([key, { claimToken: _token, ...record }]) =>
    isAccountRecord(key, record, accountPubkey) && typeof record.linkPubkey === 'string' &&
      !isOutboundJoinRequestExpired(record, now) ? [record] : []);
}

/** Compare the send observed by correlation with the current row, then commit the change atomically. */
function changeOutboundJoinRequest<Result>(
  accountPubkey: string,
  expected: Readonly<OutboundJoinRequestConsent>,
  unmatched: Result,
  change: (store: IDBObjectStore, current: StoredOutboundJoinRequestConsent, key: [string, string]) => Result,
  claimCheck?: { invitationId: string; matchNewClaim?: MatchOutboundJoinRequest },
): Promise<Result> {
  if (!accountPubkey || expected.accountPubkey !== accountPubkey) return Promise.resolve(unmatched);
  const key = ownedKey(accountPubkey, expected.nonce);
  return outboundJoinRequestStore('readwrite', (store) => {
    const read = store.get(key);
    let result = unmatched;
    read.onsuccess = () => {
      const current = read.result as StoredOutboundJoinRequestConsent | undefined;
      if (!current || !sameSend(current, expected)) return;
      if (!claimCheck) {
        result = change(store, current, key);
        return;
      }
      // Check and mutate in the same readwrite transaction, including expired claims.
      const { invitationId, matchNewClaim } = claimCheck;
      const checkedAt = Date.now();
      const newClaim = current.claimedInvitationId === undefined ? matchNewClaim : undefined;
      if (newClaim && !newClaim(current, checkedAt)) return;
      const scan = store.openCursor();
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) {
          result = change(store, current, key);
          return;
        }
        const other = cursor.value as StoredOutboundJoinRequestConsent;
        if (other && other.nonce !== current.nonce && isAccountRecord(cursor.primaryKey, other, accountPubkey)) {
          if (other.claimedInvitationId === invitationId) return;
          if (other.claimedInvitationId === undefined && newClaim?.(other, checkedAt)) return;
        }
        cursor.continue();
      };
    };
    return promisifyRequest(store.transaction).then(() => result);
  });
}

/**
 * Bind an unexpired send to one invitation, or confirm its unique existing claim.
 * Auto-accept supplies the Welcome's consent predicate to reject a competing unclaimed send atomically.
 */
export async function claimOutboundJoinRequest(
  accountPubkey: string,
  expected: Readonly<OutboundJoinRequestConsent>,
  invitationId: string,
  match?: MatchOutboundJoinRequest,
  groupId?: string,
  /** The Welcome's sponsor, persisted as `claimedSponsor` when this call acquires the claim. */
  sponsor?: string,
): Promise<OutboundJoinRequestClaimResult> {
  const unavailable = { kind: 'unavailable' } as const;
  const token = crypto.randomUUID();
  const result = await changeOutboundJoinRequest<OutboundJoinRequestClaimResult>(accountPubkey, expected, unavailable, (store, current, key) => {
    if (isOutboundJoinRequestExpired(current, Date.now())) return unavailable;
    if (expected.claimedInvitationId !== undefined && current.claimedInvitationId !== expected.claimedInvitationId) {
      return unavailable;
    }
    if (groupId !== undefined && current.claimedGroupId !== undefined && current.claimedGroupId !== groupId) {
      return unavailable;
    }
    if (current.claimedInvitationId !== undefined) {
      if (current.claimedInvitationId !== invitationId) return unavailable;
      if (groupId !== undefined && current.claimedGroupId === undefined) {
        store.put({ ...current, claimedGroupId: groupId }, key);
      }
      return { kind: 'existing' };
    }
    store.put({
      ...current,
      claimedInvitationId: invitationId,
      claimToken: token,
      ...(groupId === undefined ? {} : { claimedGroupId: groupId }),
      ...(sponsor === undefined ? {} : { claimedSponsor: sponsor.toLowerCase() }),
    }, key);
    return { kind: 'acquired', token };
  }, { invitationId, matchNewClaim: match });
  if (groupId !== undefined && result.kind !== 'unavailable') {
    await refreshSnapshotAfterMutation({
      // The claim committed. Preserve its token and update only the exact send currently visible in the cache.
      onReadFailure: () => associateSnapshot(expected, invitationId, groupId),
    });
  }
  return result;
}

export type AdmissionProofStoreOutcome = 'stored' | 'duplicate' | 'unavailable';

/**
 * Persists a received admission proof into the exact send it answers (AC-JOIN-3: durable BEFORE any consent matching
 * reads it), in one readwrite transaction. The caller (the proof inbox handler) has already verified the signature
 * against `expected.linkPubkey`; this write is the storage bound, not the authority (the matcher re-verifies):
 *   - `unavailable`  the row is gone, replaced by another send of the nonce, expired, belongs to another account, holds
 *                    no link key, was addressed to a different link key than `expected`, or the proof is malformed or
 *                    names another nonce or requester;
 *   - `duplicate`    a proof of the same approver and group is already held (a redelivery);
 *   - `stored`       appended; past `MAX_ADMISSION_PROOFS_PER_REQUEST` the oldest is dropped.
 * A storage failure rejects. Does not touch the claim state, and does not refresh the UI snapshot (proofs are not in it).
 */
export function addAdmissionProofToOutboundJoinRequest(
  accountPubkey: string,
  expected: Readonly<OutboundJoinRequestConsent>,
  proofValue: AdmissionProof,
): Promise<AdmissionProofStoreOutcome> {
  const proof = normaliseAdmissionProof(proofValue);
  if (!proof) return Promise.resolve('unavailable');
  return changeOutboundJoinRequest<AdmissionProofStoreOutcome>(accountPubkey, expected, 'unavailable', (store, current, key) => {
    if (isOutboundJoinRequestExpired(current, Date.now())) return 'unavailable';
    if (typeof current.linkPubkey !== 'string' || current.linkPubkey !== expected.linkPubkey) return 'unavailable';
    if (proof.nonce !== current.nonce || proof.requester !== accountPubkey.toLowerCase()) return 'unavailable';
    const held = (Array.isArray(current.admissionProofs) ? current.admissionProofs : []).flatMap((p) => {
      const normal = normaliseAdmissionProof(p);
      return normal ? [normal] : [];
    });
    if (held.some((p) => p.approver === proof.approver && p.groupId === proof.groupId)) return 'duplicate';
    let next = [...held, proof];
    // Over the cap: evict the oldest proof of the approver holding the MOST entries, so one key holder flooding
    // proofs cannot push another approver's proof out (ties: the approver whose oldest entry is oldest overall).
    while (next.length > MAX_ADMISSION_PROOFS_PER_REQUEST) {
      const counts = new Map<string, number>();
      for (const p of next) counts.set(p.approver, (counts.get(p.approver) ?? 0) + 1);
      const most = Math.max(...counts.values());
      const victim = next.findIndex((p) => counts.get(p.approver) === most);
      next = next.filter((_, i) => i !== victim);
    }
    store.put({ ...current, admissionProofs: next }, key);
    return 'stored';
  });
}

/** Backfill the group from an exact Welcome, including for expired sends. */
export async function associateOutboundJoinRequestGroup(
  accountPubkey: string,
  expected: Readonly<OutboundJoinRequestConsent>,
  invitationId: string,
  groupId: string,
): Promise<void> {
  const associated = await changeOutboundJoinRequest(accountPubkey, expected, false, (store, current, key) => {
    if (expected.claimedInvitationId !== undefined && expected.claimedInvitationId !== invitationId) return false;
    if (current.claimedInvitationId !== invitationId) return false;
    if (current.claimedGroupId !== undefined) return current.claimedGroupId === groupId;
    store.put({ ...current, claimedGroupId: groupId }, key);
    return true;
  }, { invitationId });
  await refreshSnapshotAfterMutation({ onReadFailure: associated ? () => associateSnapshot(expected, invitationId, groupId) : undefined });
}

/** Release the exact acquisition. An earlier or replacement claim is left intact. */
export async function releaseOutboundJoinRequestClaim(
  accountPubkey: string,
  expected: Readonly<OutboundJoinRequestConsent>,
  invitationId: string,
  token: string,
): Promise<boolean> {
  const released = await changeOutboundJoinRequest<boolean>(accountPubkey, expected, false, (store, current, key) => {
    if (!current.claimToken || current.claimToken !== token || current.claimedInvitationId !== invitationId) return false;
    const { claimedInvitationId: _invitationId, claimedGroupId: _groupId, claimedSponsor: _sponsor, claimToken: _token, ...unclaimed } = current;
    store.put(unclaimed, key);
    return true;
  });
  if (released) await refreshSnapshotAfterMutation();
  return released;
}

/** Remove only an unambiguous claimed send. A failed delete leaves the binding in place. */
export async function consumeOutboundJoinRequestClaim(
  accountPubkey: string,
  expected: Readonly<OutboundJoinRequestConsent>,
  invitationId: string,
): Promise<void> {
  const deleted = await changeOutboundJoinRequest<boolean>(accountPubkey, expected, false, (store, current, key) => {
    if (current.claimedInvitationId !== invitationId) return false;
    store.delete(key);
    // Same transaction: the joined group is remembered for the consumed request's own lifetime.
    if (typeof current.claimedGroupId === 'string' && current.claimedGroupId.length > 0) {
      const marker: JoinedGroupMarker = { joinedGroupMarker: true, accountPubkey, groupId: current.claimedGroupId, expiresAt: current.sentAt + OUTBOUND_JOIN_REQUEST_TTL_MS };
      store.put(marker, markerKey(accountPubkey, current.claimedGroupId));
    }
    return true;
  }, { invitationId });
  if (deleted) await refreshSnapshotAfterMutation({ onReadFailure: () => removeDeletedFromSnapshot(expected) });
}

/**
 * Removes a single outbound record by nonce on cancellation. Idempotent.
 */
export async function deleteOutboundJoinRequest(nonce: string, accountPubkey?: string, expected?: OutboundJoinRequestRecord): Promise<void> {
  let deleted: OutboundJoinRequestRecord | undefined;
  try {
    const key = accountPubkey === undefined ? nonce : ownedKey(accountPubkey, nonce);
    await withOutboundJoinRequestLock(accountPubkey, nonce, () => outboundJoinRequestStore('readwrite', (store) => {
      const read = store.get(key);
      read.onsuccess = () => {
        const current = read.result as OutboundJoinRequestRecord | undefined;
        if (!current || (expected && !sameSend(current, expected))) return;
        deleted = current;
        store.delete(key);
      };
      return promisifyRequest(store.transaction);
    }));
  } catch {
    // Never throw
    deleted = undefined;
  }

  const committed = deleted;
  await refreshSnapshotAfterMutation({ onReadFailure: committed && (() => removeDeletedFromSnapshot(committed)) });
}

/**
 * The ONLY sanctioned UI-facing delete entry point (AC-STORE-5). Delegates
 * entirely to `deleteOutboundJoinRequest` — no reimplementation — so the
 * reactive-store funnel point above stays the single source of truth for
 * this mutation's recompute+emit.
 */
export async function cancelOutboundJoinRequest(nonce: string, accountPubkey?: string, expected?: OutboundJoinRequestRecord): Promise<void> {
  return deleteOutboundJoinRequest(nonce, accountPubkey, expected);
}

/**
 * Clear one account's rows and optionally legacy rows. No argument clears the entire store.
 */
export async function clearAllOutboundJoinRequests(accountPubkey?: string, includeLegacy = false): Promise<void> {
  if (accountPubkey === undefined) {
    await clear(outboundJoinRequestStore);
  } else {
    await outboundJoinRequestStore('readwrite', (store) => {
      const read = store.openKeyCursor();
      read.onsuccess = () => {
        const cursor = read.result;
        if (!cursor) return;
        const key = cursor.primaryKey;
        if ((Array.isArray(key) && key[0] === accountPubkey) || (includeLegacy && typeof key === 'string')) {
          store.delete(key);
        }
        cursor.continue();
      };
      return promisifyRequest(store.transaction);
    });
  }
  await refreshSnapshotAfterMutation();
}
