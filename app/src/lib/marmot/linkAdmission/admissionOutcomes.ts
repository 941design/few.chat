/**
 * Admission outcomes (module `admission-outcomes`; AC-ADM-1..6, 10, 11 and the end state of AC-ADM-9).
 *
 * What happens to a pending join request once an admin acts on it, or once the requester is seen in the group, on every
 * admin. The composition root builds ONE per session and hands it the session's own ports. Everything here follows the
 * lock order of architecture note N-S11: a tombstone is written FIRST, and every consume or hide of pending rows runs
 * under the join-request acceptance per-group lock (`runExclusive`), never awaiting the S10 inbound chain from inside it.
 *
 * Badge accounting. The join-request badge counts VISIBLE rows. A row is hidden while an approval tombstone matches it
 * (AC-ADM-3: the row stays in storage so a restore is possible). Hiding decrements the badge once, restoring increments it
 * once, and a consume of a hidden row decrements nothing. A row that is stored already hidden (an approval tombstone existed
 * before the request arrived, VQ-S3-017) never rang, which `noteStoredHidden` records for this session. After a restart the
 * badge is rebuilt from the visible rows only, so a hidden row is uncounted there too: `seedUncounted` records those rows at
 * session start, and within a session ONLY the `uncounted` set decides whether a consume lowers the badge (never a tombstone
 * lookup, which can lapse or be evicted independently of the row).
 *
 * Restorable or settled. An approved row may stay stored-but-hidden ONLY while it is restorable: a confirmation timer is
 * armed for its (groupId, nonce, requester) triple in this session (`isRestorable`). Otherwise it is settled: never visible
 * again and never counted. A hidden row lives as long as the pending-request TTL while its tombstone lives at most ~3 days,
 * so a settled row must not wait for the tombstone to lapse (it would resurface as pending, AC-ADM-11): the acceptance core
 * refuses to store a request on a non-restorable approval, and `pruneSettled` (the service's `onPrune` hook) deletes every
 * hidden row that no armed timer can restore, which also covers rows left hidden by a restart (timers are session-only).
 * A handover-carried approval is the vouching one: it cancels the timer of its triple and marks the triple
 * handover-confirmed for the session, so no direct approval can arm it again (AC-ADM-11).
 *
 *   - `onApprovalRecorded`: an approval tombstone was stored from an admin-channel message. Hides the rows (badge down);
 *     when the requester already holds a leaf the rows are consumed; otherwise a direct `request-resolved approved` arms
 *     the confirmation timer: if the requester is still no member `APPROVAL_CONFIRM_TIMEOUT_MS` after the receiver's own
 *     ingest, the approval tombstone is dropped and the rows are shown again (AC-ADM-3). A handover-carried approval arms
 *     no timer and cancels an armed one: its row is settled for good (AC-ADM-11).
 *   - Approver recovery (AC-ADM-3, option (a)): when the approving admin's Add is not (yet) in its own group state, the
 *     approver keeps its row hidden, not consumed, under the SAME confirmation timer as a receiver (`holdForAdd`) until
 *     `onMembersChanged` observes the Add. An Add that was accepted locally but is later lost (`own-change-lost`, a
 *     branch switch) re-arms the timer of every local approval, even one whose requester reads as a member at that instant (`onAddAtRisk`; the restore skips members); the row of
 *     such an approval is already consumed, so the timeout only drops the approval tombstone and a re-request shows.
 *   - `onMembersChanged` (AC-ADM-2): every pending row whose requester is now a member gets an approval tombstone, the
 *     provisional name-only member profile from the row's nickname, and is removed (badge down), with no admin-channel
 *     message needed. The timer of that requester is cancelled.
 *   - `consumeApproved` / `denyRequest`: the local approve and deny paths. `denyRequest` records the denial and sends
 *     `request-resolved denied` (the requester is told nothing). `announceApproved` sends `request-resolved approved`.
 *
 * Pure module: ports are injected and validated at construction; it logs nothing (failures go to `onError`).
 */
