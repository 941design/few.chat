/**
 * Stores pending direct invite markers keyed by group and invitee account.
 * The invite reference matches the library's decline event. Per-key
 * serialization protects updates and compare-and-clear writes.
 */

import { settleCleanup } from '@/src/lib/settleCleanup';
import { createStore, get, getMany, set, del, delMany, entries, clear, promisifyRequest } from 'idb-keyval';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { CurrentIssuanceReport, DeclineCandidate, IssuedDelivery, WelcomeOutcome } from '@941design/marmot';

// ---------------------------------------------------------------------------
// IDB store
// ---------------------------------------------------------------------------

const pendingInviteMarkerStore = createStore(
  'few-pending-invite-markers',
  'markers',
);

// Array keys keep owed notices separate from the roster's string-keyed markers
// while allowing an atomic handoff within the same IDB object store.
type InviteRefKey = [groupId: string, inviteeRef: string] | [groupId: string, inviteeRef: string, sponsorPubkey: string];
const announcementKey = (groupId: string, inviteeRef: string, sponsorPubkey?: string): InviteRefKey =>
  sponsorPubkey === undefined ? [groupId, inviteeRef] : [groupId, inviteeRef, sponsorPubkey];
// Preserve the group and sponsor positions used by the bulk-clear paths.
type DeclineReceiptKey = [groupId: string, candidateId: string, sponsorPubkey: string, 'decline-receipt'];
const declineReceiptKey = (groupId: string, candidateId: string, sponsor: string): DeclineReceiptKey =>
  [groupId, candidateId, sponsor, 'decline-receipt'];
type NoticePublicationKey = [string, string, string, 'notice-publication'];
const noticePublicationKey = (groupId: string, candidateId: string, sponsor: string): NoticePublicationKey =>
  [groupId, candidateId, sponsor, 'notice-publication'];
type CleanupRefusalKey = [string, string, string, 'cleanup-refusal'];
const cleanupRefusalKey = (groupId: string, candidateId: string, sponsor: string): CleanupRefusalKey =>
  [groupId, candidateId, sponsor, 'cleanup-refusal'];
type InviteOperationKey = [string, string, string, 'invite-operation', string];
const inviteOperationKey = (groupId: string, pubkey: string, sponsor: string, operationRef: string): InviteOperationKey =>
  [groupId, pubkey.toLowerCase(), sponsor, 'invite-operation', operationRef];
type InviteStoreKey = string | InviteRefKey | DeclineReceiptKey | NoticePublicationKey | CleanupRefusalKey | InviteOperationKey;

function inviteOperationRange(groupId: string, pubkey: string, sponsor: string): IDBKeyRange {
  const prefix = [groupId, pubkey.toLowerCase(), sponsor, 'invite-operation'];
  return IDBKeyRange.bound(prefix, [...prefix, []], false, true);
}

/** Read and change rows in one transaction, including across sessions with different account leases. */
function changeInviteRows(
  keys: [InviteStoreKey | IDBKeyRange, ...Array<InviteStoreKey | IDBKeyRange>],
  change: (store: IDBObjectStore, rows: unknown[]) => boolean,
): Promise<boolean> {
  return pendingInviteMarkerStore('readwrite', (store) => {
    const reads = keys.map((key) => key instanceof IDBKeyRange ? store.getAll(key) : store.get(key));
    let changed = false;
    // The requests complete in order, and the transaction is active in this callback.
    reads[reads.length - 1].onsuccess = () => { changed = change(store, reads.map((read) => read.result)); };
    return promisifyRequest(store.transaction).then(() => changed);
  });
}

/**
 * Key-formatting helper (${groupId}:${pubkey}), mirroring profileRequestStorage.ts's
 * memoKey. Exported only so the test file can assert on key shape directly —
 * every other module must call this store's exported clear/load/mark functions,
 * never reconstruct this format independently (VQ-S1-005).
 *
 * The pubkey is normalized to canonical lowercase here so the marker key is
 * casing-invariant at the STORE level, not by write-site convention: a marker
 * written by an invite site (S7/S8) always matches the clear keyed on the
 * invitee's own `signedEvent.pubkey` (canonical lowercase hex) at profile
 * arrival (S4) and the member-list Set membership check (S9/S10). Without this,
 * an un-lowercased write site would orphan the marker (order-sensitive
 * invariant #1). groupIds are already canonical (hex/uuid), so only the pubkey
 * needs normalizing.
 */
