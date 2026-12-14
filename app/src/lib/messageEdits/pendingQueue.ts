/** Shared pending edit/delete queue policy and its bounded withdrawal evidence. */
import { get, set } from 'idb-keyval';

export const PENDING_SIGNAL_CAP = 256;
export const PENDING_SIGNAL_TTL_MS = 24 * 60 * 60 * 1000;

interface PendingSignalBase {
  threadKey: string;
  targetId: string;
  rev: number;
  rumorId: string;
  carrierEventId?: string;
  authorPubkeyHex: string;
  receivedAt: number;
}
interface PendingDeleteSignal extends PendingSignalBase {
  kind: 'delete';
}
interface PendingEditSignal extends PendingSignalBase {
  kind: 'edit';
  content: string;
  /** Unix SECONDS — the pinned wire created_at of the buffered replacement. */
  createdAtSeconds: number;
}
export type PendingSignal = PendingDeleteSignal | PendingEditSignal;

/**
 * A full queue is shared by DM and group threads. After a collision or eviction, its
 * state depends on the interleaving across those threads. The pressure record
 * starts with the actual admission order and records offers and releases under
 * the same serialization lock as the live queue. Ordinary unpressured queues
 * need no record. Older installations start with their next collision or eviction.
 */
export const PRESSURE_KEY = 'few:messageEditsPressure:v1';
// One queue snapshot plus at most one queue's worth of subsequent changes.
export const PRESSURE_EVENT_CAP = 2 * PENDING_SIGNAL_CAP;
type PressureEvent =
  | { kind: 'offer'; entry: PendingSignal }
  | { kind: 'release'; threadKey: string; targetId: string; carrierEventId?: string }
  | { kind: 'direct'; entry: PendingSignal; targetIds: string[] }
  | { kind: 'expire'; threadKey: string; rumorId: string; author: string };

type PressureRecord = { events: PressureEvent[]; expiresAt: number };

export async function readPressure(): Promise<PressureRecord | undefined> {
  const record = await get<PressureRecord | null>(PRESSURE_KEY);
  if (!record) return;
  if (record.expiresAt > Date.now()) return record;
  // Captured payloads have the pending queue's lifetime. Once those inputs
  // have expired, leave the durable projections intact.
  await set(PRESSURE_KEY, null);
}

/** Each queue slot the input can occupy when every named base is absent. */
export function representedEntries(event: PressureEvent): PendingSignal[] {
  if (event.kind === 'direct') return event.targetIds.map((targetId) => ({ ...event.entry, targetId }));
  return event.kind === 'offer' ? [event.entry] : [];
}

function eventThread(event: PressureEvent): string {
  return 'entry' in event ? event.entry.threadKey : event.threadKey;
}

export function sameContribution(a: PendingSignal, b: PendingSignal): boolean {
  return a.threadKey === b.threadKey && a.rumorId === b.rumorId && sameAuthor(a.authorPubkeyHex, b.authorPubkeyHex);
}

export function samePendingSlot(a: PendingSignal, b: PendingSignal): boolean {
  return a.threadKey === b.threadKey && a.targetId === b.targetId && sameAuthor(a.authorPubkeyHex, b.authorPubkeyHex);
}

export async function pressureAfterOffer(all: PendingSignal[], entry: PendingSignal, losesInput: boolean): Promise<PressureRecord | null | undefined> {
  const prior = await readPressure();
  let record = prior;
  // A full record rolls forward (carrying its pending entries) rather than being dropped.
  if (record && record.events.length >= PRESSURE_EVENT_CAP) record = rollForward(record) ?? undefined;
  if (!record) {
    const containsGroup = isGroupThreadKey(entry.threadKey) || all.some((e) => isGroupThreadKey(e.threadKey));
    if (!losesInput || !containsGroup) return prior ? null : undefined;
    const oldest = Math.min(entry.receivedAt, ...all.map((e) => e.receivedAt));
    record = { events: all.map((e) => ({ kind: 'offer', entry: e })), expiresAt: oldest + PENDING_SIGNAL_TTL_MS };
  }
  const last = record.events[record.events.length - 1];
  if (last?.kind === 'offer' && sameContribution(last.entry, entry) && last.entry.targetId === entry.targetId &&
    last.entry.carrierEventId === entry.carrierEventId) return;
  const expiresAt = Math.min(record.expiresAt, entry.receivedAt + PENDING_SIGNAL_TTL_MS);
  if (expiresAt <= Date.now()) return prior ? null : undefined;
  return { events: [...record.events, { kind: 'offer', entry }], expiresAt };
}

