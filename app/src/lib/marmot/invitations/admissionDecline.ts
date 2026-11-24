import type { CleanupDispositionReport, CurrentIssuanceReport, DeclineCandidate, IssuedDelivery, MarmotClient, MarmotClientEvents, MarmotGroup } from '@941design/marmot';
import type { ClientJobQueue } from '../client';
import type { AdmissionDeclineReceiptStore, CandidateMarkerIdentity, DeclineMarkerStore, ExactDeclineMarkerStore } from '../pendingDirectInviteStorage';
import type { GroupOpQueue } from '../send';
import { declinePublicationCandidateId } from '../publicationRefs';
import type { createDeclinePublication } from './declinePublication';

const DEFAULT_RETRY_DELAYS_MS = [30_000, 120_000, 600_000] as const;
const MARKER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

interface AdmissionDeclineDeps {
  invitations: Pick<MarmotClient['invitations'], 'deliveries' | 'declineCandidates' | 'cleanupDisposition' | 'currentIssuance'>;
  store: ExactDeclineMarkerStore & Pick<DeclineMarkerStore, 'get'> & Pick<AdmissionDeclineReceiptStore, 'hasCleanupRefusal' | 'recordCleanupRefusal'>;
  queue: Pick<GroupOpQueue, 'runCommit'>;
  getGroup: (groupId: string) => Promise<MarmotGroup | undefined>;
  enqueue: ClientJobQueue['enqueue'];
  assertLease: () => void;
  isGroupPurging?: (groupId: string) => boolean;
  publication: ReturnType<typeof createDeclinePublication>;
  onError?: (error: unknown) => void;
  retryDelaysMs?: readonly number[];
}

interface AdmissionDecline {
  onWelcomeRecorded(delivery: IssuedDelivery): void;
  onDeclineCandidate(candidate: DeclineCandidate): void;
  onCleanupDisposition(report: CleanupDispositionReport): void;
  onPublication(event: MarmotClientEvents['publication']): void;
  startupRetry(): void;
  /** Reconcile immediately from outside a Marmot callback. */
  retryDeclined(): Promise<void>;
  /** Wait for work that has already started. The caller owns the client queue. */
  idle(): Promise<void>;
  forgetGroup(groupId: string): void;
  dispose(): void;
}

function confirmed(report: CleanupDispositionReport): report is CleanupDispositionReport & { commitDigest: string } {
  return !report.lastKnown && !!report.commitDigest &&
    (report.disposition === 'removed-revisable' || report.disposition === 'removed-settled');
}

function occupancyEnded(report: CleanupDispositionReport): boolean {
  return !report.lastKnown && report.disposition === 'absent' && report.cause === 'occupancy-ended';
}

function candidateKey({ groupId, candidateId }: Pick<DeclineCandidate, 'groupId' | 'candidateId'>): string {
  return JSON.stringify([groupId, candidateId]);
}

interface NoticeRetry {
  nextDelay: number;
  timer?: ReturnType<typeof setTimeout>;
}

function unknownReference(error: unknown): boolean {
  const failure = error as { code?: string; details?: { reason?: string } } | undefined;
  return failure?.code === 'invalid-options' && failure.details?.reason === 'unknown-reference';
}

function terminalRemoval(error: unknown): boolean {
  const failure = error as { code?: string; details?: { reason?: string } } | undefined;
  return failure?.code === 'not-a-member' || unknownReference(error) ||
    (failure?.code === 'invalid-options' && ['not-admin', 'self'].includes(failure.details?.reason ?? ''));
}