export function markerKey(groupId: string, pubkey: string): string {
  return `${groupId}:${pubkey.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Marker CRUD
// ---------------------------------------------------------------------------

/** Clears a marker following explicit removal or a reset. */
export async function clearPendingDirectInvite(groupId: string, pubkey: string): Promise<void> {
  const key = markerKey(groupId, pubkey);
  const recipient = pubkey.toLowerCase();
  const scope = IDBKeyRange.bound([groupId, recipient], [groupId, recipient, []], true, true);
  await serialisedOnKey(key, () => pendingInviteMarkerStore('readwrite', (store) => {
    const keys = store.getAllKeys(scope);
    store.delete(key);
    keys.onsuccess = () => {
      for (const key of keys.result) {
        if (Array.isArray(key) && key[3] === 'invite-operation') store.delete(key);
      }
    };
    return promisifyRequest(store.transaction).then(() => true);
  }));
}

/** A forwarded profile affects the roster display but does not prove the invitee joined. */
export async function noteForwardedInviteProfile(groupId: string, pubkey: string, sponsorPubkey?: string): Promise<void> {
  const key = markerKey(groupId, pubkey);
  await serialisedOnKey(key, () => changeInviteRows([key], (store, [value]) => {
    const marker = parseMarker(value);
    if (!matchesSponsor(marker, sponsorPubkey) || marker.profileForwarded) return false;
    store.put({ ...marker, profileForwarded: true }, key);
    return true;
  }));
}

/**
 * Load every pubkey currently marked pending for groupId as a Set<string> —
 * the exact shape the PendingDirectInviteMarkerSet seam contract requires
 * (VQ-S1-009). Performs a real entries() scan against the live store; no
 * in-memory cache shadows it, so a fresh call always reflects real IDB state
 * (AC-MARKER-10).
 */
export async function loadPendingDirectInviteMarkers(
  groupId: string,
): Promise<Set<string>> {
  const all = await entries<InviteStoreKey, unknown>(pendingInviteMarkerStore);
  const prefix = `${groupId}:`;
  const pubkeys = all
    .flatMap(([key]) => typeof key === 'string' && key.startsWith(prefix) ? [key.slice(prefix.length)] : []);
  return new Set(pubkeys);
}

// ---------------------------------------------------------------------------
// Atomic compare-and-clear (epic: group-invite-lifecycle S3 gate-remediation,
// severity-4 finding) — additive to the get/clear pair above, never a
// replacement for it. hasPendingDirectInvite()-then-clearPendingDirectInvite()
// is two independent async calls with an await gap between them: two
// interleaved own-join deliveries for the same (groupId, pubkey) can both
// observe the marker present before either clears it. This export collapses
// the check and the clear into one logical step per key.
// ---------------------------------------------------------------------------

/**
 * Per-key promise chains of `serialisedOnKey`: the tail of the in-flight serialised steps of each marker key.
 * A step awaits the previous one on the same key. This also orders work spanning multiple transactions,
 * such as recording a marker and consuming an orphan. IDB transactions protect the individual marker
 * changes across tabs. A rejected step leaves the next step free to run.
 *
 * SERIALISED on this chain: consumePendingDirectInviteMarker, clearPendingDirectInvite,
 * recordPendingDirectInvite, markPendingDirectInviteDeclined,
 * setPendingDirectInvitePhase, clearPendingDirectInviteIfRef, clearDeclineAnnouncement,
 * clearPendingDirectInvitesForGroup (per marker key).
 * NOT serialised (documented): the pure readers (get / load* / entries scans: a scan is a snapshot, each
 * decision based on it re-reads inside the chain) and clearAllPendingDirectInvites (the account wipe runs the
 * per-key deletes on the chain and then drops the whole store; a marker recorded in between is wiped too,
 * which is what a reset means).
 */
const keyChains = new Map<string, Promise<boolean>>();

/**
 * Runs `step` after every earlier serialised step on the SAME key settled (a prior rejection is swallowed so
 * one failed step never wedges the next). Shared by the consume and the mark-declined read-modify-write.
 */
async function serialisedOnKey(key: string, step: () => Promise<boolean>): Promise<boolean> {
  const prior = keyChains.get(key) ?? Promise.resolve(false);
  const run: Promise<boolean> = prior.catch(() => false).then(step);
  keyChains.set(key, run);
  try {
    return await run;
  } finally {
    // Only clear the chain slot if nothing newer has replaced it while we
    // were awaiting — otherwise we'd tear down a subsequent call's link.
    if (keyChains.get(key) === run) {
      keyChains.delete(key);
    }
  }
}

/** Clears a valid invite marker and reports whether a direct invite was accepted. */
export async function consumePendingDirectInviteMarker(
  groupId: string,
  pubkey: string,
  sponsorPubkey?: string,
): Promise<boolean> {
  const key = markerKey(groupId, pubkey);
  return serialisedOnKey(key, () => changeInviteRows([key], (store, [value]) => {
    const marker = parseMarker(value);
    if (!matchesSponsor(marker, sponsorPubkey) || marker.declined) return false;
    store.delete(key);
    if (marker.sponsorPubkey && marker.operationOrder !== undefined) {
      const sponsor = marker.sponsorPubkey;
      const order = marker.operationOrder;
      const pending = store.getAll(inviteOperationRange(groupId, pubkey, sponsor));
      pending.onsuccess = () => {
        for (const operation of scopeOperations(pending.result, sponsor)) {
          if (operation.order < order) store.delete(inviteOperationKey(groupId, pubkey, sponsor, operation.operationRef));
        }
      };
    }
    return !marker.viaJoinRequest && !marker.profileForwarded;
  }));
}

// ---------------------------------------------------------------------------
// Decline durability (S11, D7): the marker record
// ---------------------------------------------------------------------------

/** Seam `PendingDirectInviteMarker`: what is stored per (group, invitee) from invite time on. */
export interface PendingDirectInviteMarker {
  /** The library's invite reference (`WelcomeOutcome.inviteeRef`): what `welcomeDeclined` carries. */
  inviteeRef: string;
  /** The SDK's recorded identity for this issuance. */
  candidateId?: string;
  /** The identity predicted at invite time, pending a matching recorded delivery. */
  expectedCandidateId?: string;
  operationRef?: string;
  operationOrder?: number;
  operationId?: string;
  issuance?: IssuedDelivery['issuance'];
  issuedAt?: number;
  /** Selection currently provides no occupying proof for this issuance. Retain lineage for a later rewind. */
  issuanceUnavailable?: true;
  /** Prior Welcome candidates of this operation can become selected again after a rewind. */
  priorIssuances?: InviteCandidateState[];
  /** The invitee account, lowercase hex. */
  pubkey: string;
  /** The sponsor that owns the reference and any resulting decline notice. */
  sponsorPubkey?: string;
  /** True once the invitee's decline arrived: the sponsor still owes the Remove commit. */
  declined: boolean;
  /** Join approvals record declines without offering cancellation or posting a direct-invite acceptance. */
  viaJoinRequest?: true;
  profileForwarded?: true;
  /**
   * The signature key (hex) of the leaf the invite added, derived at invite time from the accepted KeyPackage. Replay requires a matching leaf before it can remove a member.
   */
  leafKey?: string;
  invitedAt?: number;
  /**
   * Progress of an owed removal (only meaningful when `declined`); absent = `'declined'`:
   * `'declined'` nothing done yet; `'removing'` the Remove commit was started (it may or may not have landed);
   * `'announce-pending'` records the legacy owed announcement after a Remove resolved.
   */
  phase?: DeclinePhase;
  /** Epoch ms the decline was recorded (the orphan's arrival time when the decline preceded the record). Bounds the owed removal's age (`DECLINED_MARKER_MAX_AGE_MS`). */
  declinedAt?: number;
}

interface InviteCandidateState {
  candidateId: string;
  declinedAt?: number;
  retired?: true;
}

type DeclinePhase = 'declined' | 'removing' | 'announce-pending';

export const PHASES: ReadonlySet<unknown> = new Set<DeclinePhase>(['declined', 'removing', 'announce-pending']);

/** A marker together with the group it belongs to (derived from the key, never stored twice). */
interface PendingDirectInviteMarkerEntry {
  groupId: string;
  marker: PendingDirectInviteMarker;
}

interface DeclineReplay {
  marker: PendingDirectInviteMarker;
  archived: boolean;
}

/**
 * The record, or `undefined` for anything else (a legacy bare `true`, a record without `inviteeRef`, junk, a `phase`
 * outside `PHASES`: an unknown phase is an invalid marker, never silently coerced to `'declined'`).
 */
function parseMarker(value: unknown): PendingDirectInviteMarker | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const {
    inviteeRef, pubkey, declined, leafKey, phase, declinedAt, viaJoinRequest, invitedAt, profileForwarded,
    candidateId, expectedCandidateId, operationRef, operationOrder, operationId, issuance, issuedAt, issuanceUnavailable, priorIssuances,
  } = value as Record<string, unknown>;
  if (typeof inviteeRef !== 'string' || inviteeRef === '') return undefined;
  if (typeof pubkey !== 'string' || pubkey === '') return undefined;
  if (typeof declined !== 'boolean') return undefined;
  const marker: PendingDirectInviteMarker = { inviteeRef, pubkey, declined };
  if (typeof candidateId === 'string' && candidateId !== '') marker.candidateId = candidateId;
  if (typeof expectedCandidateId === 'string' && expectedCandidateId !== '') marker.expectedCandidateId = expectedCandidateId;
  if (typeof operationRef === 'string' && operationRef !== '') marker.operationRef = operationRef;
  if (typeof operationOrder === 'number' && Number.isSafeInteger(operationOrder) && operationOrder > 0) marker.operationOrder = operationOrder;
  if (typeof operationId === 'string' && operationId !== '') marker.operationId = operationId;
  if (issuance === 'initial' || issuance === 'redrive') marker.issuance = issuance;
  if (typeof issuedAt === 'number' && Number.isFinite(issuedAt)) marker.issuedAt = issuedAt;
  if (issuanceUnavailable === true) marker.issuanceUnavailable = true;
  if (Array.isArray(priorIssuances)) {
    marker.priorIssuances = priorIssuances.flatMap((state) => {
      if (!state || typeof state.candidateId !== 'string' || !state.candidateId) return [];
      const parsed: InviteCandidateState = { candidateId: state.candidateId };
      if (typeof state.declinedAt === 'number' && Number.isFinite(state.declinedAt)) parsed.declinedAt = state.declinedAt;
      if (state.retired === true) parsed.retired = true;
      return [parsed];
    });
  }
  const sponsorPubkey = storedSponsor(value);
  if (sponsorPubkey !== undefined) marker.sponsorPubkey = sponsorPubkey;
  if (viaJoinRequest === true) marker.viaJoinRequest = true;
  if (profileForwarded === true) marker.profileForwarded = true;
  if (typeof invitedAt === 'number' && Number.isFinite(invitedAt)) marker.invitedAt = invitedAt;
  if (typeof leafKey === 'string' && leafKey !== '') marker.leafKey = leafKey;
  if (phase !== undefined) {
    if (!PHASES.has(phase)) return undefined;
    marker.phase = phase as DeclinePhase;
  }
  if (typeof declinedAt === 'number' && Number.isFinite(declinedAt)) marker.declinedAt = declinedAt;
  return marker;
}

function storedSponsor(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const sponsor = (value as Record<string, unknown>).sponsorPubkey;
  return typeof sponsor === 'string' && sponsor !== '' ? sponsor.toLowerCase() : undefined;
}

function parseAnnouncement(value: unknown, sponsorPubkey?: string): PendingDirectInviteMarker | undefined {
  const marker = parseMarker(value);
  return marker?.declined && marker.phase === 'announce-pending' && marker.sponsorPubkey === sponsorPubkey ? marker : undefined;
}

function matchesSponsor(marker: PendingDirectInviteMarker | undefined, sponsorPubkey?: string): marker is PendingDirectInviteMarker {
  return marker !== undefined && (sponsorPubkey === undefined || marker.sponsorPubkey === sponsorPubkey);
}

function sameInvite(current: PendingDirectInviteMarker, expected: PendingDirectInviteMarker): boolean {
  return current.pubkey === expected.pubkey && current.sponsorPubkey === expected.sponsorPubkey &&
    current.inviteeRef === expected.inviteeRef && current.invitedAt === expected.invitedAt &&
    current.operationRef === expected.operationRef &&
    current.candidateId === expected.candidateId && current.expectedCandidateId === expected.expectedCandidateId &&
    current.leafKey === expected.leafKey;
}

function sameDecline(current: PendingDirectInviteMarker, expected: PendingDirectInviteMarker, archived = false): boolean {
  return sameInvite(current, expected) &&
    (current.declinedAt === expected.declinedAt || (archived && expected.declinedAt === undefined));
}

/** The group part of a `${groupId}:${pubkey}` key (the pubkey is hex, so the LAST colon splits). */
function groupIdOfKey(key: string): string | undefined {
  const at = key.lastIndexOf(':');
  return at > 0 ? key.slice(0, at) : undefined;
}

/**
 * Records, at invite time, which `inviteeRef` the sponsor holds for (groupId, pubkey): marker
 * `{ inviteeRef, pubkey (lowercase), declined: false, leafKey? }`. Lets IDB errors propagate (the call site decides
 * best-effort). A re-invite replaces the current marker and atomically saves any owed announcement by reference.
 * `removingBeforeInvite` carries the earlier marker when a successful queued Add verified account leaf absence.
 *
 * Legacy records may adopt an unconsumed orphan decline of `(groupId, inviteeRef)` and start declined.
 * SDK outcomes carry exact identities or set `adoptLegacyOrphans: false` when the identity is uncertain.
 * Resolves with the marker written.
 *
 * `invitedAt` (epoch ms, taken by the caller BEFORE the invite ran): an orphan is adopted only when it arrived at or
 * after it (`orphan.receivedAt >= invitedAt`); an older orphan of the same ref is a stale decline of an earlier
 * invite and is deleted unadopted. Absent: any live orphan is adopted.
 */
export async function recordPendingDirectInvite(
  groupId: string,
  pubkey: string,
  inviteeRef: string,
  leafKey?: string,
  invitedAt?: number,
  viaJoinRequest = false,
  options: {
    sponsorPubkey?: string;
    removingBeforeInvite?: PendingDirectInviteMarker;
    candidateId?: string;
    expectedCandidateId?: string;
    adoptLegacyOrphans?: boolean;
  } = {},
): Promise<PendingDirectInviteMarker> {
  if (typeof groupId !== 'string' || groupId === '') throw new TypeError('recordPendingDirectInvite: groupId is required');
  if (typeof pubkey !== 'string' || pubkey === '') throw new TypeError('recordPendingDirectInvite: pubkey is required');
  if (typeof inviteeRef !== 'string' || inviteeRef === '') throw new TypeError('recordPendingDirectInvite: inviteeRef is required');
  const key = markerKey(groupId, pubkey);
  const sponsorPubkey = options.sponsorPubkey?.toLowerCase();
  const operations = sponsorPubkey === undefined ? undefined : inviteOperationRange(groupId, pubkey, sponsorPubkey);
  const marker: PendingDirectInviteMarker = { inviteeRef, pubkey: pubkey.toLowerCase(), declined: false };
  if (options.candidateId) marker.candidateId = options.candidateId;
  if (options.expectedCandidateId) marker.expectedCandidateId = options.expectedCandidateId;
  if (sponsorPubkey !== undefined) marker.sponsorPubkey = sponsorPubkey;
  if (viaJoinRequest) marker.viaJoinRequest = true;
  if (invitedAt !== undefined) marker.invitedAt = invitedAt;
  if (typeof leafKey === 'string' && leafKey !== '') marker.leafKey = leafKey;
  const adoptLegacyOrphans = options.adoptLegacyOrphans !== false && !marker.candidateId && !marker.expectedCandidateId;
  await serialisedOnKey(key, async () => {
    const orphanId = orphanKey(groupId, inviteeRef, sponsorPubkey);
    const orphan = adoptLegacyOrphans ? parseOrphan(await get(orphanId, orphanStore)) : undefined;
    const adopted =
      orphan !== undefined &&
      Date.now() - orphan.receivedAt <= ORPHAN_TTL_MS &&
      (invitedAt === undefined || orphan.receivedAt >= invitedAt);
    if (adopted && orphan) {
      marker.declined = true;
      marker.declinedAt = orphan.receivedAt;
    }
    await changeInviteRows([key], (store, [value]) => {
      const previous = parseMarker(value);
      replaceInviteMarker(store, key, groupId, marker, previous, options.removingBeforeInvite);
      if (operations) store.delete(operations);
      return true;
    });
    if (orphan !== undefined) await del(orphanId, orphanStore);
    return true;
  });
  return { ...marker };
}

function replaceInviteMarker(
  store: IDBObjectStore, key: string, groupId: string, marker: PendingDirectInviteMarker,
  previous: PendingDirectInviteMarker | undefined, before: PendingDirectInviteMarker | undefined,
): void {
  const recovered = previous?.phase === 'removing' && before?.phase === 'removing' &&
    previous.sponsorPubkey === marker.sponsorPubkey && sameDecline(previous, before);
  store.put(marker, key);
  if (previous?.declined && (previous.sponsorPubkey !== undefined || marker.sponsorPubkey === undefined) &&
      (previous.phase === 'announce-pending' || recovered)) {
    store.put({ ...previous, phase: 'announce-pending', declinedAt: previous.declinedAt ?? previous.invitedAt ?? Date.now() },
      announcementKey(groupId, previous.inviteeRef, previous.sponsorPubkey));
  }
}

// ---------------------------------------------------------------------------
// Orphan declines: a `welcomeDeclined` whose inviteeRef no marker carries (yet)
// ---------------------------------------------------------------------------

/** A decline that arrived before (or without) its invite-time record. */
interface DeclineOrphan {
  groupId: string;
  inviteeRef: string;
  /** Epoch ms. */
  receivedAt: number;
}

/** Orphans older than this are dropped. */
export const ORPHAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** At most this many orphans are kept per sponsor (oldest dropped first). */
export const ORPHAN_MAX = 50;

const orphanStore = createStore('few-pending-invite-orphans', 'orphans');

/** Scoped orphans use the sponsor and reference. Unscoped callers keep the original string key. */
const orphanKey = (groupId: string, inviteeRef: string, sponsorPubkey?: string): InviteStoreKey =>
  sponsorPubkey === undefined ? `${groupId}:${inviteeRef}` : announcementKey(groupId, inviteeRef, sponsorPubkey);

function parseOrphan(value: unknown): DeclineOrphan | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { groupId, inviteeRef, receivedAt } = value as Record<string, unknown>;
  if (typeof groupId !== 'string' || groupId === '' || typeof inviteeRef !== 'string' || inviteeRef === '') return undefined;
  if (typeof receivedAt !== 'number' || !Number.isFinite(receivedAt)) return undefined;
  return { groupId, inviteeRef, receivedAt };
}

/** Persists an orphan decline (bounded: expired ones dropped, then the oldest beyond `ORPHAN_MAX`). */
export async function recordOrphanDecline(groupId: string, inviteeRef: string, receivedAt = Date.now(), sponsorPubkey?: string): Promise<void> {
  const now = Date.now();
  await set(orphanKey(groupId, inviteeRef, sponsorPubkey), { groupId, inviteeRef, receivedAt } satisfies DeclineOrphan, orphanStore);
  const kept: Array<[InviteStoreKey, DeclineOrphan]> = [];
  for (const [key, value] of await entries<InviteStoreKey, unknown>(orphanStore)) {
    if ((Array.isArray(key) ? key[2] : undefined) !== sponsorPubkey) continue;
    const orphan = parseOrphan(value);
    if (!orphan || now - orphan.receivedAt > ORPHAN_TTL_MS) await del(key, orphanStore);
    else kept.push([key, orphan]);
  }
  kept.sort((a, b) => a[1].receivedAt - b[1].receivedAt);
  for (const [key] of kept.slice(0, Math.max(0, kept.length - ORPHAN_MAX))) await del(key, orphanStore);
}

/** The live (unexpired) orphan declines, oldest first. */
export async function loadOrphanDeclines(): Promise<DeclineOrphan[]> {
  const now = Date.now();
  const out: DeclineOrphan[] = [];
  for (const [, value] of await entries<string, unknown>(orphanStore)) {
    const orphan = parseOrphan(value);
    if (orphan && now - orphan.receivedAt <= ORPHAN_TTL_MS) out.push(orphan);
  }
  return out.sort((a, b) => a.receivedAt - b.receivedAt);
}

/** The marker record of (groupId, pubkey), or `undefined` when absent or legacy-shaped. */
export async function getPendingDirectInviteMarker(
  groupId: string,
  pubkey: string,
  sponsorPubkey?: string,
): Promise<PendingDirectInviteMarker | undefined> {
  const marker = parseMarker(await get(markerKey(groupId, pubkey), pendingInviteMarkerStore));
  return matchesSponsor(marker, sponsorPubkey) ? marker : undefined;
}

/**
 * Durably marks a ref-only invite as declined and returns its entry. When no eligible marker carries this ref,
 * the decline is persisted as an ORPHAN (`recordOrphanDecline`; a later legacy `recordPendingDirectInvite` consumes it
 * and starts declined) and `undefined` is returned. Idempotent: an already-declined marker is returned unchanged.
 * The read-modify-write runs serialised on the key (never idb-keyval `update()`), and re-reads the key right
 * before writing so a marker cleared meanwhile is never resurrected.
 */
export async function markPendingDirectInviteDeclined(
  groupId: string,
  inviteeRef: string,
  sponsorPubkey?: string,
): Promise<PendingDirectInviteMarkerEntry | undefined> {
  if (typeof inviteeRef !== 'string' || inviteeRef === '') return undefined;
  const receivedAt = Date.now();
  const hit = await markMatchingDeclined(groupId, inviteeRef, receivedAt, sponsorPubkey);
  if (hit) return hit;
  const owed = parseAnnouncement(await get(announcementKey(groupId, inviteeRef, sponsorPubkey), pendingInviteMarkerStore), sponsorPubkey);
  if (owed?.inviteeRef === inviteeRef) return { groupId, marker: owed };
  await recordOrphanDecline(groupId, inviteeRef, receivedAt, sponsorPubkey);
  // A record may have landed after the first scan and before the orphan write.
  const late = await markMatchingDeclined(groupId, inviteeRef, receivedAt, sponsorPubkey);
  if (late) await del(orphanKey(groupId, inviteeRef, sponsorPubkey), orphanStore);
  return late;
}

async function markMatchingDeclined(groupId: string, inviteeRef: string, receivedAt: number, sponsorPubkey?: string): Promise<PendingDirectInviteMarkerEntry | undefined> {
  const prefix = `${groupId}:`;
  const all = await entries<InviteStoreKey, unknown>(pendingInviteMarkerStore);
  for (const [key, value] of all) {
    if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
    const found = parseMarker(value);
    if (!matchesSponsor(found, sponsorPubkey) || found.inviteeRef !== inviteeRef ||
        found.candidateId || found.expectedCandidateId || found.operationRef) continue;
    let result: PendingDirectInviteMarkerEntry | undefined;
    await serialisedOnKey(key, () => changeInviteRows([key], (store, [value]) => {
      const current = parseMarker(value);
      if (!matchesSponsor(current, sponsorPubkey) || current.inviteeRef !== inviteeRef ||
          current.candidateId || current.expectedCandidateId || current.operationRef ||
          (current.invitedAt !== undefined && current.invitedAt > receivedAt)) return false;
      const next: PendingDirectInviteMarker = current.declined ? current : { ...current, declined: true, declinedAt: receivedAt };
      if (!current.declined) store.put(next, key);
      result = { groupId, marker: next };
      return true;
    }));
    return result;
  }
  return undefined;
}

/** Read both locations in one snapshot so a concurrent re-invite cannot hide the handoff. */
async function getDeclinedInvite(groupId: string, pubkey: string, inviteeRef: string, sponsorPubkey?: string): Promise<DeclineReplay | undefined> {
  const [owed, live] = await getMany<unknown>([announcementKey(groupId, inviteeRef, sponsorPubkey), markerKey(groupId, pubkey)], pendingInviteMarkerStore);
  const announcement = parseAnnouncement(owed, sponsorPubkey);
  if (announcement?.pubkey === pubkey && announcement.inviteeRef === inviteeRef) return { marker: announcement, archived: true };
  const marker = parseMarker(live);
  return matchesSponsor(marker, sponsorPubkey) && marker.declined && marker.inviteeRef === inviteeRef ? { marker, archived: false } : undefined;
}

/**
 * Compare-and-set of the removal phase: only while the marker of (groupId, pubkey) is still declined AND carries
 * `inviteeRef` (a re-invite replaced it, or it was cleared: nothing written). Serialised on the key.
 */
export async function setPendingDirectInvitePhase(
  groupId: string,
  pubkey: string,
  inviteeRef: string,
  phase: DeclinePhase,
  sponsorPubkey?: string,
): Promise<boolean> {
  const key = markerKey(groupId, pubkey);
  return serialisedOnKey(key, () => changeInviteRows([key], (store, [value]) => {
    const current = parseMarker(value);
    if (!matchesSponsor(current, sponsorPubkey) || !current.declined || current.inviteeRef !== inviteeRef) return false;
    store.put({ ...current, phase }, key);
    return true;
  }));
}

/**
 * Compare-and-clear: removes the marker of (groupId, pubkey) only while it is a record carrying `inviteeRef`
 * (a newer invite's marker, a legacy marker, or an absent one are left alone). Serialised on the key.
 * Resolves whether a marker was removed.
 */
export async function clearPendingDirectInviteIfRef(
  groupId: string,
  pubkey: string,
  inviteeRef: string,
  sponsorPubkey?: string,
): Promise<boolean> {
  const key = markerKey(groupId, pubkey);
  return serialisedOnKey(key, () => changeInviteRows([key], (store, [value]) => {
    const current = parseMarker(value);
    if (!matchesSponsor(current, sponsorPubkey) || current.inviteeRef !== inviteeRef) return false;
    store.delete(key);
    return true;
  }));
}

/** Acknowledge or expire the owed notice wherever it lives, serialised with re-invites of this account. */
async function clearDeclineAnnouncement(groupId: string, replay: DeclineReplay, sponsorPubkey?: string): Promise<boolean> {
  const { pubkey, inviteeRef } = replay.marker;
  if (!matchesSponsor(replay.marker, sponsorPubkey)) return false;
  const key = markerKey(groupId, pubkey);
  const owedKey = announcementKey(groupId, inviteeRef, replay.marker.sponsorPubkey);
  return serialisedOnKey(key, () => changeInviteRows([owedKey, key], (store, [owed, live]) => {
    const announcement = parseAnnouncement(owed, replay.marker.sponsorPubkey);
    if (announcement && sameDecline(announcement, replay.marker, true)) {
      store.delete(owedKey);
      return true;
    }
    if (replay.archived) return false;
    const marker = parseMarker(live);
    if (!marker?.declined || !sameDecline(marker, replay.marker)) return false;
    store.delete(key);
    return true;
  }));
}

/**
 * Every declined marker and owed notice, across groups (startup retry). Legacy-shaped values are skipped
 * silently; a record-shaped value whose `phase` is outside `PHASES` is invalid: skipped too, and handed to
 * `onInvalid` (key, phase) so the caller can report it.
 */
export async function loadDeclinedPendingDirectInvites(
  onInvalid?: (key: string, phase: unknown) => void,
  sponsorPubkey?: string,
): Promise<PendingDirectInviteMarkerEntry[]> {
  const all = await entries<InviteStoreKey, unknown>(pendingInviteMarkerStore);
  const out = new Map<string, PendingDirectInviteMarkerEntry>();
  for (const [key, value] of all) {
    const marker = typeof key === 'string' ? parseMarker(value) : parseAnnouncement(value, key[2]);
    if (!marker && typeof value === 'object' && value !== null) {
      const { phase } = value as Record<string, unknown>;
      if (phase !== undefined && !PHASES.has(phase)) onInvalid?.(String(key), phase);
    }
    const groupId = typeof key === 'string' ? groupIdOfKey(key) : key[0];
    if (matchesSponsor(marker, sponsorPubkey) && marker.declined && groupId) {
      out.set(JSON.stringify(announcementKey(groupId, marker.inviteeRef, marker.sponsorPubkey)), { groupId, marker });
    }
  }
  return [...out.values()];
}

/** The marker store as the decline-durability module consumes it (injected there, validated at construction). */
export interface DeclineMarkerStore {
  record: typeof recordPendingDirectInvite;
  get: typeof getPendingDirectInviteMarker;
  getDeclined: typeof getDeclinedInvite;
  markDeclined: typeof markPendingDirectInviteDeclined;
  listDeclined: typeof loadDeclinedPendingDirectInvites;
  setPhase: typeof setPendingDirectInvitePhase;
  clearIfRef: typeof clearPendingDirectInviteIfRef;
  clearAnnouncement: typeof clearDeclineAnnouncement;
}

/** The real, idb-backed `DeclineMarkerStore`. */
export const pendingDirectInviteMarkerStore: DeclineMarkerStore = {
  record: recordPendingDirectInvite,
  get: getPendingDirectInviteMarker,
  getDeclined: getDeclinedInvite,
  markDeclined: markPendingDirectInviteDeclined,
  listDeclined: loadDeclinedPendingDirectInvites,
  setPhase: setPendingDirectInvitePhase,
  clearIfRef: clearPendingDirectInviteIfRef,
  clearAnnouncement: clearDeclineAnnouncement,
};

export interface AdmissionDeclineReceiptStore {
  getAnnouncementDigest: (groupId: string, candidateId: string) => Promise<string | undefined>;
  recordAnnouncementDigest: (groupId: string, candidateId: string, digest: string) => Promise<void>;
  getNoticePublication(groupId: string, candidateId: string): Promise<NoticePublication | undefined>;
  recordNoticePublication(groupId: string, candidateId: string, value: NoticePublication): Promise<void>;
  hasCleanupRefusal(groupId: string, candidateId: string): Promise<boolean>;
  recordCleanupRefusal(groupId: string, candidateId: string): Promise<void>;
}

export interface NoticePublication {
  operationRef: string;
  eventId?: string;
  createdAt?: number;
}

interface InviteOperation {
  operationRef: string;
  invitedAt: number;
  viaJoinRequest?: boolean;
  leafKey?: string;
}

interface ReservedInviteOperation extends InviteOperation {
  sponsorPubkey: string;
  order: number;
  previousToken?: string;
  previousRemovalToken?: string;
  inviteeRef?: string;
  candidateId?: string;
  expectedCandidateId?: string;
  operationId?: string;
  issuance?: IssuedDelivery['issuance'];
  /** Retains verified candidate state for an operation that has no visible roster marker. */
  displacedMarker?: PendingDirectInviteMarker;
}

export interface InviteOperationStore {
  prepareInviteOperation(groupId: string, recipient: string, operation: InviteOperation): Promise<void>;
  recordInviteOperationOutcome(
    groupId: string, recipient: string, operationRef: string, outcome: WelcomeOutcome,
  ): Promise<void>;
  discardInviteOperation(groupId: string, recipient: string, operationRef: string): Promise<void>;
}

export type CandidateMarkerIdentity = Pick<DeclineCandidate, 'groupId' | 'candidateId' | 'recipient' | 'inviteeRef'>;
type DeclinedCandidateMarker = CandidateMarkerIdentity & { declinedAt: number };

export interface ExactDeclineMarkerStore {
  listExpectedCandidateIds(): Promise<Set<string>>;
  listInviteOperationRefs(): Promise<Set<string>>;
  listDeclinedCandidateMarkers(): Promise<DeclinedCandidateMarker[]>;
  /** True when this delivery newly binds or restores its marker. Visibility changes also notify observers. */
  bindRecordedDelivery(
    delivery: IssuedDelivery, selection?: CurrentIssuanceReport, previousSelection?: CurrentIssuanceReport,
  ): Promise<boolean>;
  markCandidateDeclined(candidate: CandidateMarkerIdentity): Promise<number | undefined>;
  /** Retains modern lineage for a possible rewind after revisable removal. */
  endCandidateOccupancy(candidate: CandidateMarkerIdentity): Promise<boolean>;
  retireCandidateMarker(candidate: CandidateMarkerIdentity): Promise<boolean>;
}

function readInviteOperation(value: unknown, sponsor: string, operationRef?: string): ReservedInviteOperation | undefined {
  const operation = value as ReservedInviteOperation | undefined;
  if (storedSponsor(value) !== sponsor || typeof operation?.operationRef !== 'string' || !operation.operationRef ||
      !Number.isFinite(operation.invitedAt) || !Number.isSafeInteger(operation.order) || operation.order <= 0 ||
      (operationRef !== undefined && operation.operationRef !== operationRef)) return undefined;
  return operation;
}

function markerToken(marker: PendingDirectInviteMarker, removal = false): string {
  const { sponsorPubkey, pubkey, operationRef, inviteeRef, invitedAt, candidateId, expectedCandidateId, leafKey, declinedAt } = marker;
  const identity = operationRef && !removal
    ? [sponsorPubkey, pubkey, operationRef]
    : [sponsorPubkey, pubkey, operationRef, inviteeRef, invitedAt, candidateId ?? expectedCandidateId, leafKey];
  if (removal) identity.push(declinedAt);
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(identity))));
}

function scopeOperations(rows: unknown, sponsor: string): ReservedInviteOperation[] {
  return (rows as unknown[]).flatMap((row) => {
    const operation = readInviteOperation(row, sponsor);
    return operation ? [operation] : [];
  });
}

function saveDisplacedOperation(store: IDBObjectStore, groupId: string, marker: PendingDirectInviteMarker): void {
  const { sponsorPubkey, operationRef, operationOrder, invitedAt, inviteeRef, operationId, viaJoinRequest, leafKey, pubkey } = marker;
  if (!sponsorPubkey || !operationRef || operationOrder === undefined || invitedAt === undefined || !operationId) return;
  store.put({
    sponsorPubkey, operationRef, order: operationOrder, invitedAt, inviteeRef, operationId,
    viaJoinRequest, leafKey, displacedMarker: marker,
  } satisfies ReservedInviteOperation, inviteOperationKey(groupId, pubkey, sponsorPubkey, operationRef));
}

function withPriorIssuance(marker: PendingDirectInviteMarker, state: InviteCandidateState): PendingDirectInviteMarker {
  const remaining = marker.priorIssuances?.filter((prior) => prior.candidateId !== state.candidateId) ?? [];
  return { ...marker, priorIssuances: [...remaining, state] };
}

function rememberIssuance(marker: PendingDirectInviteMarker, candidateId: string): PendingDirectInviteMarker {
  if (marker.candidateId === candidateId || marker.priorIssuances?.some((state) => state.candidateId === candidateId)) return marker;
  return withPriorIssuance(marker, { candidateId });
}

function markerForOperation(operation: ReservedInviteOperation, pubkey: string, inviteeRef: string): PendingDirectInviteMarker {
  const { operationRef, sponsorPubkey, invitedAt, viaJoinRequest, leafKey, order } = operation;
  return parseMarker(operation.displacedMarker) ?? {
    pubkey, inviteeRef, sponsorPubkey, operationRef, operationOrder: order, invitedAt, declined: false,
    ...(viaJoinRequest && { viaJoinRequest: true }),
    ...(leafKey && { leafKey }),
  };
}

function selectMarkerIssuance(marker: PendingDirectInviteMarker, delivery: IssuedDelivery): PendingDirectInviteMarker | undefined {
  const { candidateId, operationId, issuance, issuedAt } = delivery;
  const previous = marker.candidateId === candidateId ? undefined
    : marker.priorIssuances?.find((state) => state.candidateId === candidateId);
  if (previous?.retired) return undefined;
  const next = marker.candidateId && marker.candidateId !== candidateId
    ? withPriorIssuance(marker, { candidateId: marker.candidateId, declinedAt: marker.declinedAt })
    : { ...marker };
  if (marker.candidateId !== candidateId) {
    next.declined = previous?.declinedAt !== undefined;
    if (previous?.declinedAt !== undefined) next.declinedAt = previous.declinedAt;
    else delete next.declinedAt;
    delete next.phase;
    if (previous) next.priorIssuances = next.priorIssuances?.filter((state) => state.candidateId !== candidateId);
  }
  Object.assign(next, { candidateId, operationId, issuance, issuedAt });
  delete next.expectedCandidateId;
  delete next.issuanceUnavailable;
  return next;
}

function promoteInviteOperation(
  store: IDBObjectStore, key: string, operationKey: InviteOperationKey, previous: PendingDirectInviteMarker | undefined,
  operation: ReservedInviteOperation, delivery: IssuedDelivery, previousSelection?: CurrentIssuanceReport,
): boolean {
  const { inviteeRef } = delivery;
  const [groupId, pubkey] = operationKey;
  const { sponsorPubkey, order } = operation;
  const previousOrder = previous?.sponsorPubkey === sponsorPubkey ? previous.operationOrder : undefined;
  if (previous && previousOrder !== undefined && order <= previousOrder &&
      !issuanceDoesNotOccupy(previousSelection, groupId, previous)) return false;
  if (previous && previousOrder === undefined && markerToken(previous) !== operation.previousToken) return false;
  const recoveredRemoval = previous?.sponsorPubkey === sponsorPubkey && previous.phase === 'removing' &&
    operation.previousRemovalToken === markerToken(previous, true);
  const marker = selectMarkerIssuance(markerForOperation(operation, pubkey, inviteeRef), delivery);
  if (!marker) return false;
  replaceInviteMarker(store, key, groupId, marker, previous, recoveredRemoval ? previous : undefined);
  // Both operations can be selected again after a branch rewind.
  if (previousOrder !== undefined && previous) saveDisplacedOperation(store, groupId, previous);
  store.delete(operationKey);
  return true;
}

function issuanceDoesNotOccupy(
  selection: CurrentIssuanceReport | undefined, groupId: string, marker: PendingDirectInviteMarker,
): boolean {
  return selection?.lastKnown === false && selection.groupId === groupId &&
    selection.operationId === marker.operationId && selection.inviteeRef === marker.inviteeRef &&
    ((selection.status === 'none' && selection.cause === 'add-off-path') ||
     (selection.status === 'current' && selection.occupancy === 'ended'));
}

function hasLineage(delivery: Pick<IssuedDelivery, 'operationRef' | 'operationId' | 'issuance'>): boolean {
  return delivery.operationRef !== undefined || delivery.operationId !== undefined || delivery.issuance !== undefined;
}

function matchesLineage(
  delivery: Pick<IssuedDelivery, 'operationRef' | 'operationId' | 'issuance'>, operationRef?: string, operationId?: string,
): boolean {
  return Boolean(operationRef && delivery.operationRef === operationRef && delivery.operationId &&
    (operationId === undefined || delivery.operationId === operationId) &&
    (delivery.issuance === 'initial' || delivery.issuance === 'redrive'));
}

function hideMarkerIssuance(store: IDBObjectStore, key: string, marker: PendingDirectInviteMarker): boolean {
  if (marker.issuanceUnavailable) return false;
  store.put({ ...marker, issuanceUnavailable: true }, key);
  return true;
}

async function bindRecordedDelivery(
  sponsor: string, delivery: IssuedDelivery, selection?: CurrentIssuanceReport,
  previousSelection?: CurrentIssuanceReport, onMarkerChanged?: () => void,
): Promise<boolean> {
  const { groupId, recipient, inviteeRef, candidateId, operationId, issuance, issuedAt } = delivery;
  if (!groupId || !recipient || !inviteeRef || !candidateId) return false;
  const modern = hasLineage(delivery);
  if (modern && (!matchesLineage(delivery, delivery.operationRef) || !Number.isFinite(issuedAt) ||
      selection?.groupId !== groupId ||
      selection.operationId !== operationId || selection.inviteeRef !== inviteeRef)) return false;
  const canBind = !modern || (selection?.lastKnown === false && selection.status === 'current' &&
    selection.occupancy === 'occupying' && selection.candidateId === candidateId);
  const pubkey = recipient.toLowerCase();
  const key = markerKey(groupId, pubkey);
  const operationKey = delivery.operationRef
    ? inviteOperationKey(groupId, pubkey, sponsor, delivery.operationRef) : undefined;
  const keys: [InviteStoreKey, ...InviteStoreKey[]] = operationKey ? [key, operationKey] : [key];
  let bound = false;
  let rosterChanged = false;
  await serialisedOnKey(key, () => changeInviteRows(keys, (store, [value, reserved]) => {
    const marker = parseMarker(value);
    const operation = readInviteOperation(reserved, sponsor, delivery.operationRef);
    if (operationKey && operation) {
      if ((operation.inviteeRef && operation.inviteeRef !== inviteeRef) ||
          !matchesLineage(delivery, operation.operationRef, operation.operationId)) return false;
      if (canBind && promoteInviteOperation(store, key, operationKey, marker, operation, delivery, previousSelection)) {
        bound = rosterChanged = true;
        return true;
      }
      // A recorded delivery can establish historical identity while the selector still withholds occupancy.
      const dormant = markerForOperation(operation, pubkey, inviteeRef);
      const remembered = rememberIssuance(dormant, candidateId);
      if (remembered === dormant) return false;
      store.put({ ...operation, inviteeRef, operationId, displacedMarker: { ...remembered, operationId } }, operationKey);
      return true;
    }
    if (marker?.sponsorPubkey !== sponsor || marker.pubkey !== pubkey || marker.inviteeRef !== inviteeRef) return false;

    if (!modern) {
      if (marker.operationId || marker.issuance || marker.candidateId || marker.expectedCandidateId !== candidateId) return false;
      delete marker.expectedCandidateId;
      delete marker.issuanceUnavailable;
      store.put({ ...marker, candidateId }, key);
      bound = rosterChanged = true;
      return true;
    }
    if (!matchesLineage(delivery, marker.operationRef, marker.operationId)) return false;

    if (!canBind) {
      // Another row of this operation can arrive before or after the selected row.
      const alreadySelected = selection?.status === 'current' &&
        selection.occupancy === 'occupying' &&
        selection.candidateId !== candidateId && selection.candidateId === marker.candidateId;
      const remembered = rememberIssuance(marker, candidateId);
      if (selection?.lastKnown === false && !alreadySelected) {
        rosterChanged = hideMarkerIssuance(store, key, remembered);
        if (rosterChanged) return true;
      }
      if (remembered === marker) return false;
      store.put(remembered, key);
      return true;
    }

    const sameCandidate = marker.candidateId === candidateId;
    if (sameCandidate && marker.operationId === operationId && marker.issuance === issuance &&
        marker.issuedAt !== undefined && !marker.issuanceUnavailable) return false;
    const next = selectMarkerIssuance(marker, delivery);
    if (!next) {
      rosterChanged = hideMarkerIssuance(store, key, marker);
      return rosterChanged;
    }
    store.put(next, key);
    bound = rosterChanged = true;
    return true;
  }));
  if (rosterChanged) onMarkerChanged?.();
  return bound;
}

function liveMarkerKeyRange(): IDBKeyRange {
  // Live marker keys are strings. The array keys for notices and receipts sort after them.
  return IDBKeyRange.bound('', [], false, true);
}

async function changeCandidateMarker(
  sponsor: string,
  candidate: CandidateMarkerIdentity,
  includeDisplaced: boolean,
  change: (
    marker: PendingDirectInviteMarker, state: InviteCandidateState,
    write: (next?: PendingDirectInviteMarker, retainOperation?: boolean) => void,
  ) => boolean,
  onMarkerChanged?: () => void,
): Promise<boolean> {
  const { groupId, recipient, inviteeRef, candidateId } = candidate;
  if (!candidateId) return false;
  const pubkey = recipient.toLowerCase();
  const key = markerKey(groupId, pubkey);
  const keys: [InviteStoreKey, ...IDBKeyRange[]] = includeDisplaced
    ? [key, inviteOperationRange(groupId, pubkey, sponsor)] : [key];
  const find = (marker: PendingDirectInviteMarker): InviteCandidateState | undefined => {
    if (marker.sponsorPubkey !== sponsor || marker.pubkey !== pubkey || marker.inviteeRef !== inviteeRef) return undefined;
    if (marker.candidateId === candidateId) return { candidateId, declinedAt: marker.declinedAt };
    if (includeDisplaced) return marker.priorIssuances?.find((state) => state.candidateId === candidateId && !state.retired);
    return undefined;
  };
  let changedRoster = false;
  const changed = await serialisedOnKey(key, () => changeInviteRows(keys, (store, [value, pending]) => {
    const live = parseMarker(value);
    const liveState = live && find(live);
    if (live && liveState) {
      const changed = change(live, liveState, (next, retainOperation) => {
        if (retainOperation && next) saveDisplacedOperation(store, groupId, next);
        if (next && !retainOperation) store.put(next, key);
        else store.delete(key);
      });
      changedRoster = changed && live.candidateId === candidateId;
      return changed;
    }
    if (!includeDisplaced) return false;
    for (const operation of scopeOperations(pending, sponsor)) {
      const displaced = parseMarker(operation.displacedMarker);
      const state = displaced && find(displaced);
      if (!displaced || !state) continue;
      const operationKey = inviteOperationKey(groupId, pubkey, sponsor, operation.operationRef);
      return change(displaced, state, (next) => {
        if (next) store.put({ ...operation, displacedMarker: next }, operationKey);
        else store.delete(operationKey);
      });
    }
    return false;
  }));
  if (changedRoster) onMarkerChanged?.();
  return changed;
}

/** Production sessions handle only their own references. Origin-less rows are never adopted. */
export function createSponsorDeclineMarkerStore(pubkey: string, onMarkerChanged?: () => void): DeclineMarkerStore & AdmissionDeclineReceiptStore & ExactDeclineMarkerStore & InviteOperationStore {
  const sponsor = pubkey.toLowerCase();
  return {
    record: (groupId, invitee, ref, leaf, at, via, options) =>
      recordPendingDirectInvite(groupId, invitee, ref, leaf, at, via, { ...options, sponsorPubkey: sponsor }),
    prepareInviteOperation: async (groupId, recipient, operation) => {
      const key = markerKey(groupId, recipient);
      const operationKey = inviteOperationKey(groupId, recipient, sponsor, operation.operationRef);
      const scope = inviteOperationRange(groupId, recipient, sponsor);
      await serialisedOnKey(key, () => changeInviteRows([key, operationKey, scope], (store, [value, existing, pending]) => {
        if (readInviteOperation(existing, sponsor, operation.operationRef)) return false;
        const previous = parseMarker(value);
        const ownPrevious = previous?.sponsorPubkey === sponsor ? previous : undefined;
        const highestOrder = scopeOperations(pending, sponsor).reduce(
          (highest, entry) => Math.max(highest, entry.order), ownPrevious?.operationOrder ?? 0,
        );
        const reservation: ReservedInviteOperation = {
          ...operation, sponsorPubkey: sponsor, order: highestOrder + 1,
          ...(previous && { previousToken: markerToken(previous) }),
          ...(ownPrevious?.phase === 'removing' && { previousRemovalToken: markerToken(ownPrevious, true) }),
        };
        store.put(reservation, operationKey);
        return true;
      }));
    },
    recordInviteOperationOutcome: async (groupId, recipient, operationRef, outcome) => {
      const { inviteeRef, candidateId, expectedCandidateId, operationId, issuance } = outcome;
      if (!inviteeRef || outcome.pubkey.toLowerCase() !== recipient.toLowerCase() ||
          (hasLineage(outcome) && (!candidateId || !matchesLineage(outcome, operationRef)))) return;
      const key = markerKey(groupId, recipient);
      const operationKey = inviteOperationKey(groupId, recipient, sponsor, operationRef);
      // An invite reply can arrive before the Add is proven on the selected history.
      await serialisedOnKey(key, () => changeInviteRows([operationKey], (store, [reserved]) => {
        const operation = readInviteOperation(reserved, sponsor, operationRef);
        if (!operation || operation.displacedMarker || (operation.inviteeRef && operation.inviteeRef !== inviteeRef) ||
            (operation.operationId && operation.operationId !== operationId) ||
            (operation.candidateId && !candidateId)) return false;
        if (operation.inviteeRef === inviteeRef && operation.candidateId === candidateId &&
            operation.expectedCandidateId === expectedCandidateId && operation.operationId === operationId &&
            operation.issuance === issuance) return false;
        store.put({ ...operation, inviteeRef, candidateId, expectedCandidateId, operationId, issuance }, operationKey);
        return true;
      }));
    },
    discardInviteOperation: async (groupId, recipient, operationRef) => {
      const key = markerKey(groupId, recipient);
      const operationKey = inviteOperationKey(groupId, recipient, sponsor, operationRef);
      await serialisedOnKey(key, () => changeInviteRows([operationKey], (store, [value]) => {
        const operation = readInviteOperation(value, sponsor, operationRef);
        if (!operation || operation.displacedMarker) return false;
        store.delete(operationKey);
        return true;
      }));
    },
    get: (groupId, invitee) => getPendingDirectInviteMarker(groupId, invitee, sponsor),
    getDeclined: (groupId, invitee, ref) => getDeclinedInvite(groupId, invitee, ref, sponsor),
    markDeclined: (groupId, ref) => markPendingDirectInviteDeclined(groupId, ref, sponsor),
    listExpectedCandidateIds: async () => {
      const rows = await pendingInviteMarkerStore('readonly', (store) => promisifyRequest(store.getAll(liveMarkerKeyRange())));
      const ids = new Set<string>();
      for (const row of rows) {
        const marker = parseMarker(row);
        if (marker?.sponsorPubkey === sponsor && !marker.candidateId && marker.expectedCandidateId) {
          ids.add(marker.expectedCandidateId);
        }
      }
      return ids;
    },
    listInviteOperationRefs: async () => {
      const rows = await entries<InviteStoreKey, unknown>(pendingInviteMarkerStore);
      const refs = new Set<string>();
      for (const [key, row] of rows) {
        if (storedSponsor(row) !== sponsor) continue;
        const operationRef = typeof key === 'string' ? parseMarker(row)?.operationRef
          : key[2] === sponsor && key[3] === 'invite-operation' ? readInviteOperation(row, sponsor, key[4])?.operationRef : undefined;
        if (operationRef) refs.add(operationRef);
      }
      return refs;
    },
    listDeclinedCandidateMarkers: async () => {
      const rows = await entries<InviteStoreKey, unknown>(pendingInviteMarkerStore);
      const declined: DeclinedCandidateMarker[] = [];
      for (const [key, value] of rows) {
        const groupId = typeof key === 'string' ? groupIdOfKey(key) : key[0];
        const marker = typeof key === 'string' ? parseMarker(value)
          : key[2] === sponsor && key[3] === 'invite-operation'
            ? parseMarker(readInviteOperation(value, sponsor, key[4])?.displacedMarker) : undefined;
        if (!groupId || marker?.sponsorPubkey !== sponsor) continue;
        const { candidateId, pubkey: recipient, inviteeRef, declinedAt } = marker;
        if (marker.declined && candidateId && declinedAt !== undefined) {
          declined.push({ groupId, candidateId, recipient, inviteeRef, declinedAt });
        }
        for (const state of marker.priorIssuances ?? []) {
          if (!state.retired && state.declinedAt !== undefined) {
            declined.push({ groupId, recipient, inviteeRef, candidateId: state.candidateId, declinedAt: state.declinedAt });
          }
        }
      }
      return declined;
    },
    bindRecordedDelivery: (delivery, selection, previousSelection) =>
      bindRecordedDelivery(sponsor, delivery, selection, previousSelection, onMarkerChanged),
    markCandidateDeclined: async (candidate) => {
      let declinedAt: number | undefined;
      await changeCandidateMarker(sponsor, candidate, true, (marker, state, write) => {
        declinedAt = state.declinedAt ?? Date.now();
        if (state.declinedAt !== undefined) return false;
        write(marker.candidateId === state.candidateId
          ? { ...marker, declined: true, declinedAt }
          : withPriorIssuance(marker, { ...state, declinedAt }));
        return true;
      }, onMarkerChanged);
      return declinedAt;
    },
    endCandidateOccupancy: (candidate) => changeCandidateMarker(sponsor, candidate, false, (marker, _state, write) => {
      if (marker.operationRef && marker.operationId && marker.issuance) {
        if (marker.issuanceUnavailable) return false;
        write({ ...marker, issuanceUnavailable: true });
      } else {
        write();
      }
      return true;
    }, onMarkerChanged),
    retireCandidateMarker: (candidate) => changeCandidateMarker(sponsor, candidate, true, (marker, state, write) => {
      if (!marker.operationRef || !marker.operationId || marker.operationOrder === undefined || marker.invitedAt === undefined) {
        write();
        return true;
      }
      const next = withPriorIssuance(marker, { candidateId: state.candidateId, retired: true });
      if (marker.candidateId === state.candidateId) {
        delete next.candidateId;
        delete next.declinedAt;
        delete next.phase;
        next.declined = false;
        write(next, true);
      } else {
        write(next);
      }
      return true;
    }, onMarkerChanged),
    getAnnouncementDigest: async (groupId, candidateId) => {
      const digest = await get<unknown>(declineReceiptKey(groupId, candidateId, sponsor), pendingInviteMarkerStore);
      return typeof digest === 'string' && digest !== '' ? digest : undefined;
    },
    recordAnnouncementDigest: (groupId, candidateId, digest) =>
      set(declineReceiptKey(groupId, candidateId, sponsor), digest, pendingInviteMarkerStore),
    getNoticePublication: async (groupId, candidateId) => {
      const value = await get<Partial<NoticePublication>>(noticePublicationKey(groupId, candidateId, sponsor), pendingInviteMarkerStore);
      if (typeof value?.operationRef !== 'string' || !value.operationRef) return undefined;
      const { operationRef, eventId, createdAt } = value;
      return {
        operationRef,
        ...(typeof eventId === 'string' && eventId ? { eventId } : {}),
        ...(typeof createdAt === 'number' && Number.isFinite(createdAt) ? { createdAt } : {}),
      };
    },
    recordNoticePublication: (groupId, candidateId, value) =>
      set(noticePublicationKey(groupId, candidateId, sponsor), value, pendingInviteMarkerStore),
    hasCleanupRefusal: async (groupId, candidateId) =>
      await get(cleanupRefusalKey(groupId, candidateId, sponsor), pendingInviteMarkerStore) === true,
    recordCleanupRefusal: (groupId, candidateId) =>
      set(cleanupRefusalKey(groupId, candidateId, sponsor), true, pendingInviteMarkerStore),
    listDeclined: (onInvalid) => loadDeclinedPendingDirectInvites(onInvalid, sponsor),
    setPhase: (groupId, invitee, ref, phase) => setPendingDirectInvitePhase(groupId, invitee, ref, phase, sponsor),
    clearIfRef: (groupId, invitee, ref) => clearPendingDirectInviteIfRef(groupId, invitee, ref, sponsor),
    clearAnnouncement: (groupId, replay) => clearDeclineAnnouncement(groupId, replay, sponsor),
  };
}

// ---------------------------------------------------------------------------
// Bulk clear entrypoints (AC-MARKER-9) — two distinct exports, not one
// function overloaded on an optional/sentinel groupId argument.
// ---------------------------------------------------------------------------

/**
 * Clear every pending direct invite marker and owed notice for the specified group.
 */
export async function clearPendingDirectInvitesForGroup(
  groupId: string,
  sponsorPubkey?: string,
): Promise<void> {
  const sponsor = sponsorPubkey?.toLowerCase();
  await clearInviteData(groupId, (owner) => sponsor === undefined || owner === undefined || owner === sponsor);
}

/** Clear owned state even for a shared group or a group with no remaining overlay. */
export async function clearSponsorPendingDirectInvites(pubkey: string, groupId?: string): Promise<void> {
  const sponsor = pubkey.toLowerCase();
  await clearInviteData(groupId, (owner) => owner === sponsor);
}

async function clearInviteData(groupId: string | undefined, includesOwner: (owner?: string) => boolean): Promise<void> {
  const includesGroup = (id?: string) => groupId === undefined || id === groupId;
  const all = await entries<InviteStoreKey, unknown>(pendingInviteMarkerStore);
  await settleCleanup(all.flatMap(([key, value]) => typeof key === 'string' && includesGroup(groupIdOfKey(key)) && includesOwner(storedSponsor(value))
    ? [serialisedOnKey(key, () => changeInviteRows([key], (store, [value]) => {
      if (!includesOwner(storedSponsor(value))) return false;
      store.delete(key);
      return true;
    }))] : []));
  // A re-invite can move a notice or promote a reservation while the first scan
  // runs. Clear both locations together with the receipts.
  await pendingInviteMarkerStore('readwrite', (store) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const key = cursor.key as InviteStoreKey;
      const id = typeof key === 'string' ? groupIdOfKey(key) : key[0];
      const owner = typeof key === 'string' ? storedSponsor(cursor.value) : key[2];
      if (includesGroup(id) && includesOwner(owner)) cursor.delete();
      cursor.continue();
    };
    return promisifyRequest(store.transaction);
  });
  const orphans = await entries<InviteStoreKey, unknown>(orphanStore);
  const stale = orphans.flatMap<InviteStoreKey>(([key]) => {
    if (typeof key === 'string') return includesOwner(undefined) && (groupId === undefined || key.startsWith(`${groupId}:`)) ? [key] : [];
    return includesGroup(key[0]) && includesOwner(key[2]) ? [key] : [];
  });
  if (stale.length > 0) await delMany(stale, orphanStore);
}

/** A device reset clears both stores. An account reset clears that sponsor's records and legacy rows. */
export async function clearAllPendingDirectInvites(sponsorPubkey?: string): Promise<void> {
  if (sponsorPubkey !== undefined) {
    const sponsor = sponsorPubkey.toLowerCase();
    await clearInviteData(undefined, (owner) => owner === undefined || owner === sponsor);
    return;
  }
  const all = await entries<InviteStoreKey, unknown>(pendingInviteMarkerStore);
  await settleCleanup(
    all.flatMap(([key]) => typeof key === 'string' ? [serialisedOnKey(key, async () => {
      await del(key, pendingInviteMarkerStore);
      return true;
    })] : []),
  );
  await clear(pendingInviteMarkerStore);
  await clear(orphanStore);
}
