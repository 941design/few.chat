/**
 * Unread message count store — lightweight module-level store.
 *
 * Uses useSyncExternalStore for React integration without needing a Context.
 * Persists lastReadTimestamp per group in localStorage; tracks unread counts
 * in memory and syncs them on mount from IndexedDB.
 */

import { isHiddenPollMessage } from '@/src/lib/marmot/pollVisibility';
import { MANAGE_LINKS_ENABLED } from '@/src/config/features';
import { useSyncExternalStore } from 'react';
import { isPendingConfirmation, readStoredContacts } from '@/src/lib/contacts';
import { isAllowedDmSender } from '@/src/lib/walledGarden';
import type { WhitelistArgs } from '@/src/lib/walledGarden';
import { UNREAD_LAST_READ_KEY, UNREAD_LAST_READ_DM_KEY } from '@/src/lib/deviceLocalKeys';
import { fencedSetItem } from '@/src/lib/deviceWipeLock';


type UnreadState = {
  /** Unread message count per groupId */
  counts: Record<string, number>;
  /** Pending join request count per groupId */
  joinRequests: Record<string, number>;
  /** Unread direct-message count per peer pubkey (lowercase hex) */
  directMessages: Record<string, number>;
  /**
   * Unread invite-link expiry-notification count per groupId (epic:
   * invite-link-lifecycle, story S4). Unlike the other three slices, this
   * one is never mutated directly by a live "increment" caller reacting to
   * a real-time event alone — it is always re-derivable from persisted
   * `InviteLink.expiryNotified`/`expiryAcknowledged` flags via
   * `initInviteExpiries` (Design Decision 8, AC-NOTIFY-1/AC-INV-2). The
   * sweep's `incrementInviteExpiry` bump is a live-count optimisation on
   * top of that derivation, not a replacement for it — see
   * `inviteExpirySweep.ts`.
   */
  inviteExpiries: Record<string, number>;
  /**
   * Pending-contact bell count per peer pubkey (lowercase hex), value 1 per
   * pending contact (epic: pending-contact-notification, S1). Re-derivable
   * from persisted contact state (`pendingConfirmationSince` set AND not
   * archived) via `initPendingContactCounts`, mirroring the `inviteExpiries`
   * "derive from persisted flags, live-increment on top" pattern (DD-2). A
   * fresh pairing-ack admission live-increments it (AC-LIFE-1); Confirm and
   * Reject/block clear it (AC-LIFE-3/4).
   */
  pendingContacts: Record<string, number>;
};

let state: UnreadState = { counts: {}, joinRequests: {}, directMessages: {}, inviteExpiries: {}, pendingContacts: {} };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): UnreadState {
  return state;
}

function getServerSnapshot(): UnreadState {
  return { counts: {}, joinRequests: {}, directMessages: {}, inviteExpiries: {}, pendingContacts: {} };
}

// --- Init / live-increment reconciliation ---
// Each init*Counts reads IDB asynchronously, then replaces a state slice. A live
// increment (incrementUnread / incrementJoinRequest / incrementDirectMessage)
// arriving DURING that async scan must not be clobbered by the stale computed
// snapshot — the bug where a freshly-arrived message lowered the badge right
// after startup. The group-message and join-request sources persist to IDB
// *before* calling their increment (chatHandler awaits appendMessage first), so
// a key "touched" by a live increment during init can be authoritatively RE-READ
// from IDB — capturing the new message without double-counting the live bump.
// DM scans merge live bumps with stored rows by stable message ID. A write
// may land before or after its peer's scan, and storage can fail independently.
type CountSlice = 'counts' | 'joinRequests' | 'directMessages' | 'pendingContacts';
const initInProgress: Record<CountSlice, boolean> = {
  counts: false,
  joinRequests: false,
  directMessages: false,
  pendingContacts: false,
};
const initTouched: Record<CountSlice, Set<string>> = {
  counts: new Set(),
  joinRequests: new Set(),
  directMessages: new Set(),
  pendingContacts: new Set(),
};

// Per-key live increments during an additive scan (the DM slice).
const initLive: Record<CountSlice, Map<string, number>> = {
  counts: new Map(),
  joinRequests: new Map(),
  directMessages: new Map(),
  pendingContacts: new Map(),
};

// DM keys read or cleared during an additive scan: their pre-scan and stored
// counts are dropped, only later live bumps count.
const initReadDuring: Record<CountSlice, Set<string>> = {
  counts: new Set(),
  joinRequests: new Set(),
  directMessages: new Set(),
  pendingContacts: new Set(),
};

function noteLiveIncrement(slice: CountSlice, key: string) {
  if (!initInProgress[slice]) return;
  initTouched[slice].add(key);
  initLive[slice].set(key, (initLive[slice].get(key) ?? 0) + 1);
}

// --- Confirm-time single-peer recount ---
// `reconcileInit`'s re-read (above) suits the group-message and join-request
// slices, which persist BEFORE incrementing; the DM slice merges additively
// instead. The confirm-time recount
// (`reconcileConfirmedContactDirectMessageCount`) merges stored IDs with live bumps.
// The watcher records each counted ID synchronously, before starting its
// write. Recounts add only IDs absent from that record.
//
// Each call keeps its own tracker, registered synchronously when the call
// starts (both callers confirm the contact in the same tick), so overlapping
// calls for one peer cannot clear each other's live bumps. Marking the thread
// read during the call drops the pre-call and stored counts: what was unread
// then has now been read.
// `rebased`: a DM scan committed this peer's count while the call was in flight
// (see initDirectMessageCounts); the call then continues from that count.
type ConfirmRecountTracker = { live: number; readDuring: boolean; rebased?: number };
const confirmRecountTrackers: Record<string, Set<ConfirmRecountTracker>> = {};

function noteConfirmRecountLive(key: string) {
  confirmRecountTrackers[key]?.forEach((t) => { t.live += 1; });
}

function noteConfirmRecountRead(key: string) {
  confirmRecountTrackers[key]?.forEach((t) => { t.live = 0; t.readDuring = true; });
  delete countedDirectMessageIds[key];
  bumpConfirmRecountEpoch(key);
  // A DM scan in flight must not restore what was unread before this read.
  if (initInProgress.directMessages) {
    initLive.directMessages.set(key, 0);
    initReadDuring.directMessages.add(key);
  }
}

/** Unread IDs counted by the watcher, startup scan or confirmation recount. */
const countedDirectMessageIds: Record<string, Set<string>> = {};

// Bumped by a read, a clear and the start of a recount: a late held write (see
// HELD_WRITE_WAIT_MS) is counted only if none of these happened since its
// recount finished.
const confirmRecountEpoch: Record<string, number> = {};