export function createAdmissionDecline(deps: AdmissionDeclineDeps): AdmissionDecline {
  const { invitations, store, queue, getGroup, enqueue, assertLease, publication } = deps;
  const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const candidates = new Map<string, DeclineCandidate>();
  let disposed = false;
  const groupCancellation = new Map<string, AbortController>();
  const noticeRetries = new Map<string, NoticeRetry>();
  const reportedAttempts = new Map<string, string>();
  const active = new Set<Promise<void>>();
  const groupJobs = new Map<string, Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let nextExpiry = Infinity;
  let retry = 0;

  function assertActive(signal?: AbortSignal): void {
    if (disposed || signal?.aborted) throw new Error('Admission decline work cancelled');
    assertLease();
  }

  function reportError(error: unknown): void {
    if (disposed) return;
    try {
      if (deps.onError) deps.onError(error);
      else console.error('[marmot/invitations] admission decline', error);
    } catch {
      // The error sink cannot interrupt a page walk or future reconciliation.
    }
  }

  function track(job: Promise<void>): Promise<void> {
    const tracked = job.catch(reportError).finally(() => { active.delete(tracked); });
    active.add(tracked);
    return tracked;
  }

  function schedule(work: () => Promise<void>, groupId?: string): void {
    if (!disposed) enqueue(async () => {
      if (!disposed) await track(work());
    }, groupId);
  }

  function scheduleRetry(): void {
    if (disposed || timer !== undefined || delays.length === 0) return;
    const delay = delays[retry];
    retry = Math.min(retry + 1, delays.length - 1);
    timer = setTimeout(() => {
      timer = undefined;
      schedule(scan);
    }, delay);
  }

  function resetRetry(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    retry = 0;
  }

  function scheduleMarkerExpiry(deadline: number): void {
    if (disposed || deadline >= nextExpiry) return;
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    nextExpiry = deadline;
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      nextExpiry = Infinity;
      schedule(sweepExpiredMarkers);
    }, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, deadline - Date.now())));
  }

  async function reconcileMarkerExpiry(
    marker: CandidateMarkerIdentity,
    declinedAt: number,
  ): Promise<void> {
    const deadline = declinedAt + MARKER_MAX_AGE_MS;
    if (deadline > Date.now()) scheduleMarkerExpiry(deadline);
    else if (await store.retireCandidateMarker(marker)) reportError(new Error('Declined invitation marker expired'));
  }

  async function sweepExpiredMarkers(): Promise<void> {
    try {
      assertActive();
      for (const marker of await store.listDeclinedCandidateMarkers()) {
        assertActive();
        if (!deps.isGroupPurging?.(marker.groupId)) await reconcileMarkerExpiry(marker, marker.declinedAt);
      }
    } catch (error) {
      reportError(error);
      scheduleRetry();
    }
  }

  function clearNoticeRetry(key: string): void {
    const pending = noticeRetries.get(key);
    if (pending?.timer !== undefined) clearTimeout(pending.timer);
    noticeRetries.delete(key);
  }

  function scheduleNoticeRetry(candidate: DeclineCandidate, signal: AbortSignal): void {
    const key = candidateKey(candidate);
    const stillActive = () => {
      try {
        assertActive(signal);
        return !deps.isGroupPurging?.(candidate.groupId);
      } catch {
        return false;
      }
    };
    if (!delays.length || !stillActive()) {
      clearNoticeRetry(key);
      return;
    }
    const pending = noticeRetries.get(key) ?? { nextDelay: 0 };
    if (pending.timer !== undefined) return;
    const delay = delays[pending.nextDelay];
    pending.nextDelay = Math.min(pending.nextDelay + 1, delays.length - 1);
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      if (!stillActive()) {
        clearNoticeRetry(key);
        return;
      }
      schedule(async () => {
        if (noticeRetries.get(key) === pending) void reconcile(candidates.get(key) ?? candidate);
      }, candidate.groupId);
    }, delay);
    noticeRetries.set(key, pending);
  }

  async function read(candidate: DeclineCandidate, signal: AbortSignal): Promise<CleanupDispositionReport> {
    assertActive(signal);
    const result = await invitations.cleanupDisposition(candidate.cleanupRef);
    if (result.groupId !== candidate.groupId || result.candidateId !== candidate.candidateId) {
      throw new Error('Cleanup disposition does not match its candidate');
    }
    return result;
  }

  async function sendNotice(group: MarmotGroup, candidate: DeclineCandidate, signal: AbortSignal): Promise<CleanupDispositionReport> {
    const disposition = await queue.runCommit(group, () => read(candidate, signal), { signal });
    if (!confirmed(disposition)) return disposition;

    const published = await publication.publish(group, candidate, disposition.commitDigest, () => assertActive(signal));
    const current = await read(candidate, signal);
    if (confirmed(current)) {
      assertActive(signal);
      if (!published || current.commitDigest !== disposition.commitDigest) scheduleRetry();
      else if (current.disposition === 'removed-settled') await store.retireCandidateMarker(candidate);
    }
    return current;
  }

  async function retireEnded(candidate: DeclineCandidate, report: CleanupDispositionReport, signal: AbortSignal): Promise<boolean> {
    const attempt = report.attempt;
    const ended = !confirmed(report) && attempt?.status === 'ended';
    if (!ended && !occupancyEnded(report)) return false;

    await retireMarker(candidate, signal, !ended);
    const key = candidateKey(candidate);
    if (ended && reportedAttempts.get(key) !== attempt.intentId) {
      reportedAttempts.set(key, attempt.intentId);
      reportError(new Error(`Decline cleanup ended: ${attempt.reason ?? 'unknown reason'}`));
    }
    return true;
  }

  async function retireMarker(candidate: DeclineCandidate, signal: AbortSignal, preserveLineage = false): Promise<void> {
    await publication.stop(candidate, () => getGroup(candidate.groupId), () => assertActive(signal));
    assertActive(signal);
    if (preserveLineage) await store.endCandidateOccupancy(candidate);
    else await store.retireCandidateMarker(candidate);
  }

  function reconcile(candidate: DeclineCandidate): Promise<void> {
    if (disposed || candidate.status !== 'actionable' || deps.isGroupPurging?.(candidate.groupId)) return Promise.resolve();
    let controller = groupCancellation.get(candidate.groupId);
    if (!controller) {
      controller = new AbortController();
      groupCancellation.set(candidate.groupId, controller);
    }
    const { signal } = controller;
    const key = candidateKey(candidate);
    const previous = candidates.get(key);
    if (!previous || previous.rev <= candidate.rev) candidates.set(key, candidate);

    // One group's sync or publication must not stop discovery or other groups.
    const prior = groupJobs.get(candidate.groupId) ?? Promise.resolve();
    const job = track(prior.then(async () => {
      if (!disposed && !signal.aborted) await reconcileCandidate(candidates.get(key) ?? candidate, signal);
    })).finally(() => {
      if (groupJobs.get(candidate.groupId) === job) groupJobs.delete(candidate.groupId);
    });
    groupJobs.set(candidate.groupId, job);
    return job;
  }

  async function reconcileCandidate(candidate: DeclineCandidate, signal: AbortSignal): Promise<void> {
    const key = candidateKey(candidate);
    let retryNotice = noticeRetries.has(key);
    try {
      let disposition = await read(candidate, signal);
      assertActive(signal);
      retryNotice = confirmed(disposition);
      if (retryNotice) {
        if (noticeRetries.get(key)?.timer !== undefined) return;
      } else {
        clearNoticeRetry(key);
      }
      const declinedAt = await store.markCandidateDeclined(candidate);
      assertActive(signal);
      if (declinedAt !== undefined) {
        await reconcileMarkerExpiry(candidate, declinedAt);
        assertActive(signal);
      }
      if (await retireEnded(candidate, disposition, signal)) return;
      if (disposition.lastKnown) return;
      if (disposition.disposition === 'pending') {
        scheduleRetry();
        return;
      }
      if (disposition.disposition !== 'eligible' && !retryNotice) return;
      if (disposition.disposition === 'eligible' && await store.hasCleanupRefusal(candidate.groupId, candidate.candidateId)) {
        assertActive(signal);
        await retireMarker(candidate, signal);
        return;
      }
      const group = await getGroup(candidate.groupId);
      assertActive(signal);
      if (!group) {
        if (retryNotice) scheduleNoticeRetry(candidate, signal);
        else scheduleRetry();
        return;
      }

      if (group.id !== candidate.groupId) throw new Error('Cleanup group does not match its candidate');
      if (disposition.disposition === 'eligible') {
        disposition = await queue.runCommit(group, async () => {
          // Eligibility after sync proves this admission is present. A roster
          // row with the same KeyPackage ref can still describe a different Add.
          const current = await read(candidate, signal);
          if (current.lastKnown || current.disposition !== 'eligible' || current.attempt?.status === 'ended') return current;
          assertActive(signal);
          await group.removeAdmission(candidate.cleanupRef);
          return read(candidate, signal);
        }, { signal });
      }
      if (confirmed(disposition)) {
        retryNotice = true;
        disposition = await sendNotice(group, candidate, signal);
        assertActive(signal);
      }
      if (await retireEnded(candidate, disposition, signal)) return;
      if (signal.aborted) return;
      clearNoticeRetry(key);
      if (!disposition.lastKnown && (disposition.disposition === 'pending' || disposition.disposition === 'eligible')) {
        scheduleRetry();
      }
    } catch (error) {
      if (signal.aborted) return;
      reportError(error);
      if (!retryNotice && terminalRemoval(error)) {
        try {
          assertActive(signal);
          await store.recordCleanupRefusal(candidate.groupId, candidate.candidateId);
          assertActive(signal);
          await retireMarker(candidate, signal);
        } catch (retirementError) {
          reportError(retirementError);
          scheduleRetry();
        }
        return;
      }
      if (retryNotice) {
        if (unknownReference(error)) clearNoticeRetry(key);
        else scheduleNoticeRetry(candidate, signal);
      } else {
        scheduleRetry();
      }
    }
  }

  async function readIssuance(
    groupId: string, operationId: string, inviteeRef: string, reports?: Map<string, CurrentIssuanceReport>,
  ): Promise<CurrentIssuanceReport> {
    const key = JSON.stringify([groupId, operationId, inviteeRef]);
    const cached = reports?.get(key);
    if (cached) return cached;
    const selection = await invitations.currentIssuance({ groupId, operationId, inviteeRef });
    reports?.set(key, selection);
    if (selection.status === 'unresolved' && selection.cause === 'lineage-gap' && !selection.lastKnown) scheduleRetry();
    return selection;
  }

  async function reconcileDelivery(delivery: IssuedDelivery, reports?: Map<string, CurrentIssuanceReport>): Promise<boolean> {
    const { groupId, operationId, inviteeRef, recipient, candidateId } = delivery;
    assertActive();
    if (deps.isGroupPurging?.(groupId)) return false;
    if (!operationId) return store.bindRecordedDelivery(delivery);

    const selection = await readIssuance(groupId, operationId, inviteeRef, reports);
    let previousSelection: CurrentIssuanceReport | undefined;
    if (!selection.lastKnown && selection.status === 'current' &&
        selection.occupancy === 'occupying' && selection.candidateId === candidateId) {
      assertActive();
      const marker = await store.get(groupId, recipient);
      if (marker?.operationId && marker.operationId !== operationId) {
        assertActive();
        previousSelection = await readIssuance(groupId, marker.operationId, marker.inviteeRef, reports);
      }
    }
    assertActive();
    if (deps.isGroupPurging?.(groupId)) return false;
    const changed = await store.bindRecordedDelivery(delivery, selection, previousSelection);
    return changed || (!reports && !selection.lastKnown && selection.status === 'current' && selection.candidateId !== candidateId);
  }

  async function recoverDeliveries(): Promise<void> {
    assertActive();
    const [expected, inviteOperations] = await Promise.all([
      store.listExpectedCandidateIds(),
      store.listInviteOperationRefs(),
    ]);
    const cursors = new Set<string>();
    const reports = new Map<string, CurrentIssuanceReport>();
    let after: string | undefined;
    while (expected.size > 0 || inviteOperations.size > 0) {
      assertActive();
      const page = await invitations.deliveries(after === undefined ? undefined : { after });
      for (const delivery of page.deliveries) {
        assertActive();
        if ((expected.has(delivery.candidateId) || (delivery.operationRef && inviteOperations.has(delivery.operationRef))) &&
            await reconcileDelivery(delivery, reports)) {
          expected.delete(delivery.candidateId);
        }
      }
      if (page.complete || (inviteOperations.size === 0 && expected.size === 0)) return;
      if (!page.next || cursors.has(page.next)) throw new Error('Issued delivery scan did not advance');
      cursors.add(page.next);
      after = page.next;
    }
  }

  async function scan(): Promise<void> {
    await sweepExpiredMarkers();
    try {
      await recoverDeliveries();
    } catch (error) {
      reportError(error);
      scheduleRetry();
    }
    const cursors = new Set<string>();
    let after: string | undefined;
    try {
      do {
        assertActive();
        const page = await invitations.declineCandidates(after === undefined ? undefined : { after });
        for (const candidate of page.candidates) {
          assertActive();
          void reconcile(candidate);
        }
        if (page.complete) return;
        if (!page.next || cursors.has(page.next)) throw new Error('Decline candidate scan did not advance');
        cursors.add(page.next);
        after = page.next;
      } while (true);
    } catch (error) {
      reportError(error);
      scheduleRetry();
    }
  }

  async function idle(): Promise<void> {
    while (active.size > 0) await Promise.all(active);
  }

  return {
    onWelcomeRecorded(delivery) {
      schedule(async () => {
        try {
          if (!await reconcileDelivery(delivery)) return;
          const candidate = candidates.get(candidateKey(delivery));
          if (candidate) void reconcile(candidate);
          else await scan();
        } catch (error) {
          reportError(error);
          scheduleRetry();
        }
      }, delivery.groupId);
    },
    onDeclineCandidate(candidate) {
      if (candidate.status === 'actionable') schedule(async () => {
        const previous = candidates.get(candidateKey(candidate));
        if (!previous || previous.rev < candidate.rev) retry = 0;
        void reconcile(candidate);
      }, candidate.groupId);
    },
    onCleanupDisposition(event) {
      schedule(async () => {
        // Emitted reports may be stale by the time the job starts.
        const candidate = candidates.get(candidateKey(event));
        if (candidate) void reconcile(candidate);
        else await scan();
      }, event.groupId);
    },
    onPublication(event) {
      const candidateId = event.operationRef && declinePublicationCandidateId(event.operationRef);
      if (!candidateId || event.outcome === 'held' ||
          event.outcome === 'relay-accepted') return;
      schedule(async () => {
        if (event.outcome === 'failed' || event.outcome === 'revoked') {
          scheduleRetry();
          return;
        }
        const candidate = candidates.get(candidateKey({ groupId: event.groupId, candidateId }));
        if (candidate) {
          clearNoticeRetry(candidateKey(candidate));
          void reconcile(candidate);
        } else await scan();
      }, event.groupId);
    },
    startupRetry() {
      schedule(async () => {
        resetRetry();
        await scan();
      });
    },
    async retryDeclined() {
      if (disposed) return;
      resetRetry();
      await track(scan());
      await idle();
    },
    idle,
    forgetGroup(groupId) {
      groupCancellation.get(groupId)?.abort();
      groupCancellation.delete(groupId);
      for (const [key, candidate] of candidates) {
        if (candidate.groupId !== groupId) continue;
        clearNoticeRetry(key);
        reportedAttempts.delete(key);
        candidates.delete(key);
      }
    },
    dispose() {
      disposed = true;
      for (const controller of groupCancellation.values()) controller.abort();
      groupCancellation.clear();
      for (const key of noticeRetries.keys()) clearNoticeRetry(key);
      resetRetry();
      if (expiryTimer !== undefined) clearTimeout(expiryTimer);
      candidates.clear();
      reportedAttempts.clear();
    },
  };
}