import type { PendingJoinRequest } from '../joinRequestStorage';
import { isStored, tombstoneExpiryBasis, type TombstoneStore } from './tombstoneStore';
import type { AdminMessage } from './adminChannel';

/** How long a receiving admin waits for the Add of an approved requester before it restores the row (AC-ADM-3). */
export const APPROVAL_CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;

interface ApprovalObservation {
  groupId: string;
  nonce: string;
  requester: string;
  origin: 'resolved' | 'handover';
  outcome: 'added' | 'merged' | 'unchanged' | 'evicted' | 'rejected' | 'expired';
}

interface RosterChange {
  groupId: string;
  previous: readonly string[] | undefined;
  current: readonly string[];
}

export interface AdmissionOutcomesDeps {
  /** The acceptance core's per-group lock (`joinRequestAcceptance.runExclusive`). Not reentrant. */
  runExclusive<T>(groupId: string, fn: () => Promise<T>): Promise<T>;
  /** `markAddObserved` / `listForHandover` persist and find the durable Add-observed evidence (N-S4); optional for narrow test doubles. */
  tombstones: Pick<TombstoneStore, 'add' | 'isApproved' | 'removeApproval'> & Partial<Pick<TombstoneStore, 'markAddObserved' | 'listForHandover' | 'isAddObserved'>>;
  requests: {
    loadAll(): Promise<readonly PendingJoinRequest[]>;
    remove(eventId: string): Promise<void>;
  };
  /** The link record of a nonce (for the tombstone prune basis); `undefined` when unknown. */
  linkOf(nonce: string): Promise<{ expiresAt: number } | undefined>;
  /** The join-request badge of a group (the root applies the active-view and deprecated-group guards). */
  badge: { increment(groupId: string): void; decrement(groupId: string): void };
  /** True when the account holds a leaf of the group in the live roster; false when the group is not held. */
  isMember(groupId: string, pubkey: string): boolean;
  /** Seeds the requester's provisional name-only member profile from the row's nickname (best effort). */
  seedProvisionalProfile(request: PendingJoinRequest): Promise<void>;
  /** The visible pending list of the group must be re-read. Synchronous, never awaited. */
  onRowsChanged(groupId: string): void;
  /** Sends on the admin channel (production: `linkAdmission.channel.send`). Outcomes are not inspected. */
  send(groupId: string, message: AdminMessage): Promise<unknown>;
  /** False once the session is disposed or the lease is lost: nothing is written after that. */
  allowed(): boolean;
  now(): number;
  /** Test seams. */
  confirmTimeoutMs?: number;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  onError(error: unknown): void;
}