function bumpConfirmRecountEpoch(key: string) {
  confirmRecountEpoch[key] = (confirmRecountEpoch[key] ?? 0) + 1;
}

// A pending contact's DM is stored by the watcher with an awaited write. A
// Confirm that lands while the write is in flight would read storage before
// the message is there, and the message, having arrived while pending, is
// never counted live either. The watcher registers each such write in the
// same tick as its pending check; the confirm-time recount waits for the
// peer's registered writes before it reads storage.
/** Resolves to the stored message, or null when nothing was stored. */
export type HeldDirectMessageWrite = Promise<{ id: string; createdAtMs: number } | null>;
const heldDirectMessageWrites: Record<string, Set<HeldDirectMessageWrite>> = {};

/** Register an in-flight write of a DM held while its sender was pending. */
export function trackHeldDirectMessageWrite(peerPubkeyHex: string, write: HeldDirectMessageWrite) {
  const key = dmKey(peerPubkeyHex);
  const writes = (heldDirectMessageWrites[key] ??= new Set());
  writes.add(write);
  const done = () => {
    writes.delete(write);
    if (writes.size === 0 && heldDirectMessageWrites[key] === writes) delete heldDirectMessageWrites[key];
  };
  write.then(done, done);
}

// --- Serialize concurrent reconciles for the same slice ---
// `reconcileInit` mutates the per-slice `initInProgress`/`initTouched` state
// declared above, which was only ever safe with ONE call in flight per slice
// at a time. The `directMessages` slice gained a SECOND caller in the
// pending-contact-confirmation epic — `reconcileConfirmedContactDirectMessageCount`,
// fired on every pending-contact confirm — alongside the pre-existing
// startup batch scan (`initDirectMessageCounts`, invoked once by
// `DirectMessageNotificationsWatcher` at load). If a confirm overlaps the
// startup scan (a real window: the scan `await`s one idb `get()` per known
// peer), the confirm's `reconcileInit` call would clear
// `initTouched['directMessages']` mid-scan — discarding the batch scan's
// accumulated live-increment keys — and then set
// `initInProgress['directMessages'] = false` while the batch scan is still
// awaiting its own reads, so a later live bump the batch scan should have
// re-read goes unnoted. That reintroduces exactly the startup-clobber bug
// this module's very first comment block (above `initInProgress`/
// `initTouched`) exists to prevent. Fixed by serializing same-slice calls
// behind a promise chain: a second call for a slice already in flight simply
// awaits the first call's completion before it starts its own
// `initInProgress`/`initTouched` bookkeeping. This keeps the existing
// single-call invariants intact rather than reworking them into per-call
// state (this module never needs more than one reconcile per slice actually
// RUNNING at a time — queuing is sufficient and much smaller a change).
const reconcileChain: Record<CountSlice, Promise<void>> = {
  counts: Promise.resolve(),
  joinRequests: Promise.resolve(),
  directMessages: Promise.resolve(),
  pendingContacts: Promise.resolve(),
};

async function reconcileInit(
  slice: CountSlice,
  keys: string[],
  computeForKey: (key: string) => Promise<number>,
  merge: 'reread' | 'additive' = 'reread',
  onCommit?: (next: Record<string, number>) => void,
  baseFor?: (key: string, pre: number, stored: number) => number,
  exact = false,
  shouldCommit?: () => boolean,
): Promise<void> {
  const run = reconcileChain[slice].then(() => reconcileInitExclusive(slice, keys, computeForKey, merge, onCommit, baseFor, exact, shouldCommit));
  // Keep the queue alive even if this call rejects — one caller's failure
  // must not wedge every later same-slice reconcile behind a rejected
  // promise forever. The caller of `reconcileInit` still observes the real
  // rejection via `run`, returned below.
  reconcileChain[slice] = run.catch(() => undefined);
  return run;
}

async function reconcileInitExclusive(
  slice: CountSlice,
  keys: string[],
  computeForKey: (key: string) => Promise<number>,
  merge: 'reread' | 'additive',
  onCommit?: (next: Record<string, number>) => void,
  baseFor: (key: string, pre: number, stored: number) => number = (_key, pre, stored) => Math.max(pre, stored),
  exact = false,
  shouldCommit?: () => boolean,
): Promise<void> {
  if (shouldCommit && !shouldCommit()) return;
  initInProgress[slice] = true;
  initTouched[slice].clear();
  initLive[slice].clear();
  initReadDuring[slice].clear();

  try {
    if (merge === 'additive') {
      const pre: Record<string, number> = {};
      for (const key of keys) pre[key] = state[slice][key] ?? 0;
      const stored: Record<string, number> = {};
      for (const key of keys) {
        if (shouldCommit && !shouldCommit()) return;
        stored[key] = await computeForKey(key);
      }
      // No await between reading the live bumps and the write.
      const next = { ...state[slice] };
      for (const key of keys) {
        const base = initReadDuring[slice].has(key) ? 0 : baseFor(key, pre[key], stored[key]);
        const n = base + (initLive[slice].get(key) ?? 0);
        if (n > 0) next[key] = n;
        else delete next[key];
      }
      if (shouldCommit && !shouldCommit()) return;
      onCommit?.(next);
      state = { ...state, [slice]: next };
      emit();
      return;
    }

    const next: Record<string, number> = {};
    for (const key of keys) {
      if (shouldCommit && !shouldCommit()) return;
      const n = await computeForKey(key);
      if (n > 0) next[key] = n;
    }

    // Re-read keys a live increment touched during the scan; the authoritative IDB
    // count supersedes both the stale `next` and the live bump. Bounded so a
    // steady message stream cannot loop forever (residual staleness ≤ a handful of
    // messages arriving in the final window — vs. the old bug losing them all).
    let passes = 0;
    while (initTouched[slice].size > 0 && passes < 3) {
      passes++;
      const toReread = Array.from(initTouched[slice]);
      initTouched[slice].clear();
      for (const key of toReread) {
        if (shouldCommit && !shouldCommit()) return;
        const n = await computeForKey(key);
        if (n > 0) next[key] = n;
        else delete next[key];
      }
    }

    // `next` (authoritative) wins for every recomputed key; any live-only key not
    // in `keys` is preserved. No await between the last compute and the write, so
    // no increment can interleave and be lost.
    // A read/clear during the scan (reread mode): a key still queued for a
    // re-read here (pass bound exhausted) holds a count computed before the
    // read, so it must not be written back.
    for (const key of initReadDuring[slice]) if (initTouched[slice].has(key)) delete next[key];
    const merged = { ...state[slice], ...next };
    // `exact` (a recompute after rows were removed): a recomputed key with no
    // count left must drop its stale entry too — the default keeps it, which an
    // initial scan wants (a live-only bump must survive an empty store).
    if (exact) for (const key of keys) if (!(key in next)) delete merged[key];
    if (shouldCommit && !shouldCommit()) return;
    state = { ...state, [slice]: merged };
    emit();
  } finally {
    // Reset even if computeForKey rejects. Counts stay correct either way — the
    // flag's only reader is noteLiveIncrement, and every scan clears initTouched
    // at entry — so a stranded `true` leaks memory (live increments keep
    // inserting into a set nothing drains) rather than corrupting a badge.
    initInProgress[slice] = false;
    initLive[slice].clear();
    initReadDuring[slice].clear();
  }
}