export async function recordRelease(event: Extract<PressureEvent, { kind: 'release' | 'expire' }>): Promise<void> {
  const record = await readPressure();
  if (!record) return;
  // A later multi-target delete may name a group message that has already
  // arrived. Its carrier fixes when that alias became a possible target.
  const groupCarrier = event.kind === 'release' && event.carrierEventId && isGroupThreadKey(event.threadKey);
  if (!groupCarrier && !record.events.some((e) => representedEntries(e).some((entry) => entry.threadKey === event.threadKey &&
    (event.kind === 'release' ? entry.targetId === event.targetId : entry.rumorId === event.rumorId)))) return;
  const last = record.events[record.events.length - 1];
  if (event.kind === 'release' && last?.kind === 'release' && last.threadKey === event.threadKey && last.targetId === event.targetId && last.carrierEventId === event.carrierEventId) return;
  await set(PRESSURE_KEY, appendOrRollForward(record, event));
}

/** Keep subsequent group contributions to a released slot, including changes
 * which lost the live rev comparison but could win after a withdrawal. */
export async function recordDirect(entry: PendingSignal, targetIds: string[]): Promise<void> {
  const record = await readPressure();
  if (!record?.events.some((e) => e.kind === 'release' && e.threadKey === entry.threadKey && e.targetId === entry.targetId)) return;
  const last = record.events[record.events.length - 1];
  if (last?.kind === 'direct' && sameContribution(last.entry, entry) && last.entry.carrierEventId === entry.carrierEventId) return;
  await set(PRESSURE_KEY, appendOrRollForward(record, { kind: 'direct', entry, targetIds }));
}

/**
 * Append `event`; at capacity roll the record forward first (see `rollForward`), so ordinary group
 * traffic cannot discard the recovery evidence. A direct event is only classified as released when
 * the release of its slot is still in the record, so those releases are always carried over.
 */
function appendOrRollForward(record: PressureRecord, event: PressureEvent): PressureRecord | null {
  if (record.events.length < PRESSURE_EVENT_CAP) return { ...record, events: [...record.events, event] };
  const rolled = rollForward(record, event.kind === 'direct'
    ? (e) => e.kind === 'release' && e.threadKey === event.entry.threadKey && event.targetIds.includes(e.targetId)
    : undefined);
  return rolled && { ...rolled, events: [...rolled.events, event] };
}

/**
 * Restart a full record from what recovery can still use, derived from the record itself (not from
 * the live queue): the entries still pending after replaying it, as offers, behind the releases
 * that `mustKeep` selects plus the most recent others. Kept releases are limited so the result has
 * at least PENDING_SIGNAL_CAP events of headroom; every append would otherwise roll again. Evidence
 * for entries already evicted or consumed (and older releases and expiries) is dropped.
 * The deadline is the oldest carried entry's receivedAt plus 24 h: later than the prior record's
 * if the oldest entry left, but never beyond 24 h of any entry it carries. Returns null when
 * nothing is pending or that deadline has passed.
 */
function rollForward(record: PressureRecord, mustKeep?: (event: PressureEvent) => boolean): PressureRecord | null {
  const { pending } = replayPressure(record.events);
  if (pending.length === 0) return null;
  const expiresAt = Math.min(...pending.map((e) => e.receivedAt)) + PENDING_SIGNAL_TTL_MS;
  if (expiresAt <= Date.now()) return null;
  const releases = record.events.filter((e) => e.kind === 'release');
  const forced = new Set(releases.filter((e) => mustKeep?.(e)));
  let room = Math.max(0, PENDING_SIGNAL_CAP - pending.length - forced.size);
  const kept = new Set(forced);
  for (let i = releases.length - 1; i >= 0 && room > 0; i--) if (!kept.has(releases[i])) { kept.add(releases[i]); room--; }
  return {
    events: [...releases.filter((e) => kept.has(e)), ...pending.map((entry): PressureEvent => ({ kind: 'offer', entry }))],
    expiresAt,
  };
}