interface AdmissionOutcomes {
  /** The rows of `rows` an approval tombstone does not hide. */
  filterVisible(rows: readonly PendingJoinRequest[]): Promise<PendingJoinRequest[]>;
  /**
   * Session start: records the rows an approval tombstone hides as uncounted (the badge is rebuilt from the visible rows).
   * Call once, before the session handles any event; consumers wait for it. Never rejects.
   */
  seedUncounted(rows?: readonly PendingJoinRequest[]): Promise<void>;
  /** The approval of the triple can still be restored in this session: a confirmation timer is armed for it. */
  isRestorable(groupId: string, nonce: string, requester: string): boolean;
  /**
   * Seam for S5's handover builder: the approval of the triple is final in this session. True only when no confirmation
   * timer is armed, the triple is not restoring, no local approval of it is still being recorded or held, and no local
   * approval of a non-member is waiting for its Add, AND the approval is evidenced: the requester holds a leaf now, the
   * tombstone arrived by handover in this session, or `addObserved` (the persisted flag of the tombstone: the Add was observed
   * once, so it survives the requester's removal and a restart). Without any of these (a restart before the Add was observed) a
   * stale approval whose Add was lost is not vouched for.
   * The handover MUST carry only approval tombstones for which this is true.
   */
  isSettledApproval(groupId: string, nonce: string, requester: string, addObserved?: boolean): boolean;
  /**
   * The `onPrune` hook: deletes every pending row this session knows is hidden (`uncounted`) by an approval that nothing can
   * restore (no armed timer, no approval in flight). Their badge is untouched. Runs under the group lock.
   */
  pruneSettled(): Promise<void>;
  /**
   * Local approve whose Add is not in the approver's own group state yet: keeps the row hidden under the confirmation
   * timer instead of consuming it. Resolves true when held (the caller must NOT consume), false when the row is to be
   * consumed as before (the requester is a member already, the approval was not recorded, or the triple is settled).
   */
  holdForAdd(request: PendingJoinRequest): Promise<boolean>;
  /**
   * An own change of the group was lost or its branch switched: every local approval whose requester holds no leaf gets the
   * confirmation timer, so its approval tombstone is dropped (and a held row shown again) unless the Add shows up.
   */
  onAddAtRisk(groupId: string): void;
  /** The acceptance core stored `request` hidden (an approval already existed): it never rang. */
  noteStoredHidden(request: PendingJoinRequest): void;
  /** Consume of one row by a caller that ALREADY holds the group lock (S10's inbound denial). */
  consumeRowLocked(request: PendingJoinRequest): Promise<void>;
  /** Consume of one row under the group lock (local deny and approve). */
  consumeRequest(request: PendingJoinRequest): Promise<void>;
  /** Local approve step 1: the approval tombstone first, then hide (badge down). Never throws. */
  recordApproval(request: PendingJoinRequest): Promise<void>;
  /** Local approve, after the Add was published AND accepted locally: tells the other admins. Never throws. */
  announceApproved(request: PendingJoinRequest): Promise<void>;
  /** Local deny: the denial tombstone first, then the row is removed, then the other admins are told. */
  denyRequest(request: PendingJoinRequest): Promise<void>;
  onApprovalRecorded(event: ApprovalObservation): Promise<void>;
  onMembersChanged(change: RosterChange): Promise<void>;
  /** Awaits every restore a fired confirmation timer started (tests and dispose). */
  settled(): Promise<void>;
  dispose(): void;
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createAdmissionOutcomes: required dependency "${name}" is missing`);
}

const keyOf = (groupId: string, nonce: string, requester: string) => `${groupId}\u0000${nonce}\u0000${requester}`;

export function createAdmissionOutcomes(deps: AdmissionOutcomesDeps): AdmissionOutcomes {
  if (!deps) throw new TypeError('createAdmissionOutcomes: dependencies are required');
  for (const [name, value] of [
    ['runExclusive', deps.runExclusive], ['tombstones.add', deps.tombstones?.add], ['tombstones.isApproved', deps.tombstones?.isApproved],
    ['tombstones.removeApproval', deps.tombstones?.removeApproval], ['requests.loadAll', deps.requests?.loadAll],
    ['requests.remove', deps.requests?.remove], ['linkOf', deps.linkOf], ['badge.increment', deps.badge?.increment],
    ['badge.decrement', deps.badge?.decrement], ['isMember', deps.isMember], ['seedProvisionalProfile', deps.seedProvisionalProfile],
    ['onRowsChanged', deps.onRowsChanged], ['send', deps.send], ['allowed', deps.allowed], ['now', deps.now], ['onError', deps.onError],
  ] as const) requireFn(value, name);
  const timeoutMs = deps.confirmTimeoutMs ?? APPROVAL_CONFIRM_TIMEOUT_MS;
  const timers = deps.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const { tombstones } = deps;

  /** Rows that do not count toward the badge right now (hidden by an approval). Session memory; see the module note. */
  const uncounted = new Set<string>();
  const confirmations = new Map<string, unknown>();
  /** Triples whose fired timer is still restoring: they stay restorable (not settled) until the restore left the lock. */
  const restoring = new Map<string, number>();
  /** Triples a handover vouched for in this session (timers are session-only, so is this): never restorable again. */
  const handoverConfirmed = new Set<string>();
  /** Triples this session approved locally and has not yet seen as members (for `onAddAtRisk`). */
  const approvedHere = new Map<string, { groupId: string; nonce: string; requester: string }>();
  /** Triples a local `recordApproval` started and neither `holdForAdd` nor `consumeRequest` has finished with: not settled. */
  const inFlight = new Map<string, number>();
  const restores = new Set<Promise<void>>();
  let seeding: Promise<void> = Promise.resolve();
  let disposed = false;

  const report = (error: unknown) => {
    try {
      deps.onError(error);
    } catch {
      /* diagnostics only */
    }
  };
  const changed = (groupId: string) => {
    try {
      deps.onRowsChanged(groupId);
    } catch (error) {
      report(error);
    }
  };
  const writable = () => !disposed && deps.allowed();
  const lower = (hex: string) => hex.toLowerCase();
  const matches = (row: PendingJoinRequest, groupId: string, nonce: string, requester: string) =>
    row.groupId === groupId && row.nonce === nonce && lower(row.pubkeyHex) === requester;

  const expiryOf = async (row: { nonce: string; receivedAt: number }): Promise<number> =>
    tombstoneExpiryBasis(await deps.linkOf(row.nonce), row.receivedAt);

  /** Not stored (cap, refusal, storage failure) is accepted degradation: reason code only, never retried. */
  const addTombstone = async (kind: 'approved' | 'denied', groupId: string, nonce: string, requester: string, expiresAt: number, addObserved = false) => {
    try {
      const result = await tombstones.add({ kind, groupId, nonce, requester, expiresAt, ...(kind === 'approved' && addObserved ? { addObserved: true } : {}) });
      if (!isStored(result)) report(new Error(`${kind} tombstone not stored (${result.outcome === 'rejected' ? result.reason : result.outcome})`));
      return result;
    } catch (error) {
      report(error);
      return undefined;
    }
  };

  /** Under the group lock: removes the row; the badge falls only when the row was counted. */
  const consumeLocked = async (row: PendingJoinRequest): Promise<void> => {
    await seeding;
    // The caller's row may be stale (another path consumed it first): re-read under the lock, and only the one that
    // actually finds the row removes it and lowers the badge.
    if (!(await deps.requests.loadAll()).some((current) => current.eventId === row.eventId)) return;
    await deps.requests.remove(row.eventId);
    // Only the session's own record decides: a tombstone lookup would also say "hidden" for a row whose tombstone is still
    // there but whose hide never reached the badge, and "visible" once the tombstone lapsed or was evicted.
    if (!uncounted.delete(row.eventId)) deps.badge.decrement(row.groupId);
    changed(row.groupId);
  };

  /** Under the group lock: the matching counted rows leave the badge (they stay in storage). */
  const hideLocked = async (groupId: string, nonce: string, requester: string): Promise<void> => {
    await seeding;
    const rows = (await deps.requests.loadAll()).filter((row) => matches(row, groupId, nonce, requester));
    for (const row of rows) {
      if (uncounted.has(row.eventId)) continue;
      uncounted.add(row.eventId);
      deps.badge.decrement(groupId);
    }
  };

  /** The approval's Add was observed once (durable): no timer may drop it, whichever redelivery arms one. */
  const addObservedBefore = async (groupId: string, nonce: string, requester: string): Promise<boolean> => {
    try {
      return (await tombstones.isAddObserved?.(groupId, nonce, requester)) === true;
    } catch (error) {
      report(error);
      return false;
    }
  };

  /** Persists "the Add of this approval was observed" on its tombstone (N-S4). Degradation only: a failure is reported, never thrown. */
  const persistAddObserved = async (groupId: string, nonce: string, requester: string): Promise<void> => {
    try {
      await tombstones.markAddObserved?.(groupId, nonce, requester);
    } catch (error) {
      report(error);
    }
  };

  /** The group's unflagged approval tombstones whose requester holds a leaf in `members`: their Add was just observed. */
  const persistObservedAdds = async (groupId: string, members: ReadonlySet<string>): Promise<void> => {
    if (!tombstones.listForHandover || !tombstones.markAddObserved) return;
    try {
      for (const t of await tombstones.listForHandover(groupId)) {
        if (t.kind === 'approved' && t.addObserved !== true && typeof t.requester === 'string' && members.has(t.requester)) {
          await tombstones.markAddObserved(groupId, t.nonce, t.requester);
        }
      }
    } catch (error) {
      report(error);
    }
  };

  const enterFlight = (key: string) => inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  const leaveFlight = (key: string) => {
    const left = (inFlight.get(key) ?? 1) - 1;
    if (left > 0) inFlight.set(key, left); else inFlight.delete(key);
  };

  const cancelConfirmation = (key: string) => {
    const handle = confirmations.get(key);
    if (handle === undefined) return;
    timers.clearTimeout(handle);
    confirmations.delete(key);
  };

  /** The confirmation window ran out: the requester is no member, so the approval is dropped and the rows are shown again. */
  const restore = async (groupId: string, nonce: string, requester: string): Promise<void> => {
    if (!writable()) return;
    const key = keyOf(groupId, nonce, requester);
    // A handover vouched for this approval: it stays, whatever a timer of the same triple says (AC-ADM-11).
    if (handoverConfirmed.has(key)) return;
    if (deps.isMember(groupId, requester)) return; // the Add arrived: the observed-Add path cleans up
    await deps.runExclusive(groupId, async () => {
      await seeding;
      if (!writable() || deps.isMember(groupId, requester) || handoverConfirmed.has(key)) return;
      if (await addObservedBefore(groupId, nonce, requester)) return; // the Add was observed once: the approval stays (AC-ADM-11)
      // Whether or not the tombstone is still there (the cap may have evicted it), the rows come back: only the ones the
      // badge does not count are counted now.
      await tombstones.removeApproval(groupId, nonce, requester);
      approvedHere.delete(key);
      const rows = (await deps.requests.loadAll()).filter((row) => matches(row, groupId, nonce, requester));
      for (const row of rows) if (uncounted.delete(row.eventId)) deps.badge.increment(groupId);
    });
    changed(groupId);
  };

  const armConfirmation = (groupId: string, nonce: string, requester: string) => {
    const key = keyOf(groupId, nonce, requester);
    if (handoverConfirmed.has(key)) return;
    cancelConfirmation(key);
    const handle = timers.setTimeout(() => {
      confirmations.delete(key);
      restoring.set(key, (restoring.get(key) ?? 0) + 1);
      const run = restore(groupId, nonce, requester).catch(report).finally(() => {
        const left = (restoring.get(key) ?? 1) - 1;
        if (left > 0) restoring.set(key, left); else restoring.delete(key);
        restores.delete(run);
      });
      restores.add(run);
    }, timeoutMs);
    (handle as { unref?: () => void } | undefined)?.unref?.();
    confirmations.set(key, handle);
  };

  /** Admission observed (or a member whose approval arrived): tombstone first, then hide and remove the rows, seed the profile. */
  const completeAdmission = async (rows: readonly PendingJoinRequest[]): Promise<void> => {
    for (const row of rows) {
      if (!writable()) return;
      const requester = lower(row.pubkeyHex);
      cancelConfirmation(keyOf(row.groupId, row.nonce, requester));
      approvedHere.delete(keyOf(row.groupId, row.nonce, requester));
      const added = await addTombstone('approved', row.groupId, row.nonce, requester, await expiryOf(row), true);
      try {
        await deps.runExclusive(row.groupId, async () => {
          if (added?.outcome === 'added') await hideLocked(row.groupId, row.nonce, requester);
          await consumeLocked(row);
        });
      } catch (error) {
        report(error);
      }
      try {
        await deps.seedProvisionalProfile(row);
      } catch (error) {
        report(error);
      }
    }
  };

  return {
    async filterVisible(rows) {
      const visible: PendingJoinRequest[] = [];
      // A row this session knows is hidden stays hidden although its tombstone lapsed (it is deleted by `pruneSettled`).
      for (const row of rows) if (!uncounted.has(row.eventId) && !(await tombstones.isApproved(row.groupId, row.nonce, lower(row.pubkeyHex)))) visible.push(row);
      return visible;
    },

    seedUncounted(rows) {
      const previous = seeding;
      seeding = (async () => {
        try {
          await previous;
          for (const row of rows ?? await deps.requests.loadAll()) {
            if (await tombstones.isApproved(row.groupId, row.nonce, lower(row.pubkeyHex))) uncounted.add(row.eventId);
          }
        } catch (error) {
          report(error);
        }
      })();
      return seeding;
    },

    isRestorable: (groupId, nonce, requester) => {
      const key = keyOf(groupId, nonce, lower(requester));
      return confirmations.has(key) || restoring.has(key);
    },

    isSettledApproval: (groupId, nonce, requester, addObserved) => {
      const who = lower(requester);
      const key = keyOf(groupId, nonce, who);
      if (confirmations.has(key) || restoring.has(key) || inFlight.has(key)) return false;
      if (approvedHere.has(key) && !deps.isMember(groupId, who)) return false;
      // Settled for a HANDOVER only on evidence from this session: the requester holds a leaf now (the Add was observed), or the
      // tombstone itself arrived by handover. Session memory: after a restart an approval whose Add was lost is not vouched for.
      return addObserved === true || handoverConfirmed.has(key) || deps.isMember(groupId, who);
    },

    async pruneSettled() {
      if (!writable()) return;
      await seeding;
      const settled = (row: PendingJoinRequest) => {
        const key = keyOf(row.groupId, row.nonce, lower(row.pubkeyHex));
        return !confirmations.has(key) && !restoring.has(key) && !inFlight.has(key);
      };
      // Only rows the session knows are hidden (`uncounted`; `seedUncounted` covers restart leftovers). A tombstone lookup
      // would also match a counted row whose hide is still pending behind a just-written tombstone, and prune it.
      const isHidden = (row: PendingJoinRequest) => uncounted.has(row.eventId);
      const groups = new Set<string>();
      for (const row of await deps.requests.loadAll()) if (settled(row) && isHidden(row)) groups.add(row.groupId);
      for (const groupId of groups) {
        try {
          await deps.runExclusive(groupId, async () => {
            await seeding;
            if (!writable()) return;
            // Re-read under the lock: a timer may have been armed, or the row consumed, since the scan.
            for (const row of await deps.requests.loadAll()) {
              if (row.groupId !== groupId || !settled(row) || !isHidden(row)) continue;
              await deps.requests.remove(row.eventId);
              uncounted.delete(row.eventId); // uncounted already: the badge is untouched
            }
          });
        } catch (error) {
          report(error);
        }
        changed(groupId);
      }
    },

    async holdForAdd(request) {
      if (!writable()) return false;
      const requester = lower(request.pubkeyHex);
      const key = keyOf(request.groupId, request.nonce, requester);
      if (deps.isMember(request.groupId, requester) || handoverConfirmed.has(key)) return false;
      // Held only when the approval is recorded: otherwise the row is a plain visible row and the consume is the right end.
      if (!(await tombstones.isApproved(request.groupId, request.nonce, requester))) return false;
      armConfirmation(request.groupId, request.nonce, requester);
      leaveFlight(key); // held: the timer now carries the triple. Otherwise the consume that follows leaves the flight.
      return true;
    },

    onAddAtRisk(groupId) {
      if (!writable()) return;
      for (const [key, approved] of [...approvedHere]) {
        if (approved.groupId !== groupId) continue;
        // Armed even when `isMember` reads true now: the Add may be the lost change. `restore` skips a member, and only
        // `onMembersChanged` (or a restore / denial) retires the entry.
        if (!confirmations.has(key)) armConfirmation(groupId, approved.nonce, approved.requester);
      }
    },

    noteStoredHidden(request) {
      uncounted.add(request.eventId);
    },

    consumeRowLocked: consumeLocked,

    consumeRequest: async (request) => {
      try {
        await deps.runExclusive(request.groupId, () => consumeLocked(request));
      } finally {
        leaveFlight(keyOf(request.groupId, request.nonce, lower(request.pubkeyHex)));
      }
    },

    async recordApproval(request) {
      const requester = lower(request.pubkeyHex);
      const key = keyOf(request.groupId, request.nonce, requester);
      enterFlight(key); // left by `holdForAdd` or `consumeRequest`, which the approval calls next
      approvedHere.set(key, { groupId: request.groupId, nonce: request.nonce, requester });
      const added = await addTombstone('approved', request.groupId, request.nonce, requester, await expiryOf(request));
      if (added?.outcome !== 'added') return;
      try {
        await deps.runExclusive(request.groupId, () => hideLocked(request.groupId, request.nonce, requester));
      } catch (error) {
        report(error);
      }
    },

    async announceApproved(request) {
      try {
        await deps.send(request.groupId, { type: 'request-resolved', groupId: request.groupId, nonce: request.nonce, requester: lower(request.pubkeyHex), outcome: 'approved' });
      } catch (error) {
        report(error);
      }
    },

    async denyRequest(request) {
      const requester = lower(request.pubkeyHex);
      approvedHere.delete(keyOf(request.groupId, request.nonce, requester));
      await addTombstone('denied', request.groupId, request.nonce, requester, await expiryOf(request));
      await deps.runExclusive(request.groupId, () => consumeLocked(request));
      try {
        await deps.send(request.groupId, { type: 'request-resolved', groupId: request.groupId, nonce: request.nonce, requester, outcome: 'denied' });
      } catch (error) {
        report(error);
      }
    },

    async onApprovalRecorded(event) {
      if (!writable()) return;
      const requester = lower(event.requester);
      const key = keyOf(event.groupId, event.nonce, requester);
      try {
        if (event.origin === 'handover') {
          // The handover vouches for the approval for good: whichever order the two approvals arrive in, no timer remains.
          cancelConfirmation(key);
          handoverConfirmed.add(key);
          await persistAddObserved(event.groupId, event.nonce, requester); // survives a restart (a handover tombstone counts as settled)
        }
        if (event.outcome === 'added') {
          await deps.runExclusive(event.groupId, () => hideLocked(event.groupId, event.nonce, requester));
        }
        if (deps.isMember(event.groupId, requester)) {
          await persistAddObserved(event.groupId, event.nonce, requester);
          cancelConfirmation(key);
          approvedHere.delete(key);
          // The requester holds a leaf: every row of theirs in this group goes, whichever link it arrived on (AC-ADM-2).
          const rows = (await deps.requests.loadAll()).filter((row) => row.groupId === event.groupId && lower(row.pubkeyHex) === requester);
          await completeAdmission(rows);
        } else if (event.origin === 'resolved' && !handoverConfirmed.has(key) && !(await addObservedBefore(event.groupId, event.nonce, requester)) && (event.outcome === 'added' || event.outcome === 'merged' || event.outcome === 'unchanged')) {
          // The timer is measured from THIS admin's own ingest of the approval, never from the sender's clock.
          armConfirmation(event.groupId, event.nonce, requester);
        }
      } finally {
        changed(event.groupId);
      }
    },

    async onMembersChanged(change) {
      if (!writable() || change.current.length === 0) return;
      const members = new Set(change.current.map(lower));
      await persistObservedAdds(change.groupId, members); // before the entries below are forgotten: the evidence must outlive the requester
      for (const [key, handle] of [...confirmations]) {
        const [groupId, , requester] = key.split('\u0000');
        if (groupId === change.groupId && members.has(requester)) {
          timers.clearTimeout(handle);
          confirmations.delete(key);
        }
      }
      for (const [key, approved] of [...approvedHere]) if (approved.groupId === change.groupId && members.has(approved.requester)) approvedHere.delete(key);
      const rows = (await deps.requests.loadAll()).filter((row) => row.groupId === change.groupId && members.has(lower(row.pubkeyHex)));
      if (rows.length > 0) await completeAdmission(rows);
    },

    async settled() {
      while (restores.size > 0) await Promise.all([...restores]);
    },

    dispose() {
      disposed = true;
      for (const handle of confirmations.values()) timers.clearTimeout(handle);
      confirmations.clear();
      approvedHere.clear();
      inFlight.clear();
    },
  };
}