// --- Persistence helpers ---

function loadLastReadTimestamps(): Record<string, number> {
  try {
    const raw = localStorage.getItem(UNREAD_LAST_READ_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveLastReadTimestamps(timestamps: Record<string, number>) {
  try {
    fencedSetItem(UNREAD_LAST_READ_KEY, JSON.stringify(timestamps));
  } catch {
    // Non-fatal
  }
}

function loadDirectMessageLastRead(): Record<string, number> {
  try {
    const raw = localStorage.getItem(UNREAD_LAST_READ_DM_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveDirectMessageLastRead(timestamps: Record<string, number>) {
  try {
    fencedSetItem(UNREAD_LAST_READ_DM_KEY, JSON.stringify(timestamps));
  } catch {
    // Non-fatal
  }
}

function dmKey(peerPubkeyHex: string): string {
  return peerPubkeyHex.toLowerCase();
}

// --- Public API ---

/**
 * A read/clear of a group while a `counts` reconcile is in flight: the scan may
 * hold a count computed before the read, so the key is queued for the scan's
 * re-read (which reads the fresh last-read mark) and recorded in
 * `initReadDuring`. Live bumps before the read no longer count.
 */
function noteGroupReadDuringScan(groupId: string) {
  if (!initInProgress.counts) return;
  initReadDuring.counts.add(groupId);
  initTouched.counts.add(groupId);
  initLive.counts.set(groupId, 0);
}

/** Increment unread count for a group (called when a chat message arrives). */
export function incrementUnread(groupId: string) {
  noteLiveIncrement('counts', groupId);
  const next = { ...state.counts };
  next[groupId] = (next[groupId] ?? 0) + 1;
  state = { ...state, counts: next };
  emit();
}

/** Mark a group as read — resets its unread count and persists the timestamp. */
export function markAsRead(groupId: string, through = Date.now(), cursor?: string) {
  noteGroupReadDuringScan(groupId);
  const timestamps = loadLastReadTimestamps();
  // The persisted thread is in append order. Sender timestamps can tie or
  // arrive out of order, so a mirror records the last row in its snapshot.
  const prefix = 'through:' + groupId + ':';
  for (const key of Object.keys(timestamps)) if (key.startsWith(prefix)) delete timestamps[key];
  timestamps[groupId] = Math.max(timestamps[groupId] ?? 0, through);
  if (cursor) timestamps[prefix + cursor] = timestamps[groupId];
  saveLastReadTimestamps(timestamps);

  if (state.counts[groupId]) {
    const next = { ...state.counts };
    delete next[groupId];
    state = { ...state, counts: next };
    emit();
  }
}

/**
 * Zeroes a group's in-memory unread count and KEEPS its last-read mark, so a group that is later revived does not
 * show its whole history as unread (unlike `clearUnreadGroup`, which forgets the mark).
 */
export function dropUnreadCount(groupId: string) {
  noteGroupReadDuringScan(groupId);
  if (state.counts[groupId]) {
    const next = { ...state.counts };
    delete next[groupId];
    state = { ...state, counts: next };
    emit();
  }
}

// A withdrawn cursor moves to its nearest surviving predecessor. If there
// is none, every surviving row was appended after the displayed snapshot.
export function moveReadCursor(groupId: string, rows: readonly { id: string }[], removed: ReadonlySet<string>) {
  const marks = loadLastReadTimestamps();
  const prefix = 'through:' + groupId + ':';
  let previous = '';
  for (const row of rows) {
    if (!removed.has(row.id)) { previous = row.id; continue; }
    if (marks[prefix + row.id] === undefined) continue;
    delete marks[prefix + row.id];
    marks[prefix + previous] = marks[groupId];
    saveLastReadTimestamps(marks);
    return;
  }
}

/** Remove tracking for a group (called on group leave). */
export function clearUnreadGroup(groupId: string) {
  noteGroupReadDuringScan(groupId);
  const timestamps = loadLastReadTimestamps();
  delete timestamps[groupId];
  for (const key of Object.keys(timestamps)) if (key.startsWith('through:' + groupId + ':')) delete timestamps[key];
  saveLastReadTimestamps(timestamps);

  if (state.counts[groupId]) {
    const next = { ...state.counts };
    delete next[groupId];
    state = { ...state, counts: next };
    emit();
  }
}

/**
 * Initialise unread counts from persisted messages.
 * Called once after MarmotContext loads groups.
 */
export async function initUnreadCounts(groupIds: string[], ownPubkey: string) {
  await reconcileInit('counts', groupIds, countStoredUnread(ownPubkey));
}

type UnreadRow = { id: string; createdAt: number; senderPubkey: string; content: string };

/** Capture before the page acknowledges the chat. Resolve cursors in storage order, before display sorting. */
export function snapshotGroupUnread(groupId: string, ownPubkey: string) {
  const marks = loadLastReadTimestamps();
  const lastRead = marks[groupId] ?? 0;
  const prefix = 'through:' + groupId + ':';
  const cursor = Object.keys(marks).find(key => key.startsWith(prefix))?.slice(prefix.length);
  const own = ownPubkey.toLowerCase();
  return <T extends UnreadRow>(messages: readonly T[]) => {
    const boundary = cursor === undefined ? -1 : messages.findIndex(row => row.id === cursor);
    return messages.filter((row, index) =>
      (cursor === undefined ? row.createdAt > lastRead : index > boundary) &&
      String(row.senderPubkey ?? '').toLowerCase() !== own && !isHiddenPollMessage(row.content));
  };
}

/**
 * The unread count of one group as persisted: stored rows newer than the
 * group's last-read mark and not authored by the local account. The ONE
 * definition shared by the startup scan and `recomputeUnread`, so a recompute
 * after rows were removed lands on exactly the number a restart would show.
 * Reads the stored rows and last-read mark at call time.
 */
function countStoredUnread(ownPubkey: string): (groupId: string) => Promise<number> {
  return async (groupId) => {
    const unreadRows = snapshotGroupUnread(groupId, ownPubkey);
    // A failed storage read must not clear the badge: keep the current count.
    let readFailed = false;
    try {
      const { get } = await import('idb-keyval');
      const messages: UnreadRow[] | undefined = await get(
        `few:messages:${groupId}`,
      );
      if (messages && messages.length > 0) {
        return unreadRows(messages).length;
      }
    } catch {
      // Non-fatal — group messages may not exist yet
      readFailed = true;
    }
    return readFailed ? (state.counts[groupId] ?? 0) : 0;
  };
}

/**
 * Recomputes a group's unread count over its remaining stored rows after rows
 * were removed (a withdrawn message of another member). Authoritative: a count
 * of 0 clears the badge. Runs on the same exclusive reconcile chain as the
 * startup scan, so a live increment racing the read is re-read, never lost.
 * Idempotent.
 */
export async function recomputeUnread(groupId: string, ownPubkey: string): Promise<void> {
  await reconcileInit('counts', [groupId], countStoredUnread(ownPubkey), 'reread', undefined, undefined, true);
}

/**
 * Initialise join request counts from persisted pending requests in IDB.
 * Called once after MarmotContext loads groups.
 */
let joinRequestScopeVersion = 0;

/** Reset the account's join-request badges and invalidate any scan still in flight. */
export function resetJoinRequestCounts(): void {
  joinRequestScopeVersion++;
  if (Object.keys(state.joinRequests).length === 0) return;
  state = { ...state, joinRequests: {} };
  emit();
}

export async function initJoinRequestCounts(groupIds: string[], countVisible: (groupId: string) => Promise<number>) {
  const version = joinRequestScopeVersion;
  await reconcileInit('joinRequests', groupIds, async (groupId) => {
    try {
      // The session counts what the UI shows: a row hidden by an approval tombstone does not ring (AC-ADM-3).
      return await countVisible(groupId);
    } catch {
      // Non-fatal — join request store may not exist yet
      return 0;
    }
  }, 'reread', undefined, undefined, false, () => version === joinRequestScopeVersion);
}

// --- Join request counter API ---

/** Increment join request counter for a group. */
export function incrementJoinRequest(groupId: string) {
  noteLiveIncrement('joinRequests', groupId);
  const next = { ...state.joinRequests };
  next[groupId] = (next[groupId] ?? 0) + 1;
  state = { ...state, joinRequests: next };
  emit();
}

/** Reset join request counter for a group to 0. */
export function markJoinRequestsRead(groupId: string) {
  if (state.joinRequests[groupId]) {
    const next = { ...state.joinRequests };
    delete next[groupId];
    state = { ...state, joinRequests: next };
    emit();
  }
}

/** Decrement join request counter for a group by 1. */
export function decrementJoinRequest(groupId: string) {
  const current = state.joinRequests[groupId] ?? 0;
  if (current <= 1) {
    // Drop to zero — remove the entry entirely
    if (state.joinRequests[groupId]) {
      const next = { ...state.joinRequests };
      delete next[groupId];
      state = { ...state, joinRequests: next };
      emit();
    }
  } else {
    const next = { ...state.joinRequests, [groupId]: current - 1 };
    state = { ...state, joinRequests: next };
    emit();
  }
}

/** Remove join request tracking for a group (called on group leave). */
export function clearJoinRequestGroup(groupId: string) {
  if (initInProgress.joinRequests) {
    initTouched.joinRequests.add(groupId);
    initReadDuring.joinRequests.add(groupId);
  }
  if (state.joinRequests[groupId]) {
    const next = { ...state.joinRequests };
    delete next[groupId];
    state = { ...state, joinRequests: next };
    emit();
  }
}

// --- Pending-contact bell API (epic: pending-contact-notification, S1) ---
// Mirrors the joinRequests slice's init/increment/mark-read/clear/hook shape
// (DD-2). Structural difference, like `initInviteExpiries`: the init takes no
// id argument — the authoritative source is `readStoredContacts()`. The count
// is a per-peer boolean (0 or 1): a contact is either pending-and-unactioned
// or not, so `incrementPendingContact` SETS to 1 (idempotent) rather than
// accumulating, and mark-read / clear delete the entry (AC-BELL-3).

/**
 * Initialise the pending-contact bell slice from persisted contact state
 * (AC-BELL-2, AC-LIFE-2). One entry per stored contact whose
 * `pendingConfirmationSince` is set AND which is NOT archived — block wins
 * over pending, so an archived pending contact contributes nothing.
 * `isPendingConfirmation` alone ignores `archivedAt`, so the not-archived
 * condition is combined explicitly here. Routes through `reconcileInit` so a
 * live `incrementPendingContact` arriving during the recompute is not lost.
 */
export async function initPendingContactCounts(signal?: AbortSignal): Promise<void> {
  const isPendingNonArchived = (c: { pendingConfirmationSince?: string | null; archivedAt?: string | null }) =>
    Boolean(c.pendingConfirmationSince) && !c.archivedAt;
  const pendingKeys = Object.values(readStoredContacts())
    .filter(isPendingNonArchived)
    .map((c) => c.pubkeyHex.toLowerCase());
  await reconcileInit('pendingContacts', pendingKeys, async (key) => {
    const stillPending = Object.values(readStoredContacts()).some(
      (c) => c.pubkeyHex.toLowerCase() === key && isPendingNonArchived(c),
    );
    return stillPending ? 1 : 0;
  }, 'reread', undefined, undefined, false, () => !signal?.aborted);
}

/**
 * Set the pending-contact bell entry for a peer (idempotent; count is 0 or 1).
 *
 * Rings ONLY for a genuinely pending, non-archived contact (block wins,
 * AC-BELL-2). A fresh pairing-ack `admitted` result can re-fire for a sender
 * who is ALREADY a confirmed or archived contact — `rememberPendingContact`
 * preserves their existing `pendingConfirmationSince`/`archivedAt` rather than
 * re-pending them — so gating purely on the `admitted` status at the call site
 * would create a misleading, non-actionable bell row (no Confirm/Reject to
 * resolve it) for a contact that is not pending. Enforcing the invariant here
 * protects every caller and keeps live-increment consistent with the
 * init-from-stored derivation.
 */
export function incrementPendingContact(peerPubkeyHex: string) {
  const key = dmKey(peerPubkeyHex);
  const stored = Object.values(readStoredContacts()).find((c) => c.pubkeyHex.toLowerCase() === key);
  if (!stored || !stored.pendingConfirmationSince || stored.archivedAt) return;
  noteLiveIncrement('pendingContacts', key);
  if (state.pendingContacts[key] === 1) return;
  state = { ...state, pendingContacts: { ...state.pendingContacts, [key]: 1 } };
  emit();
}

/** Mark a pending-contact bell entry read (removes it). */
export function markPendingContactRead(peerPubkeyHex: string) {
  const key = dmKey(peerPubkeyHex);
  if (state.pendingContacts[key]) {
    const next = { ...state.pendingContacts };
    delete next[key];
    state = { ...state, pendingContacts: next };
    emit();
  }
}

/** Clear a pending-contact bell entry (called on Confirm and on Reject/block). */
export function clearPendingContact(peerPubkeyHex: string) {
  const key = dmKey(peerPubkeyHex);
  if (state.pendingContacts[key]) {
    const next = { ...state.pendingContacts };
    delete next[key];
    state = { ...state, pendingContacts: next };
    emit();
  }
}

// --- Invite-link expiry counter API (epic: invite-link-lifecycle, S4) ---
// Mirrors the joinRequests slice's init/increment/mark-read/clear/hook shape
// (Design Decision 9), with one structural difference: `initInviteExpiries`
// takes no `groupIds` argument. Per architecture.md's Implementation
// Constraints, invite-link records carry no "created by this user" filter —
// the sweep and this derivation process every locally-stored link
// regardless of the admin's current group list — so the per-group buckets
// are derived directly from each link's own `groupId` field rather than
// from an externally-supplied group-id list.

/**
 * The ids of the user's loaded groups list, or `null` until a list has loaded
 * (BACKLOG stale-foreign-group-invite-expiry-count). While non-null, invite-
 * expiry counters are kept only for these groups: a groupId with stored expired
 * links but no group (backup-restore residue of a group the user is not in)
 * has no card to clear it from, so it must not feed the Groups nav total.
 * Counters only — the invite-link records are never touched.
 */
let inviteExpiryGroupScope: ReadonlySet<string> | null = null;
// undefined preserves the pre-session API; null explicitly blocks account work.
let inviteExpiryOwner: string | null | undefined;
let inviteExpiryScopeVersion = 0;

/** Commit the held account's overlay, or reset with null at account cutover. */
export function scopeInviteExpiriesToOwner(owner: string | null, groupIds: readonly string[]): void {
  const nextOwner = owner || null;
  const nextGroups = new Set(groupIds);
  if (inviteExpiryOwner === nextOwner && inviteExpiryGroupScope?.size === nextGroups.size &&
      [...nextGroups].every((id) => inviteExpiryGroupScope?.has(id))) return;
  inviteExpiryOwner = nextOwner;
  inviteExpiryGroupScope = nextGroups;
  inviteExpiryScopeVersion++;
  state = { ...state, inviteExpiries: {} };
  emit();
}

/** A snapshot invalidated by any subsequent owner or overlay update. */
export function captureInviteExpiryScope() {
  const owner = inviteExpiryOwner;
  const version = inviteExpiryScopeVersion;
  if (!owner) return null;
  return {
    owner,
    accepts: (link: { groupId: string; ownerPubkey?: string }) =>
      version === inviteExpiryScopeVersion && inviteExpiryOwner === owner &&
      inInviteExpiryScope(link.groupId) && link.ownerPubkey?.toLowerCase() === owner.toLowerCase(),
  };
}

function linkInInviteExpiryScope(link: { groupId: string; ownerPubkey?: string }): boolean {
  return inInviteExpiryScope(link.groupId) && (inviteExpiryOwner === undefined ||
    (inviteExpiryOwner !== null && link.ownerPubkey?.toLowerCase() === inviteExpiryOwner.toLowerCase()));
}

function inInviteExpiryScope(groupId: string): boolean {
  return inviteExpiryGroupScope === null || inviteExpiryGroupScope.has(groupId);
}

/**
 * Scopes the `inviteExpiries` slice to the given (freshly loaded) groups list:
 * drops counters for absent groups now, and keeps the periodic re-derive
 * (`initInviteExpiries`) and live bump (`incrementInviteExpiry`) from re-adding
 * them. Call ONLY with a list that has actually loaded (MarmotContext's
 * `reloadGroups`) — before the first call nothing is pruned, so a transient
 * not-yet-loaded state can never clear a real group's count. Idempotent.
 */
export function scopeInviteExpiriesToGroups(groupIds: readonly string[]): void {
  inviteExpiryGroupScope = new Set(groupIds);
  inviteExpiryScopeVersion++;
  const absent = Object.keys(state.inviteExpiries).filter((id) => !inInviteExpiryScope(id));
  if (absent.length === 0) return;
  const next = { ...state.inviteExpiries };
  for (const id of absent) delete next[id];
  state = { ...state, inviteExpiries: next };
  emit();
}

/**
 * Derives, per groupId, the count of that group's stored invite links
 * satisfying `isExpired(link, now) && link.expiryNotified && !link.expiryAcknowledged`
 * (AC-NOTIFY-1). Fully recomputed from persisted flags on every call — never
 * a cached in-memory value — so a reload reproduces the identical count
 * (AC-INV-2, Design Decision 8): the badge is not an in-memory-only counter
 * that a reload between "stamp notified" and "user opens bell" could lose.
 */
export async function initInviteExpiries(now: number = Date.now()): Promise<void> {
  const version = inviteExpiryScopeVersion;
  const owner = inviteExpiryOwner;
  if (owner === null) return;
  const { loadAllInviteLinks, isExpired } = await import('@/src/lib/marmot/inviteLinkStorage');
  let links: Awaited<ReturnType<typeof loadAllInviteLinks>>;
  try {
    links = await loadAllInviteLinks(owner);
  } catch {
    // Non-fatal — invite-link store may not exist yet (fresh install).
    return;
  }
  if (version !== inviteExpiryScopeVersion) return;
  const next: Record<string, number> = {};
  for (const link of links) {
    if (link.expiryNotified && !link.expiryAcknowledged && isExpired(link, now) && linkInInviteExpiryScope(link)) {
      next[link.groupId] = (next[link.groupId] ?? 0) + 1;
    }
  }
  state = { ...state, inviteExpiries: next };
  emit();
}

/**
 * Bumps the live invite-expiry counter for a group by 1. Called only by
 * `inviteExpirySweep.ts`, AFTER it has already persisted
 * `expiryNotified: true` for the link that triggered the bump (AC-INV-4) —
 * this function itself does no persistence; it is a live-count optimisation
 * layered on top of the persisted-flag derivation `initInviteExpiries`
 * performs, not a replacement for it.
 */
export function incrementInviteExpiry(groupId: string, ownerPubkey?: string) {
  if (!linkInInviteExpiryScope({ groupId, ownerPubkey })) return;
  const next = { ...state.inviteExpiries };
  next[groupId] = (next[groupId] ?? 0) + 1;
  state = { ...state, inviteExpiries: next };
  emit();
}

/**
 * Marks a group's expired-and-notified invite links as acknowledged
 * (persists `expiryAcknowledged: true` on each) and zeroes that group's
 * live `inviteExpiries` count (AC-NOTIFY-4). The persistence step is
 * required, not optional: since the count is re-derived from persisted
 * flags on every `initInviteExpiries` call, acknowledging only in memory
 * would be undone the next time the app reloads and recomputes the slice.
 */
export async function markInviteExpiriesRead(groupId: string): Promise<void> {
  const version = inviteExpiryScopeVersion;
  const owner = inviteExpiryOwner;
  if (owner === null) return;
  const allowed = (link: { groupId: string; ownerPubkey?: string }) =>
    version === inviteExpiryScopeVersion && linkInInviteExpiryScope(link);
  const { loadInviteLinks, isExpired, markInviteLinkExpiryAcknowledged } = await import(
    '@/src/lib/marmot/inviteLinkStorage'
  );
  let links: Awaited<ReturnType<typeof loadInviteLinks>>;
  try {
    links = await loadInviteLinks(groupId, owner);
  } catch {
    links = [];
  }
  const now = Date.now();
  const toAck = links.filter(
    (link) => allowed(link) && link.expiryNotified && !link.expiryAcknowledged && isExpired(link, now),
  );
  await Promise.all(toAck.map((link) => markInviteLinkExpiryAcknowledged(link.nonce, allowed, owner)));

  if (version === inviteExpiryScopeVersion && state.inviteExpiries[groupId]) {
    const next = { ...state.inviteExpiries };
    delete next[groupId];
    state = { ...state, inviteExpiries: next };
    emit();
  }
}

/**
 * Remove invite-expiry tracking for a group (called on group leave/abandon,
 * alongside `clearInviteLinksForGroup` — Design Decision 12, AC-DEEPLINK-4).
 * In-memory only, mirroring `clearJoinRequestGroup`: the underlying link
 * records are removed by `clearInviteLinksForGroup` itself, so there is
 * nothing left to re-derive a stale count from on the next init.
 */
export function clearInviteExpiries(groupId: string) {
  if (state.inviteExpiries[groupId]) {
    const next = { ...state.inviteExpiries };
    delete next[groupId];
    state = { ...state, inviteExpiries: next };
    emit();
  }
}

// --- Direct message counter API ---

/** Increment unread direct-message count for a peer (called when a DM arrives). */
export function incrementDirectMessage(peerPubkeyHex: string, messageId?: string) {
  const key = dmKey(peerPubkeyHex);
  if (messageId) {
    const counted = (countedDirectMessageIds[key] ??= new Set());
    if (counted.has(messageId)) return;
    counted.add(messageId);
  }
  noteLiveIncrement('directMessages', key);
  const next = { ...state.directMessages };
  next[key] = (next[key] ?? 0) + 1;
  state = { ...state, directMessages: next };
  noteConfirmRecountLive(key);
  emit();
}

/** Mark a peer's DM thread as read — resets count and persists the timestamp. */
export function markDirectMessagesRead(peerPubkeyHex: string) {
  const key = dmKey(peerPubkeyHex);
  noteConfirmRecountRead(key);
  const timestamps = loadDirectMessageLastRead();
  timestamps[key] = Date.now();
  saveDirectMessageLastRead(timestamps);

  if (state.directMessages[key]) {
    const next = { ...state.directMessages };
    delete next[key];
    state = { ...state, directMessages: next };
    emit();
  }
}

/** Last-read timestamp (ms) for a peer's DM thread; 0 if never opened. */
export function getDirectMessageLastReadAt(peerPubkeyHex: string): number {
  const timestamps = loadDirectMessageLastRead();
  return timestamps[dmKey(peerPubkeyHex)] ?? 0;
}

/** Remove DM tracking for a peer (called on contact removal). */
export function clearDirectMessageContact(peerPubkeyHex: string) {
  const key = dmKey(peerPubkeyHex);
  noteConfirmRecountRead(key);
  const timestamps = loadDirectMessageLastRead();
  delete timestamps[key];
  saveDirectMessageLastRead(timestamps);

  if (state.directMessages[key]) {
    const next = { ...state.directMessages };
    delete next[key];
    state = { ...state, directMessages: next };
    emit();
  }
}

/**
 * Initialise direct-message unread counts from persisted DM threads.
 * Reads `few:messages:dm:<peer>` keys (the same store ContactChat uses).
 *
 * This is the BATCH/STARTUP path — called by `DirectMessageNotificationsWatcher`
 * for every known peer on app load. It deliberately reads the raw idb-keyval
 * entry directly rather than going through `chatPersistence.ts#loadMessages`:
 * `loadMessages` runs a DM-thread self-heal pass on first access (rewrites
 * malformed rows, returns non-canonical-id rows as `refetchIds` for the
 * caller to enqueue a relay repair-refetch) and marks the thread healed as a
 * side effect. Marking a thread healed here — before the user has ever
 * opened it and before anyone consumes the `refetchIds` this function
 * discards — would silently rob `ContactChat`'s own `loadMessages` call of
 * the self-heal/refetch signal when the user finally does open that thread,
 * since `loadMessages` short-circuits to an empty `refetchIds` for
 * already-healed threads. That was a real regression: reviewed and reverted
 * (epic: pending-contact-confirmation, S2 gate-remediation) after a canonical-
 * read-path change briefly routed this batch scan through `loadMessages`.
 *
 * The confirm-action bell reconciliation for a single peer
 * (`reconcileConfirmedContactDirectMessageCount`) uses this exact same raw
 * read pattern, for the identical reason: no caller whose job is only to
 * *count* held messages may be the one to trigger or consume
 * `loadMessages`' one-time-per-thread self-heal side effect. There is no
 * "safe" case for a reconciliation-only caller to route through
 * `loadMessages` — that was tried once for this function (see the revert
 * noted above) and once more for `reconcileConfirmedContactDirectMessageCount`
 * (see that function's doc comment) before both converged on the raw read.
 */
export async function initDirectMessageCounts(peerPubkeysHex: string[], ownPubkeyHex: string, signal?: AbortSignal) {
  // Key the slice by dmKey (lowercased peer) — matches incrementDirectMessage and
  // state.directMessages. A live DM during the scan is added to the scanned
  // peer's max(pre-scan, stored) count (the additive merge), so a stale computed
  // value can no longer overwrite a newer live count.
  // A pending contact's bell stays dark until the user confirms them, so this
  // recompute drops them here — at the entrypoint that owns the slice — rather
  // than trusting each caller to pre-filter. The live-increment path gates the
  // same way (directMessageNotifications.ts); this is the batch-scan half of
  // that pair, and it is the reason a leaked contact card cannot light the bell
  // before its pairing has been confirmed. See spec AC-OBS-1 / Design Decision 9.
  const storedList = Object.values(readStoredContacts());
  // Blocked (archived) contacts never count either (BACKLOG
  // one-time-migration-clear-stale-unread): legacy-hidden contacts kept their
  // history when they became "blocked", and a blocked chat cannot be opened to
  // mark it read, so a counter for them could never clear. They are skipped by
  // the scan and any counter they already hold is dropped below — counters
  // only; history and last-read timestamps are untouched. Idempotent.
  const archivedKeys = new Set(
    storedList.filter((c) => c.archivedAt != null).map((c) => dmKey(c.pubkeyHex)),
  );
  const keys = peerPubkeysHex
    .map(dmKey)
    .filter((key) => !isPendingConfirmation(key, storedList) && !archivedKeys.has(key));
  // The additive scan has nothing to merge when no thread is eligible.
  // An archive sweep still needs the normal serialized reconciliation.
  if (!keys.length && !archivedKeys.size) return;
  const own = ownPubkeyHex.toLowerCase();
  const { get } = await import('idb-keyval');
  const storedIds: Record<string, string[]> = {};
  const failed = new Set<string>();
  await reconcileInit('directMessages', keys, async (key) => {
    // Read per key, after the chain wait: a thread read since entry stays read.
    const lastRead = loadDirectMessageLastRead()[key] ?? 0;
    const unread: string[] = [];
    try {
      const messages: Array<{ id: string; createdAt: number; senderPubkey: string }> | undefined = await get(
        `few:messages:dm:${key}`,
      );
      if (messages && messages.length > 0) {
        for (const m of messages) {
          if (m.createdAt > lastRead && m.senderPubkey.toLowerCase() !== own) unread.push(m.id);
        }
      }
    } catch {
      // A failed read is not "nothing stored": that peer keeps its count and record.
      failed.add(key);
    }
    storedIds[key] = unread;
    return unread.length;
  }, 'additive', (next) => {
    // This scan counted those peers' stored messages: a confirm-time recount
    // must neither count them again nor mistake live-only bumps for them, so it
    // inherits exactly these ids (none for a thread read meanwhile), and one in
    // flight continues from the count written here.
    keys.forEach((key) => {
      if (failed.has(key)) return;
      if (!initReadDuring.directMessages.has(key)) {
        const counted = (countedDirectMessageIds[key] ??= new Set());
        storedIds[key]?.forEach((id) => counted.add(id));
      }
      confirmRecountTrackers[key]?.forEach((t) => {
        t.rebased = next[key] ?? 0;
        t.live = 0;
        t.readDuring = false;
      });
    });
  }, (key, pre, stored) => {
    if (failed.has(key)) return pre;
    // With a confirm recount's record of counted stored messages, add only the
    // stored ones it has not counted (e.g. a late held write) — a `max` would
    // absorb them into a live-only pre-scan count.
    const known = countedDirectMessageIds[key];
    return known ? pre + (storedIds[key] ?? []).filter((id) => !known.has(id)).length : Math.max(pre, stored);
  }, false, () => !signal?.aborted);
  if (!signal?.aborted) dropDirectMessageCounters(archivedKeys);
}

/** Removes in-memory DM counters for `keys` (never touches last-read timestamps). */
function dropDirectMessageCounters(keys: ReadonlySet<string>): void {
  const present = Object.keys(state.directMessages).filter((key) => keys.has(key));
  if (present.length === 0) return;
  const next = { ...state.directMessages };
  for (const key of present) delete next[key];
  state = { ...state, directMessages: next };
  emit();
}

/**
 * Reconciles a single peer's direct-message unread count via a raw,
 * side-effect-free `idb-keyval` read — the SAME pattern `initDirectMessageCounts`
 * uses, not `chatPersistence.ts#loadMessages`.
 *
 * Used ONLY by the pending-confirmation confirm action (`contacts.tsx` /
 * `PendingConfirmationPrompt.tsx#confirmPendingContact`) to reconcile the
 * bell for messages held while the contact was pending (AC-OBS-2).
 *
 * Gate-remediation (2026-07-15, second round): this function was originally
 * routed through `chatPersistence.ts#loadMessages` on the theory that doing
 * so was safe here because the user is "about to view this thread anyway."
 * That reasoning was wrong. `loadMessages` runs a DM-thread self-heal pass
 * exactly ONCE per thread per session — the first call for a given thread
 * marks it "healed" and returns real `refetchIds` for malformed/non-canonical
 * rows; every later call to that same thread short-circuits to `refetchIds:
 * []`. This function is called on EVERY confirm, including the still-live
 * detail-view confirm path (`PendingConfirmationPrompt.tsx`), so it can
 * easily be the FIRST caller to touch `loadMessages` for that thread —
 * permanently consuming the one-time repair opportunity before
 * `ContactChat`'s own later `loadMessages` call (the one that actually acts
 * on `refetchIds` to trigger a relay repair-refetch) ever gets a chance to
 * see them. This function discards `refetchIds` entirely, so that
 * consumption was pure loss: a genuine repair opportunity silently and
 * permanently dropped for a reconciliation-only read. Switching to the raw
 * idb-keyval read below removes the self-heal side effect from this call
 * site altogether — mirrors `initDirectMessageCounts`'s own identical fix
 * earlier in this same remediation session (see that function's doc comment
 * above), and for the identical reason: a reconciliation-only caller must
 * never be the first to trigger a one-time repair signal it cannot consume.
 *
 * What it counts: the DMs the watcher stored while the contact was pending
 * (`directMessageNotifications.ts` retains them, AC-DM-2), which the pill then
 * shows on Confirm (AC-DM-3). It first waits for any of those writes still in
 * flight, and adds the live bumps that arrive during the call rather than
 * taking the larger of the two — see "Confirm-time single-peer recount" near
 * the top of this module.
 */
export function reconcileConfirmedContactDirectMessageCount(
  peerPubkeyHex: string,
  ownPubkeyHex: string,
): Promise<void> {
  const key = dmKey(peerPubkeyHex);
  // One recount per peer at a time: a second one starting while the first
  // runs would take the first's live bumps as its pre-call count and then drop
  // them. The first starts synchronously, so its tracker sees every bump.
  const prior = confirmRecountInFlight[key];
  const run: Promise<void> = prior
    ? prior.then(() => recountConfirmedContact(key, ownPubkeyHex))
    : recountConfirmedContact(key, ownPubkeyHex);
  const tail = run.catch(() => undefined);
  confirmRecountInFlight[key] = tail;
  void tail.then(() => {
    if (confirmRecountInFlight[key] === tail) delete confirmRecountInFlight[key];
  });
  return run;
}

const confirmRecountInFlight: Record<string, Promise<void>> = {};

/**
 * A hung storage write must not keep Confirm waiting forever. A held write
 * still running at the cap is counted when it lands instead, unless storage
 * already counted it or the thread was read, cleared or recounted since.
 */
const HELD_WRITE_WAIT_MS = 5000;

async function recountConfirmedContact(key: string, ownPubkeyHex: string): Promise<void> {
  const own = ownPubkeyHex.toLowerCase();
  bumpConfirmRecountEpoch(key);
  const epoch = confirmRecountEpoch[key];
  // Registered before the first await (see confirmRecountTrackers).
  const pre = state.directMessages[key] ?? 0;
  const tracker: ConfirmRecountTracker = { live: 0, readDuring: false };
  const trackers = (confirmRecountTrackers[key] ??= new Set());
  trackers.add(tracker);
  let storedIds: string[] | undefined;
  let committed = false;
  const held = [...(heldDirectMessageWrites[key] ?? [])];

  /** The count this call settles on; records the stored ids it counted. */
  const settle = (): number => {
    let base = 0;
    if (!tracker.readDuring && storedIds === undefined) {
      base = tracker.rebased ?? pre; // the storage read failed (or never ran)
    } else if (!tracker.readDuring) {
      const known = countedDirectMessageIds[key];
      const ids = storedIds ?? [];
      const from = tracker.rebased ?? pre;
      base = known ? from + ids.filter((id) => !known.has(id)).length : Math.max(from, ids.length);
      const counted = (countedDirectMessageIds[key] ??= new Set());
      ids.forEach((id) => counted.add(id));
    }
    return base + tracker.live;
  };

  try {
    if (held.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(held),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, HELD_WRITE_WAIT_MS); }),
      ]);
      clearTimeout(timer);
    }
    const { get } = await import('idb-keyval');
    await reconcileInit('directMessages', [key], async (k) => {
      const lastRead = loadDirectMessageLastRead()[k] ?? 0;
      const unread: string[] = [];
      try {
        const messages: Array<{ id: string; createdAt: number; senderPubkey: string }> | undefined = await get(
          `few:messages:dm:${k}`,
        );
        if (messages && messages.length > 0) {
          for (const m of messages) {
            if (m.createdAt > lastRead && m.senderPubkey.toLowerCase() !== own) unread.push(m.id);
          }
        }
      } catch {
        // A failed read is not "nothing stored": keep the count and the record.
        return 0;
      }
      if (k === key) storedIds = unread; // always true: the additive merge reads only `[key]`
      return unread.length;
    }, 'additive', (next) => {
      // Count and record are settled inside the serialized section, so a DM
      // scan queued behind this call sees them both (never one without the other).
      committed = true;
      const final = settle();
      if (final > 0) next[key] = final;
      else delete next[key];
    });
  } finally {
    trackers.delete(tracker);
    if (trackers.size === 0 && confirmRecountTrackers[key] === trackers) delete confirmRecountTrackers[key];
    if (!committed) {
      const final = settle();
      if (final !== (state.directMessages[key] ?? 0)) {
        const next = { ...state.directMessages };
        if (final > 0) next[key] = final;
        else delete next[key];
        state = { ...state, directMessages: next };
        emit();
      }
    }
    // Any captured held write whose message the storage read did not see —
    // one still running at the cap, or one that landed after the read — is
    // counted when it lands — unless it is already read, or the thread was
    // read, cleared or recounted since this call started.
    // The message is stored by then, so it is counted by a recount (which
    // dedupes by id), not by a live bump that a DM scan would add to the
    // stored count a second time.
    held.forEach((w) => {
      w.then((m) => {
        if (!m || confirmRecountEpoch[key] !== epoch) return;
        if (countedDirectMessageIds[key]?.has(m.id)) return; // e.g. a redelivery's write
        if (m.createdAtMs <= (loadDirectMessageLastRead()[key] ?? 0)) return;
        void reconcileConfirmedContactDirectMessageCount(key, ownPubkeyHex).catch(() => {});
      }, () => {});
    });
  }
}

/**
 * Purges unread-counter entries for stranger peers (AC-PURGE-4).
 *
 * Checks both the in-memory `state.directMessages` map and the persisted
 * `lp_unreadLastReadDM_v1` localStorage store.  For every peer that fails
 * the whitelist check, `clearDirectMessageContact` is called, which removes
 * both the in-memory count and the persisted timestamp.
 *
 * After the sweep, `getDirectMessageLastReadAt(strangerHex)` returns 0 (the
 * module's unset sentinel).
 */
export function purgeStrangerDmCounters(
  getWhitelist: () => WhitelistArgs,
): void {
  const { groups, knownPeers, ownPubkeyHex } = getWhitelist();

  // Collect all peers tracked anywhere: in-memory counts + persisted timestamps.
  const peers = new Set<string>();
  for (const peer of Object.keys(state.directMessages)) {
    peers.add(peer);
  }
  const persisted = loadDirectMessageLastRead();
  for (const peer of Object.keys(persisted)) {
    peers.add(peer);
  }

  for (const peer of peers) {
    if (!isAllowedDmSender(peer, groups, knownPeers, ownPubkeyHex)) {
      clearDirectMessageContact(peer);
    }
  }
}

// --- Test bridge ---
// Expose store functions on window so e2e tests can inject unread state.
if (typeof window !== 'undefined') {
  (window as any).__fewUnread = {
    incrementUnread, markAsRead, clearUnreadGroup,
    incrementJoinRequest, markJoinRequestsRead, decrementJoinRequest, clearJoinRequestGroup,
    incrementDirectMessage, markDirectMessagesRead, clearDirectMessageContact,
    incrementInviteExpiry, markInviteExpiriesRead, clearInviteExpiries,
    incrementPendingContact, markPendingContactRead, clearPendingContact,
  };
}

// --- React hook ---

/** Returns the current unread state (counts per group + total). */
export function useUnreadCounts() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const totalUnread =
    Object.values(snapshot.counts).reduce((sum, n) => sum + n, 0) +
    Object.values(snapshot.joinRequests).reduce((sum, n) => sum + n, 0) +
    Object.values(snapshot.directMessages).reduce((sum, n) => sum + n, 0) +
    Object.values(snapshot.inviteExpiries).reduce((sum, n) => sum + n, 0) +
    Object.values(snapshot.pendingContacts).reduce((sum, n) => sum + n, 0);

  return {
    counts: snapshot.counts,
    joinRequests: snapshot.joinRequests,
    directMessages: snapshot.directMessages,
    inviteExpiries: snapshot.inviteExpiries,
    pendingContacts: snapshot.pendingContacts,
    totalUnread,
  };
}

/** Expiry badges can only be cleared from the link management dialog. */
export function useVisibleNotificationCounts() {
  const { counts, joinRequests, directMessages, inviteExpiries, pendingContacts } = useUnreadCounts();
  return {
    counts, joinRequests, directMessages, pendingContacts,
    inviteExpiries: MANAGE_LINKS_ENABLED ? inviteExpiries : {},
  };
}