export function replayPressure(events: readonly PressureEvent[]) {
  let pending: PendingSignal[] = [];
  const released: PendingSignal[] = [];
  const known = new Map<string, Set<string>>();
  function offer(entry: PendingSignal) {
    const idx = pending.findIndex((e) => samePendingSlot(e, entry));
    if (idx === -1) pending = evictOldestIfOverCap([...pending, entry]);
    else if (!sameContribution(entry, pending[idx]) && signalBeats(entry, pending[idx])) pending[idx] = entry;
  }
  for (const event of events) {
    if (event.kind === 'offer') {
      offer(event.entry);
    } else if (event.kind === 'direct') {
      const row = event.targetIds.find((target) => known.get(event.entry.threadKey)?.has(target));
      if (row !== undefined) released.push({ ...event.entry, targetId: row });
      else for (const entry of representedEntries(event)) offer(entry);
    } else if (event.kind === 'release') {
      const rows = known.get(event.threadKey) ?? new Set();
      rows.add(event.targetId);
      known.set(event.threadKey, rows);
      const consumed = pending.filter((e) => e.threadKey === event.threadKey && e.targetId === event.targetId);
      released.push(...consumed);
      pending = pending.filter((e) => !consumed.some((item) => sameContribution(e, item)));
    } else {
      pending = pending.filter((e) => !(e.threadKey === event.threadKey && e.rumorId === event.rumorId && sameAuthor(e.authorPubkeyHex, event.author)));
    }
  }
  return { pending, released };
}

export async function discardPressureForThreads(remove: (threadKey: string) => boolean): Promise<void> {
  const record = await readPressure();
  if (!record) return;
  if (record.events.some((event) => remove(eventThread(event)))) {
    // Removing a thread is an actual purge, not a withdrawal. The old
    // timeline can no longer be replayed as though those offers never arrived.
    await set(PRESSURE_KEY, null);
  }
}

export function evictOldestIfOverCap<T extends { receivedAt: number }>(entries: T[]): T[] {
  if (entries.length <= PENDING_SIGNAL_CAP) return entries;
  // Keep the newest PENDING_SIGNAL_CAP entries by receivedAt — evicts oldest
  // TARGETS (one entry == one target id), per AC-ORDER-2.
  return [...entries].sort((a, b) => a.receivedAt - b.receivedAt).slice(entries.length - PENDING_SIGNAL_CAP);
}

/**
 * Contribution identity is `(rumorId, author)`: a forged byte-identical copy of a rumor under another
 * sender is a different contribution (it shares the rumor id but not the author), so no store below may
 * match on the rumor id alone. `undefined` (an entry written before the field existed) matches any author.
 */
export function sameAuthor(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return true;
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Returns true iff signal `a` beats signal `b` under the reconciliation
 * ordering: higher rev always wins; at equal rev, delete beats edit
 * (safety — never leave visible a message the author tried to retract);
 * edit-vs-edit at equal rev is broken by the lexicographically higher
 * replacement rumor id (D15, content-independent so all recipients
 * converge); delete-vs-delete at equal rev has no real ordering need
 * (either is a correct "tombstoned" outcome) so the candidate simply wins,
 * keeping the freshest arrival.
 */
export function signalBeats(
  a: { kind: 'delete' | 'edit'; rev: number; rumorId: string },
  b: { kind: 'delete' | 'edit'; rev: number; rumorId: string },
): boolean {
  if (a.rev !== b.rev) return a.rev > b.rev;
  if (a.kind === b.kind) {
    if (a.kind === 'delete') return true;
    return a.rumorId > b.rumorId;
  }
  return a.kind === 'delete';
}

/**
 * A DM thread's flattened `threadKey` is always `dm:<peerHexLower>`
 * (`groupIdFor`); a group thread's is the raw MLS groupId, which never
 * legitimately collides with that prefix — the same assumption
 * `chatPersistence.ts` (`loadMessages`) and `purgeStrangerDmThreads` already
 * rely on. Used to scope the whole announcement-immutability gate to group
 * threads only, mirroring S7's `isGroupContext` UI carve-out: a DM has no
 * admin concept and no shared announcement history, so a DM's own
 * announcement-shaped message keeps its pre-S8 own-author rule untouched.
 */
export function isGroupThreadKey(threadKey: string): boolean {
  return !threadKey.startsWith('dm:');
}
