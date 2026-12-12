// @vitest-environment node
import 'fake-indexeddb/auto';
import { createMemoryHistoryBackend, type CleanupDispositionReport, type CurrentIssuancePair, type CurrentIssuanceReport, type DeclineCandidate, type DeclineCandidatePage, type IssuedDelivery, type IssuedDeliveryPage, type MarmotGroup, type PublicationOutcome } from '@941design/marmot';
import { createMemoryStorage } from '@941design/marmot/storage/memory';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { bootstrapAccountClient, type AccountClient } from '@/src/lib/marmot/client/createClient';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createGroupOpQueue } from '@/src/lib/marmot/send/groupOpQueue';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdmissionDecline } from '@/src/lib/marmot/invitations/admissionDecline';
import { createDeclinePublication } from '@/src/lib/marmot/invitations/declinePublication';
import { createMarkerRecordingInviter } from '@/src/lib/marmot/invitations/declineDurability';
import { createKeyPackageInviter } from '@/src/lib/marmot/invitations/invite';
import { parseStructured } from '@/src/lib/marmot/parseStructured';
import { clearAllPendingDirectInvites, createSponsorDeclineMarkerStore } from '@/src/lib/marmot/pendingDirectInviteStorage';

const sponsor = 'a'.repeat(64);
const recipient = 'b'.repeat(64);
const groupId = 'group';
const candidate: DeclineCandidate = {
  groupId,
  recipient,
  candidateId: 'c'.repeat(64),
  inviteeRef: 'declined-invite',
  welcomeId: 'd'.repeat(64),
  status: 'actionable',
  basis: 'qualified',
  rev: 1,
  cleanupRef: 'cleanup-reference' as DeclineCandidate['cleanupRef'],
};
const notice = { type: 'invite_lifecycle', event: 'declined', pubkey: recipient, id: `${groupId}:${candidate.candidateId}` };
const store = createSponsorDeclineMarkerStore(sponsor);
const coordinators = new Set<ReturnType<typeof createAdmissionDecline>>();

function noticeSender(pubkey: string) {
  const tracker = createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } });
  return createGroupRumorSender({ ownPubkey: pubkey, tracker, guardApplicationPublications: true });
}

function publicationFixture(
  announce: (group: MarmotGroup, content: string) => Promise<unknown>,
  receipts = store,
): ReturnType<typeof createDeclinePublication> {
  return {
    async publish(group, candidate, digest, assertActive) {
      const { groupId, candidateId, recipient } = candidate;
      if (await receipts.getAnnouncementDigest(groupId, candidateId) === digest) return true;
      assertActive();
      await announce(group, JSON.stringify({ type: 'invite_lifecycle', event: 'declined', pubkey: recipient, id: `${groupId}:${candidateId}` }));
      assertActive();
      await receipts.recordAnnouncementDigest(groupId, candidateId, digest);
      return true;
    },
    stop: async () => undefined,
  };
}

function report(disposition: CleanupDispositionReport['disposition'], fields: Partial<CleanupDispositionReport> = {}): CleanupDispositionReport {
  const commitDigest = disposition.startsWith('removed-') ? 'confirmed-commit' : undefined;
  return { groupId, candidateId: candidate.candidateId, disposition, lastKnown: false, commitDigest, ...fields };
}

function setup(options: { retryDelaysMs?: readonly number[] } = {}) {
  let leaseHeld = true;
  let disposition = report('eligible');
  const jobs: Array<() => Promise<void>> = [];
  const cleanupDisposition = vi.fn(async (_ref: DeclineCandidate['cleanupRef']) => disposition);
  const declineCandidates = vi.fn(async (_options?: { after?: string }): Promise<DeclineCandidatePage> => ({
    candidates: [candidate], complete: true,
  }));
  const deliveries = vi.fn(async (_options?: { after?: string }): Promise<IssuedDeliveryPage> => ({ deliveries: [], complete: true }));
  const currentIssuance = vi.fn(async (pair: CurrentIssuancePair): Promise<CurrentIssuanceReport> =>
    ({ ...pair, status: 'none', cause: 'no-recorded-delivery', lastKnown: false }));
  const removeAdmission = vi.fn(async (_ref: DeclineCandidate['cleanupRef']) => {
    disposition = report('pending');
    return disposition;
  });
  const removeMember = vi.fn();
  const synced = vi.fn(async () => undefined);
  const group = { id: groupId, removeAdmission, removeMember, synced } as unknown as MarmotGroup;
  const getGroup = vi.fn(async (_groupId: string): Promise<MarmotGroup | undefined> => group);
  const announce = vi.fn(async (_group: MarmotGroup, _content: string) => undefined);
  const onError = vi.fn();
  const deps = {
    invitations: { cleanupDisposition, declineCandidates, deliveries, currentIssuance },
    store, getGroup, publication: publicationFixture(announce), onError, queue: createGroupOpQueue(), retryDelaysMs: options.retryDelaysMs ?? [],
    enqueue: (job: () => Promise<void>) => { jobs.push(job); },
    assertLease: () => { if (!leaseHeld) throw new Error('lease lost'); },
  };
  const coordinator = createAdmissionDecline(deps);
  coordinators.add(coordinator);
  return {
    coordinator, deps, getGroup, cleanupDisposition, declineCandidates, deliveries, currentIssuance, removeAdmission, removeMember, synced, announce, onError,
    setDisposition: (value: CleanupDispositionReport) => { disposition = value; },
    loseLease: () => { leaseHeld = false; },
    runNextJob: () => jobs.shift()!(),
    async drain(active = coordinator) {
      while (jobs.length) {
        await jobs.shift()!();
        await active.idle();
      }
    },
  };
}

beforeEach(async () => {
  await clearAllPendingDirectInvites();
});

afterEach(() => {
  for (const coordinator of coordinators) coordinator.dispose();
  coordinators.clear();
  vi.useRealTimers();
});

describe('admission decline cleanup', () => {
  it('recovers exactly the selected issuance across pages and rebinds when history rolls back', async () => {
    const h = setup();
    const pair = { groupId, inviteeRef: candidate.inviteeRef, operationId: 'sdk-root' };
    const operationRef = 'original-invite';
    const original: IssuedDelivery = {
      ...pair, recipient, operationRef, candidateId: 'original', welcomeId: 'old-welcome', issuance: 'initial', issuedAt: 2,
    };
    const replacement: IssuedDelivery = {
      ...original, candidateId: 'replacement', welcomeId: 'new-welcome', issuance: 'redrive', issuedAt: 1,
    };
    await store.prepareInviteOperation(groupId, recipient, { operationRef, invitedAt: 1 });
    h.declineCandidates.mockResolvedValue({ candidates: [], complete: true });
    h.deliveries.mockImplementation(async (options) => options?.after
      ? { deliveries: [original], complete: true }
      : { deliveries: [replacement], complete: false, next: 'second' });
    h.currentIssuance.mockResolvedValue({ ...pair, status: 'current', occupancy: 'occupying', candidateId: 'replacement', lastKnown: false });

    await h.coordinator.retryDeclined();
    expect(h.currentIssuance).toHaveBeenCalledExactlyOnceWith(pair);
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: 'replacement' });
    h.currentIssuance.mockClear();
    h.currentIssuance.mockResolvedValue({ ...pair, status: 'current', occupancy: 'occupying', candidateId: 'original', lastKnown: false });

    await h.coordinator.retryDeclined();
    expect(h.currentIssuance).toHaveBeenCalledExactlyOnceWith(pair);
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: 'original' });
  });

  it('restores a displaced operation after restart when the later Add leaves selected history', async () => {
    const h = setup();
    const predecessor: IssuedDelivery = {
      groupId, inviteeRef: candidate.inviteeRef, operationId: 'first-root', recipient, operationRef: 'first-invite',
      candidateId: 'first-candidate', welcomeId: 'first-welcome', issuance: 'initial', issuedAt: 1,
    };
    const later: IssuedDelivery = {
      ...predecessor, operationId: 'second-root', operationRef: 'second-invite',
      candidateId: 'second-candidate', welcomeId: 'second-welcome', issuedAt: 2,
    };
    for (const delivery of [predecessor, later]) {
      await store.prepareInviteOperation(groupId, recipient, { operationRef: delivery.operationRef!, invitedAt: delivery.issuedAt });
      expect(await store.bindRecordedDelivery(delivery, {
        groupId, operationId: delivery.operationId!, inviteeRef: delivery.inviteeRef,
        status: 'current', occupancy: 'occupying', candidateId: delivery.candidateId, lastKnown: false,
      })).toBe(true);
    }
    h.coordinator.dispose();
    const restarted = createAdmissionDecline(h.deps);
    coordinators.add(restarted);
    h.declineCandidates.mockResolvedValue({ candidates: [], complete: true });
    h.deliveries.mockImplementation(async (options) => options?.after
      ? { deliveries: [later], complete: true }
      : { deliveries: [predecessor], complete: false, next: 'later' });
    let laterOnPath = true;
    h.currentIssuance.mockImplementation(async (pair) => pair.operationId === later.operationId && !laterOnPath
      ? { ...pair, status: 'none', cause: 'add-off-path', lastKnown: false }
      : { ...pair, status: 'current', occupancy: 'occupying', lastKnown: false,
        candidateId: pair.operationId === later.operationId ? later.candidateId : predecessor.candidateId });

    await restarted.retryDeclined();
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: later.candidateId });
    laterOnPath = false;
    await restarted.retryDeclined();
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: predecessor.candidateId, operationRef: predecessor.operationRef });
    expect(h.onError).not.toHaveBeenCalled();
  });

  it('recovers an exact provisional delivery from a later page before retiring its marker', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, {
      expectedCandidateId: candidate.candidateId,
    });
    const delivery = { groupId, recipient, inviteeRef: candidate.inviteeRef, welcomeId: candidate.welcomeId, issuedAt: 1 };
    h.deliveries
      .mockResolvedValueOnce({ deliveries: [{ ...delivery, candidateId: 'replacement' }], complete: false, next: 'page-2' })
      .mockResolvedValueOnce({ deliveries: [{ ...delivery, candidateId: candidate.candidateId }], complete: true });
    h.setDisposition(report('removed-settled'));
    h.announce.mockImplementationOnce(async () => {
      expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: candidate.candidateId, declined: true });
    });

    await h.coordinator.retryDeclined();

    expect(h.deliveries.mock.calls).toEqual([[undefined], [{ after: 'page-2' }]]);
    expect(h.announce).toHaveBeenCalledOnce();
    expect(await store.get(groupId, recipient)).toBeUndefined();
  });

  it('reports terminal failure and retires only a marker with exact delivery evidence', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, { candidateId: candidate.candidateId });
    const failure = Object.assign(new Error('Sponsor lost admin role'), { code: 'invalid-options', details: { reason: 'not-admin' } });
    h.removeAdmission.mockRejectedValueOnce(failure);

    await h.coordinator.retryDeclined();
    await h.coordinator.retryDeclined();
    const restarted = createAdmissionDecline(h.deps);
    coordinators.add(restarted);
    await restarted.retryDeclined();

    expect(h.onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(h.removeAdmission).toHaveBeenCalledOnce();
    expect(h.announce).not.toHaveBeenCalled();
    expect(await store.get(groupId, recipient)).toBeUndefined();
  });

  it('recovers an ended attempt without submitting a replacement cleanup', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, { candidateId: candidate.candidateId });
    h.setDisposition(report('eligible', {
      attempt: { intentId: 'ended-root', status: 'ended', reason: 'publish-refused' },
    }));

    await h.coordinator.retryDeclined();
    await h.coordinator.retryDeclined();

    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
    expect(await store.get(groupId, recipient)).toBeUndefined();
    expect(h.onError).toHaveBeenCalledExactlyOnceWith(new Error('Decline cleanup ended: publish-refused'));
  });

  it.each([false, true])('recovers a confirmed carrier and its withdrawal with terminal reconciliation first=%s', async (endBeforeCheckpoint) => {
    const publication = createDeclinePublication(noticeSender(sponsor), store);
    const assertActive = () => undefined;
    const send = vi.fn<MarmotGroup['send']>().mockResolvedValue(undefined);
    const publicationOutcomes = vi.fn<MarmotGroup['publicationOutcomes']>().mockResolvedValue([]);
    const acknowledgePublicationOutcomes = vi.fn<MarmotGroup['acknowledgePublicationOutcomes']>().mockResolvedValue(undefined);
    const ownMessageStatus = vi.fn<MarmotGroup['ownMessageStatus']>();
    const group = { id: groupId, send, publicationOutcomes, acknowledgePublicationOutcomes, ownMessageStatus, pendingIntents: async () => [] } as unknown as MarmotGroup;

    await publication.publish(group, candidate, 'cleanup-digest', assertActive);
    const prepared = await store.getNoticePublication(groupId, candidate.candidateId);
    expect(prepared).toBeDefined();
    if (!prepared) throw new Error('Expected durable notice preparation');
    const first = send.mock.calls[0][0];
    expect(first).toMatchObject({ type: 'application', requiresCleanup: candidate.cleanupRef, operationRef: prepared.operationRef });
    const carrier = { eventId: 'carrier', operationRef: prepared.operationRef, lastKnown: false, status: 'on-history' as const };
    publicationOutcomes.mockResolvedValueOnce([{
      intentId: 'intent', eventId: carrier.eventId, operationRef: prepared.operationRef, outcome: 'confirmed', handoffs: 1, at: 1,
    }]);
    ownMessageStatus.mockResolvedValueOnce(carrier);

    const restarted = createDeclinePublication(noticeSender(sponsor), store);
    if (endBeforeCheckpoint) await restarted.stop(candidate, async () => group, assertActive);
    expect(await restarted.publish(group, candidate, 'cleanup-digest', assertActive)).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(await store.getNoticePublication(groupId, candidate.candidateId)).toMatchObject({ eventId: 'carrier' });
    expect(acknowledgePublicationOutcomes).toHaveBeenCalledExactlyOnceWith(['intent']);

    ownMessageStatus.mockResolvedValueOnce({ ...carrier, status: 'withdrawn' });
    await restarted.publish(group, candidate, 'cleanup-digest', assertActive);
    const replacement = send.mock.calls[1][0];
    if (first.type !== 'application' || replacement.type !== 'application') throw new Error('Expected notices');
    expect(replacement.operationRef).not.toBe(first.operationRef);
    expect(replacement.rumor.id).not.toBe(first.rumor.id);
    expect(parseStructured(replacement.rumor.content)).toEqual(notice);
  });

  it('reconciles a previously observed decline when the matching delivery is recorded live', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, {
      expectedCandidateId: candidate.candidateId,
    });
    h.setDisposition(report('removed-settled'));
    h.coordinator.onDeclineCandidate(candidate);
    await h.drain();
    expect(await store.get(groupId, recipient)).toMatchObject({ expectedCandidateId: candidate.candidateId });

    h.coordinator.onWelcomeRecorded({
      groupId, recipient, candidateId: candidate.candidateId, inviteeRef: candidate.inviteeRef,
      welcomeId: candidate.welcomeId, issuedAt: 1,
    });
    await h.drain();

    expect(h.deliveries).not.toHaveBeenCalled();
    expect(h.announce).toHaveBeenCalledOnce();
    expect(await store.get(groupId, recipient)).toBeUndefined();
  });

  it('recovers one logical notice through offline restarts, failed submits and lost checkpoint writes', async () => {
    await fc.assert(fc.asyncProperty(fc.record({
      offline: fc.integer({ min: 0, max: 4 }),
      refusals: fc.integer({ min: 0, max: 4 }),
      duplicateEvents: fc.integer({ min: 0, max: 4 }),
      confirmDuringSync: fc.boolean(),
      loseCheckpoint: fc.boolean(),
      loseHandoffReply: fc.boolean(),
    }), async ({ offline, refusals, duplicateEvents, confirmDuringSync, loseCheckpoint, loseHandoffReply }) => {
      await clearAllPendingDirectInvites();
      const h = setup();
      await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, { candidateId: candidate.candidateId });
      let outcome: PublicationOutcome | undefined;
      let checkpointInterrupted = false;
      const receipts = { ...store, recordNoticePublication: vi.fn<typeof store.recordNoticePublication>(async (groupId, candidateId, record) => {
        if (loseCheckpoint && record.eventId && !checkpointInterrupted) {
          checkpointInterrupted = true;
          throw new Error('checkpoint interrupted');
        }
        await store.recordNoticePublication(groupId, candidateId, record);
      }) };
      const handoffs: string[] = [];
      const send = vi.fn<MarmotGroup['send']>(async (message) => {
        if (message.type !== 'application') throw new Error('Expected decline notice');
        expect(message.requiresCleanup).toBe(candidate.cleanupRef);
        expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: candidate.candidateId, declined: true });
        handoffs.push(message.rumor.content);
        if (loseHandoffReply && handoffs.length === 1) throw new Error('relay accepted; SDK reply lost');
        outcome = { intentId: 'intent', eventId: 'carrier', operationRef: message.operationRef, outcome: 'confirmed', handoffs: 1, at: 1 };
      });
      const ownMessageStatus: MarmotGroup['ownMessageStatus'] = async (eventId) => {
        expect(eventId).toBe('carrier');
        return { eventId, lastKnown: false, status: 'on-history' };
      };
      const group = Object.assign((await h.getGroup(groupId))!, {
        send, ownMessageStatus, pendingIntents: async () => [],
        publicationOutcomes: async () => outcome ? [outcome] : [],
        acknowledgePublicationOutcomes: async () => { outcome = undefined; },
      });
      const newSession = () => createAdmissionDecline({ ...h.deps, publication: createDeclinePublication(noticeSender(sponsor), receipts) });
      const restartAndScan = async () => {
        const session = newSession();
        try { await session.retryDeclined(); } finally { session.dispose(); }
      };
      h.getGroup.mockResolvedValue(undefined);
      for (let i = 0; i < offline; i++) await restartAndScan();
      expect(h.removeAdmission).not.toHaveBeenCalled();
      h.getGroup.mockResolvedValue(group);
      for (let i = 0; i < refusals; i++) {
        h.removeAdmission.mockRejectedValueOnce(new Error('not yet submitted'));
        await restartAndScan();
      }
      h.removeAdmission.mockImplementationOnce(async () => {
        h.setDisposition(report('pending'));
        throw new Error('submission reply lost');
      });
      await restartAndScan();
      await restartAndScan();
      expect(h.removeAdmission).toHaveBeenCalledTimes(refusals + 1);
      expect(send).not.toHaveBeenCalled();

      const confirmed = report('removed-settled');
      expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: candidate.candidateId, declined: true });
      if (confirmDuringSync) {
        h.setDisposition(report('eligible'));
        h.synced.mockImplementationOnce(async () => { h.setDisposition(confirmed); });
      } else {
        h.setDisposition(confirmed);
      }
      const active = newSession();
      try {
        for (let i = 0; i < duplicateEvents; i++) active.onDeclineCandidate(candidate);
        await h.drain(active);
      } finally { active.dispose(); }
      // Allow independent recovery of the handoff reply and the local checkpoint.
      for (let restart = 0; restart < 4; restart++) await restartAndScan();
      h.coordinator.dispose();

      expect(h.removeAdmission).toHaveBeenCalledTimes(refusals + 1);
      expect(handoffs.map(parseStructured)).toEqual(loseHandoffReply ? [notice, notice] : [notice]);
      expect(checkpointInterrupted).toBe(loseCheckpoint);
      expect(await store.getNoticePublication(groupId, candidate.candidateId)).toMatchObject({ eventId: 'carrier' });
      expect(await store.get(groupId, recipient)).toBeUndefined();
    }), { seed: 190605, numRuns: 200 });
  }, 30_000);

  it('pages even through an empty page, ignores ambiguity, and recovers a verified legacy candidate', async () => {
    const h = setup();
    const ambiguous: DeclineCandidate = { ...candidate, status: 'ambiguous', candidateId: 'ambiguous' };
    await store.record(groupId, recipient, 'newer-invite');
    h.declineCandidates
      .mockResolvedValueOnce({ candidates: [ambiguous], complete: false, next: 'one' })
      .mockResolvedValueOnce({ candidates: [], complete: false, next: 'two' })
      .mockResolvedValueOnce({ candidates: [{ ...candidate, basis: 'legacy' }], complete: true });

    h.coordinator.startupRetry();
    expect(h.declineCandidates).not.toHaveBeenCalled();
    await h.drain();

    expect(h.declineCandidates.mock.calls).toEqual([[undefined], [{ after: 'one' }], [{ after: 'two' }]]);
    expect(h.removeAdmission).toHaveBeenCalledExactlyOnceWith(candidate.cleanupRef);
    expect(h.removeMember).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
    expect(await store.get(groupId, recipient)).toMatchObject({ inviteeRef: 'newer-invite', declined: false });
    expect(h.onError).not.toHaveBeenCalled();
  });

  it.each([
    report('pending'),
    report('insufficient-evidence', { cause: 'no-anchor' }),
    report('absent', { cause: 'occupancy-ended' }),
    report('eligible', { lastKnown: true }),
    report('removed-revisable', { lastKnown: true }),
  ])('does not remove or announce on $disposition (lastKnown=$lastKnown)', async (disposition) => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef);
    await store.markDeclined(groupId, candidate.inviteeRef);
    await store.setPhase(groupId, recipient, candidate.inviteeRef, 'removing');
    h.setDisposition(disposition);

    await h.coordinator.retryDeclined();

    expect(h.getGroup).not.toHaveBeenCalled();
    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
    expect(await store.get(groupId, recipient)).toMatchObject({ phase: 'removing' });
  });

  it.each(['add-off-path', 'occupancy-ended'] as const)('rereads disposition after sync for %s', async (cause) => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, { candidateId: candidate.candidateId });
    h.synced.mockImplementationOnce(async () => {
      h.setDisposition(report('absent', { cause }));
    });
    await h.coordinator.retryDeclined();
    expect(h.cleanupDisposition).toHaveBeenCalledTimes(2);
    expect(h.removeAdmission).not.toHaveBeenCalled();
    if (cause === 'occupancy-ended') expect(await store.get(groupId, recipient)).toBeUndefined();
    else expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: candidate.candidateId });
  });

  it('recovers a pending cleanup after quiet scans outlast the initial backoff', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup({ retryDelaysMs: [10, 20] });
    h.setDisposition(report('pending'));
    try {
      await h.coordinator.retryDeclined();
      for (const delay of [10, 20, 20]) {
        await vi.advanceTimersByTimeAsync(delay);
        await h.drain();
      }
      h.setDisposition(report('removed-settled'));
      await vi.advanceTimersByTimeAsync(20);
      await h.drain();
      expect(h.announce).toHaveBeenCalledOnce();
      expect(h.removeAdmission).not.toHaveBeenCalled();
    } finally {
      h.coordinator.dispose();
    }
  });

  it.each([false, true])('expires an exact marker after restart with an initial fence of %s', async (fencedAtDiscovery) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = setup();
    const start = Date.now();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, { candidateId: candidate.candidateId });
    h.setDisposition(report('insufficient-evidence', { cause: 'lineage-gap', lastKnown: fencedAtDiscovery }));
    await h.coordinator.retryDeclined();
    h.coordinator.dispose();
    const restarted = createAdmissionDecline(h.deps);
    coordinators.add(restarted);
    h.setDisposition(report('pending', { lastKnown: true }));
    await restarted.retryDeclined();

    const maxDelay = 2 ** 31 - 1;
    await vi.advanceTimersByTimeAsync(maxDelay);
    await h.drain(restarted);
    await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1000 - maxDelay - 1);
    expect(await store.get(groupId, recipient)).toMatchObject({ declinedAt: start });
    await vi.advanceTimersByTimeAsync(1);
    await h.drain(restarted);
    expect(await store.get(groupId, recipient)).toBeUndefined();
    expect(h.onError).toHaveBeenCalledExactlyOnceWith(new Error('Declined invitation marker expired'));
    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
  });

  it.each([false, true])('expires a displaced marker after restart (declined before displacement: %s)', async (declinedBefore) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = setup();
    const start = Date.now();
    const earlier = { ...candidate, operationRef: 'earlier', operationId: 'earlier-root', issuance: 'initial' as const, issuedAt: 1 };
    const later = { ...earlier, operationRef: 'later', operationId: 'later-root', candidateId: 'later-candidate' };
    const occupying = (delivery: typeof earlier): Extract<CurrentIssuanceReport, { status: 'current' }> => ({
      groupId, operationId: delivery.operationId, inviteeRef: delivery.inviteeRef,
      status: 'current', occupancy: 'occupying', candidateId: delivery.candidateId, lastKnown: false,
    });
    await store.prepareInviteOperation(groupId, recipient, { operationRef: earlier.operationRef, invitedAt: start });
    expect(await store.bindRecordedDelivery(earlier, occupying(earlier))).toBe(true);
    h.setDisposition(report('pending', { lastKnown: true }));
    if (declinedBefore) await h.coordinator.retryDeclined();
    await store.prepareInviteOperation(groupId, recipient, { operationRef: later.operationRef, invitedAt: start });
    expect(await store.bindRecordedDelivery(later, occupying(later))).toBe(true);
    if (!declinedBefore) await h.coordinator.retryDeclined();
    expect(await store.listDeclinedCandidateMarkers()).toMatchObject([{ candidateId: earlier.candidateId, declinedAt: start }]);

    h.coordinator.dispose();
    h.declineCandidates.mockResolvedValue({ candidates: [], complete: true });
    const restarted = createAdmissionDecline(h.deps);
    coordinators.add(restarted);
    vi.setSystemTime(start + 30 * 24 * 60 * 60 * 1000);
    await restarted.retryDeclined();
    expect(await store.listDeclinedCandidateMarkers()).toEqual([]);
    expect(await store.bindRecordedDelivery(earlier, occupying(earlier), { ...occupying(later), occupancy: 'ended' })).toBe(false);
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: later.candidateId, declined: false });
    expect(h.onError).toHaveBeenCalledExactlyOnceWith(new Error('Declined invitation marker expired'));
    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
  });

  it('recovers a recorded replacement at startup even when its predecessor expires first', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = setup();
    const start = Date.now();
    const pair = { groupId, inviteeRef: candidate.inviteeRef, operationId: 'common-root' };
    const earlier = { ...candidate, ...pair, operationRef: 'same-operation', issuance: 'initial' as const, issuedAt: 1 };
    const replacement = { ...earlier, candidateId: 'new-welcome', issuance: 'redrive' as const, issuedAt: 2 };
    const occupying = (candidateId: string): CurrentIssuanceReport =>
      ({ ...pair, candidateId, status: 'current', occupancy: 'occupying', lastKnown: false });
    await store.prepareInviteOperation(groupId, recipient, { operationRef: earlier.operationRef, invitedAt: start });
    expect(await store.bindRecordedDelivery(earlier, occupying(earlier.candidateId))).toBe(true);
    await store.markCandidateDeclined(earlier);
    h.coordinator.dispose();
    h.deliveries.mockResolvedValue({ deliveries: [earlier, replacement], complete: true });
    h.declineCandidates.mockResolvedValue({ candidates: [], complete: true });
    h.currentIssuance.mockResolvedValue(occupying(replacement.candidateId));

    const restarted = createAdmissionDecline(h.deps);
    coordinators.add(restarted);
    vi.setSystemTime(start + 30 * 24 * 60 * 60 * 1000);
    await restarted.retryDeclined();
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: replacement.candidateId, declined: false });
    expect(await store.listDeclinedCandidateMarkers()).toEqual([]);
    expect(h.onError).toHaveBeenCalledExactlyOnceWith(new Error('Declined invitation marker expired'));

    h.currentIssuance.mockResolvedValue(occupying(earlier.candidateId));
    await restarted.retryDeclined();
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: replacement.candidateId, issuanceUnavailable: true });
  });

  it.each([false, true])('starts the deadline for a never-bound issuance (replacement encountered first: %s)', async (replacementFirst) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = setup();
    const start = Date.now();
    const pair = { groupId, inviteeRef: candidate.inviteeRef, operationId: 'common-root' };
    const earlier = { ...candidate, ...pair, operationRef: 'same-operation', issuance: 'initial' as const, issuedAt: 1 };
    const replacement = { ...earlier, candidateId: 'new-welcome', issuance: 'redrive' as const, issuedAt: 2 };
    const occupying = (candidateId: string): CurrentIssuanceReport =>
      ({ ...pair, candidateId, status: 'current', occupancy: 'occupying', lastKnown: false });
    await store.prepareInviteOperation(groupId, recipient, { operationRef: earlier.operationRef, invitedAt: start });
    h.deliveries.mockImplementation(async (options) => options?.after
      ? { deliveries: [replacementFirst ? earlier : replacement], complete: true }
      : { deliveries: [replacementFirst ? replacement : earlier], complete: false, next: 'second' });
    h.setDisposition(report('pending', { lastKnown: true }));
    h.currentIssuance.mockResolvedValue(occupying(replacement.candidateId));
    await h.coordinator.retryDeclined();
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: replacement.candidateId, declined: false });
    expect(await store.listDeclinedCandidateMarkers()).toMatchObject([{ candidateId: earlier.candidateId, declinedAt: start }]);

    h.coordinator.dispose();
    h.currentIssuance.mockResolvedValue(occupying(earlier.candidateId));
    const restarted = createAdmissionDecline(h.deps);
    coordinators.add(restarted);
    vi.setSystemTime(start + 30 * 24 * 60 * 60 * 1000);
    await restarted.retryDeclined();
    expect(await store.listDeclinedCandidateMarkers()).toEqual([]);
    expect(await store.get(groupId, recipient)).toMatchObject({
      candidateId: replacement.candidateId, declined: false, issuanceUnavailable: true,
    });
    expect(h.onError).toHaveBeenCalledExactlyOnceWith(new Error('Declined invitation marker expired'));
    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
  });

  it('does not let an offline group block the next page and aborts its sync wait on dispose', async () => {
    const h = setup();
    const other = { ...candidate, groupId: 'other', candidateId: 'other', cleanupRef: 'other-reference' as DeclineCandidate['cleanupRef'] };
    const otherIdentity = { groupId: other.groupId, candidateId: other.candidateId };
    const otherRemove = vi.fn(async () => report('pending', otherIdentity));
    h.synced.mockImplementationOnce(() => new Promise(() => undefined));
    let finishPage!: (page: DeclineCandidatePage) => void;
    const finalPage = new Promise<DeclineCandidatePage>((resolve) => { finishPage = resolve; });
    h.declineCandidates
      .mockResolvedValueOnce({ candidates: [candidate], complete: false, next: 'next' })
      .mockReturnValueOnce(finalPage);
    h.cleanupDisposition.mockImplementation(async (ref) => ref === other.cleanupRef
      ? report('eligible', otherIdentity)
      : report('eligible'));
    const group = await h.getGroup(groupId);
    h.getGroup.mockImplementation(async (id) => id === groupId ? group : {
      id, synced: async () => undefined, removeAdmission: otherRemove,
    } as unknown as MarmotGroup);

    h.coordinator.startupRetry();
    const discoveryFinished = vi.fn();
    const discovery = h.runNextJob().then(discoveryFinished);
    await expect.poll(() => h.declineCandidates.mock.calls.length).toBe(2);
    expect(discoveryFinished).not.toHaveBeenCalled();
    finishPage({ candidates: [other], complete: true });
    await discovery;
    await expect.poll(() => otherRemove.mock.calls.length).toBe(1);
    expect(h.synced).toHaveBeenCalledTimes(1);
    expect(h.removeAdmission).not.toHaveBeenCalled();
    h.coordinator.dispose();
    await h.coordinator.idle();
  });

  it('leaves a standalone legacy notice inert without matching library proof', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef);
    await store.markDeclined(groupId, candidate.inviteeRef);
    await store.setPhase(groupId, recipient, candidate.inviteeRef, 'announce-pending');
    h.declineCandidates.mockResolvedValue({ candidates: [], complete: true });

    await h.coordinator.retryDeclined();

    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
    expect(await store.get(groupId, recipient)).toMatchObject({ phase: 'announce-pending' });
  });

  it('defers live callbacks, announces once at revisable confirmation, and follows later revisions', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef);

    h.coordinator.onDeclineCandidate(candidate);
    h.coordinator.onDeclineCandidate(candidate);
    expect(h.cleanupDisposition).not.toHaveBeenCalled();
    await h.drain();
    expect(h.removeAdmission).toHaveBeenCalledTimes(1);
    expect(h.announce).not.toHaveBeenCalled();
    expect(await store.get(groupId, recipient)).toMatchObject({ declined: false });

    const confirmed = report('removed-revisable');
    h.coordinator.onCleanupDisposition(confirmed);
    await h.drain(); // A stale event alone cannot authorize the notice.
    expect(h.announce).not.toHaveBeenCalled();

    h.setDisposition(confirmed);
    h.coordinator.onCleanupDisposition(confirmed);
    h.coordinator.onCleanupDisposition(confirmed);
    await h.drain();
    expect(h.announce).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.announce.mock.calls[0][1])).toEqual(notice);
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBe(confirmed.commitDigest);

    h.coordinator.dispose();
    const restarted = createAdmissionDecline(h.deps);
    await restarted.retryDeclined();
    expect(h.announce).toHaveBeenCalledTimes(1);

    h.setDisposition(report('eligible'));
    restarted.onCleanupDisposition(report('eligible'));
    await h.drain(restarted);
    expect(h.removeAdmission).toHaveBeenCalledTimes(2);

    h.setDisposition(report('removed-revisable', { commitDigest: 'replacement' }));
    restarted.onCleanupDisposition(report('removed-revisable'));
    await h.drain(restarted);
    expect(h.announce.mock.calls.map(([, content]) => JSON.parse(content))).toEqual([notice, notice]);

    h.setDisposition(report('removed-settled', { commitDigest: 'replacement' }));
    await restarted.retryDeclined();
    expect(h.announce).toHaveBeenCalledTimes(2);
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBe('replacement');
    expect(await store.get(groupId, recipient)).toMatchObject({ declined: false });
    expect(h.removeMember).not.toHaveBeenCalled();
  });

  it('recovers confirmation after restart without a roster marker and checkpoints only after publish', async () => {
    const h = setup();
    h.setDisposition(report('removed-revisable'));
    h.announce.mockRejectedValueOnce(new Error('interrupted publish'));
    await h.coordinator.retryDeclined();
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBeUndefined();
    h.coordinator.dispose();

    const restarted = createAdmissionDecline(h.deps);
    h.setDisposition(report('pending'));
    restarted.onCleanupDisposition(report('removed-revisable'));
    await h.drain(restarted);
    expect(h.announce).toHaveBeenCalledTimes(1);

    h.setDisposition(report('removed-settled'));
    restarted.onCleanupDisposition(report('removed-settled'));
    await h.drain(restarted);
    await restarted.retryDeclined();
    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce.mock.calls.map(([, content]) => JSON.parse(content))).toEqual([notice, notice]);
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBe('confirmed-commit');
  });

  it('keeps a same-ref replacement roster marker untouched and publishes each candidate independently', async () => {
    const h = setup();
    const newer: DeclineCandidate = {
      ...candidate, candidateId: 'new-candidate', welcomeId: 'new-welcome',
      cleanupRef: 'new-cleanup-ref' as DeclineCandidate['cleanupRef'],
    };
    const replacement = await store.record(groupId, recipient, candidate.inviteeRef, 'same-leaf-key', 20);
    let older = report('eligible');
    const newerReport = report('removed-revisable', { candidateId: newer.candidateId, commitDigest: 'new-digest' });
    h.cleanupDisposition.mockImplementation(async (ref) => ref === candidate.cleanupRef ? older : newerReport);
    h.removeAdmission.mockImplementationOnce(async () => {
      older = report('pending');
      return older;
    });
    await h.coordinator.retryDeclined();
    expect(h.removeAdmission).toHaveBeenCalledExactlyOnceWith(candidate.cleanupRef);
    expect(await store.get(groupId, recipient)).toEqual(replacement);

    older = report('removed-settled');
    h.declineCandidates.mockResolvedValue({ candidates: [candidate, newer], complete: true });
    await h.coordinator.retryDeclined();
    expect(h.removeAdmission).toHaveBeenCalledTimes(1);
    expect(h.announce.mock.calls.map(([, content]) => JSON.parse(content))).toEqual([
      notice, { ...notice, id: `${groupId}:${newer.candidateId}` },
    ]);
    expect(await store.get(groupId, recipient)).toEqual(replacement);
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBe('confirmed-commit');
    expect(await store.getAnnouncementDigest(groupId, newer.candidateId)).toBe('new-digest');
  });

  it('waits for sync and checks confirmation again before sending outside the group operation lock', async () => {
    const h = setup();
    h.setDisposition(report('removed-revisable'));
    h.synced.mockImplementationOnce(async () => { h.setDisposition(report('pending')); });
    await h.coordinator.retryDeclined();
    expect(h.announce).not.toHaveBeenCalled();
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBeUndefined();

    h.setDisposition(report('removed-revisable'));
    h.announce.mockImplementationOnce(async (group) => {
      await h.deps.queue.run(group.id, async () => undefined);
    });
    await h.coordinator.retryDeclined();
    expect(h.synced).toHaveBeenCalledTimes(2);
    expect(h.announce).toHaveBeenCalledTimes(1);
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBe('confirmed-commit');
  });

  it.each([report('pending'), report('removed-settled', { commitDigest: 'reapplied-commit' })])('keeps the marker when cleanup becomes $disposition during publication', async (duringPublish) => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, { candidateId: candidate.candidateId });
    h.setDisposition(report('removed-revisable'));
    h.announce.mockImplementationOnce(async () => { h.setDisposition(duringPublish); });
    await h.coordinator.retryDeclined();
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: candidate.candidateId, declined: true });

    h.setDisposition(report('removed-settled', { commitDigest: 'reapplied-commit' }));
    await h.coordinator.retryDeclined();
    expect(h.announce.mock.calls.map(([, content]) => parseStructured(content))).toEqual([notice, notice]);
    expect(await store.get(groupId, recipient)).toBeUndefined();
  });

  it('announces a revisable cleanup promptly and retires its marker once the same cleanup settles', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef, undefined, undefined, false, { candidateId: candidate.candidateId });
    h.setDisposition(report('removed-revisable'));
    await h.coordinator.retryDeclined();
    expect(h.announce).toHaveBeenCalledOnce();
    expect(await store.get(groupId, recipient)).toMatchObject({ candidateId: candidate.candidateId, declined: true });

    h.setDisposition(report('removed-settled'));
    await h.coordinator.retryDeclined();
    expect(h.announce).toHaveBeenCalledOnce();
    expect(await store.get(groupId, recipient)).toBeUndefined();
  });

  it('retries an uncertain submission by reading the durable pending disposition first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup({ retryDelaysMs: [10] });
    h.removeAdmission.mockImplementationOnce(async () => {
      h.setDisposition(report('pending'));
      throw new Error('reply lost');
    });
    await h.coordinator.retryDeclined();
    expect(h.removeAdmission).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10);
    await h.drain();
    expect(h.removeAdmission).toHaveBeenCalledTimes(1);
    expect(h.announce).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    h.coordinator.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['publish', 'checkpoint'] as const)('recovers from a %s failure after exhausting the ordinary retry budget', async (stage) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup({ retryDelaysMs: [10, 20, 40] });
    let failures = 5;
    const failTemporarily = () => {
      if (failures-- > 0) throw new Error('temporarily unavailable');
    };
    const active = stage === 'publish' ? h.coordinator : createAdmissionDecline({
      ...h.deps,
      publication: publicationFixture(h.announce, {
        ...store,
        async recordAnnouncementDigest(...args) {
          failTemporarily();
          await store.recordAnnouncementDigest(...args);
        },
      }),
    });
    if (stage === 'publish') h.announce.mockImplementation(async () => { failTemporarily(); });
    h.setDisposition(report('removed-revisable'));

    try {
      await active.retryDeclined();
      for (const delay of [10, 20, 40, 40, 40]) {
        expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBeUndefined();
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(delay);
        await h.drain(active);
      }
      expect(h.onError).toHaveBeenCalledTimes(5);
      expect(h.declineCandidates).toHaveBeenCalledTimes(1);
      expect(h.removeAdmission).not.toHaveBeenCalled();
      expect(h.announce.mock.calls.map(([, content]) => parseStructured(content))).toEqual(Array(6).fill(notice));
      expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBe('confirmed-commit');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      active.dispose();
    }
  });

  it('keeps retrying a confirmed notice through failed or missing group lookups and paces live callbacks and scans', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup({ retryDelaysMs: [10, 20, 40] });
    const confirmation = report('removed-revisable');
    h.setDisposition(confirmation);
    h.getGroup
      .mockRejectedValueOnce(new Error('group temporarily unavailable'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('group temporarily unavailable'))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);

    try {
      await h.coordinator.retryDeclined();
      expect(h.getGroup).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      h.coordinator.onCleanupDisposition(confirmation);
      h.coordinator.onCleanupDisposition(confirmation);
      h.coordinator.onDeclineCandidate(candidate);
      await h.drain();
      await h.coordinator.retryDeclined();
      expect(h.getGroup).toHaveBeenCalledTimes(1);
      expect(h.announce).not.toHaveBeenCalled();

      for (const [attempt, delay] of [10, 20, 40, 40, 40].entries()) {
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(delay);
        await h.drain();
        expect(h.getGroup).toHaveBeenCalledTimes(attempt + 2);
      }
      expect(h.declineCandidates).toHaveBeenCalledTimes(2);
      expect(h.removeAdmission).not.toHaveBeenCalled();
      expect(h.announce.mock.calls.map(([, content]) => parseStructured(content))).toEqual([notice]);
      expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBe('confirmed-commit');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      h.coordinator.dispose();
    }
  });

  it.each([
    report('absent', { cause: 'occupancy-ended' }),
    report('removed-revisable', { lastKnown: true }),
  ])('cancels a failed notice retry on fresh $disposition (lastKnown=$lastKnown)', async (disposition) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup({ retryDelaysMs: [10] });
    h.setDisposition(report('removed-revisable'));
    h.announce.mockRejectedValueOnce(new Error('temporarily unavailable'));

    await h.coordinator.retryDeclined();
    expect(vi.getTimerCount()).toBe(1);
    h.setDisposition(disposition);
    h.coordinator.onCleanupDisposition(report('removed-revisable'));
    await h.drain();

    expect(h.announce).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['purge', 'dispose', 'lease loss'] as const)('cancels a failed notice retry on %s', async (stop) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = setup({ retryDelaysMs: [10] });
    h.setDisposition(report('removed-revisable'));
    h.announce.mockRejectedValueOnce(new Error('temporarily unavailable'));

    await h.coordinator.retryDeclined();
    expect(vi.getTimerCount()).toBe(1);
    if (stop === 'purge') h.coordinator.forgetGroup(groupId);
    else if (stop === 'dispose') h.coordinator.dispose();
    else h.loseLease();
    if (stop !== 'lease loss') expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10);
    await h.drain();

    expect(h.announce).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks the lease again between the asynchronous disposition read and removal', async () => {
    const h = setup();
    h.cleanupDisposition.mockResolvedValueOnce(report('eligible')).mockImplementationOnce(async () => {
      h.loseLease();
      return report('eligible');
    });
    await h.coordinator.retryDeclined();
    expect(h.removeAdmission).not.toHaveBeenCalled();
    expect(h.announce).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'lease lost' }));
  });

  it('does not write a receipt after losing the lease during publish', async () => {
    const h = setup();
    await store.record(groupId, recipient, candidate.inviteeRef);
    h.setDisposition(report('removed-revisable'));
    h.announce.mockImplementationOnce(async () => { h.loseLease(); });

    await h.coordinator.retryDeclined();

    expect(h.announce).toHaveBeenCalledTimes(1);
    expect(await store.getAnnouncementDigest(groupId, candidate.candidateId)).toBeUndefined();
    expect(await store.get(groupId, recipient)).toMatchObject({ declined: false });
  });
});

it('recovers the lost invite result and held notice, preserving a same-KeyPackage re-invite across restart', async () => {
  const relay = new FakeRelay();
  const url = await relay.start();
  const accounts = new Set<AccountClient>();
  async function boot(secret: string, backend: ReturnType<typeof createMemoryStorage>, guard = false) {
    const result = await bootstrapAccountClient({
      eventSigner: createPrivateKeySigner(secret),
      signerKind: 'local',
      relays: [url],
      history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
      clientEvents: {
        groupRemoved: () => undefined,
        inboxDisposition: () => undefined,
        intentFailed: () => undefined,
        storeIncompatible: () => undefined,
        groupBranchSwitched: () => undefined,
      },
      inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof: () => undefined },
      onGroupNotification: () => undefined,
      inboxRelayList: { ensure: async () => undefined },
      clientOptions: { historyTimeoutMs: 500, historySilenceThreshold: 1 },
      guardApplicationPublications: guard,
      seams: {
        isSecureContext: () => true,
        openStores: (pk) => openAccountStores(pk, backend),
      },
    });
    if (result.status !== 'ready') throw new Error(`Bootstrap: ${result.status}`);
    accounts.add(result.account);
    return result.account;
  }

  let coordinator: ReturnType<typeof createAdmissionDecline> | undefined;
  try {
    const sponsorSecret = '11'.repeat(32);
    const sponsorBackend = createMemoryStorage();
    const first = await boot(sponsorSecret, sponsorBackend, true);
    const bob = await boot('22'.repeat(32), createMemoryStorage());
    const group = await first.handle.client.groups.create('Decline cleanup');
    const id = group.id;
    const keyPackage = relay.storedEvents.find((event) => event.kind === 30443 && event.pubkey === bob.handle.pubkey);
    if (!keyPackage) throw new Error('Bob key package is missing');
    const realStore = createSponsorDeclineMarkerStore(first.handle.pubkey);
    const lostMarkerWrite = new Error('Stopped before saving the invite result');
    const onInviteError = vi.fn();
    const recordInviteOperationOutcome = vi.fn(realStore.recordInviteOperationOutcome).mockRejectedValueOnce(lostMarkerWrite);
    const inviter = createMarkerRecordingInviter({
      inviter: createKeyPackageInviter({
        lookup: { lookup: async () => ({ ok: true, candidates: [keyPackage], relays: [url] }) },
        queue: createGroupOpQueue(),
      }),
      store: { ...realStore, recordInviteOperationOutcome },
      onRecordedDeclined: () => coordinator?.startupRetry(),
      onError: onInviteError,
    });
    const invitation = await inviter.inviteByPubkey(group, bob.handle.pubkey);
    if (!('outcome' in invitation)) throw new Error('Welcome was not issued');
    const { outcome } = invitation;
    expect(outcome.candidateId).toEqual(expect.any(String));
    expect(outcome.operationRef).toEqual(expect.any(String));
    if (!outcome.operationId) throw new Error('Expected an invite operation ID');
    const firstPair = { groupId: id, operationId: outcome.operationId, inviteeRef: outcome.inviteeRef };
    expect(await first.handle.client.invitations.currentIssuance(firstPair)).toMatchObject({
      status: 'current', lastKnown: false, occupancy: 'occupying', candidateId: outcome.candidateId,
    });
    expect(onInviteError).toHaveBeenCalledExactlyOnceWith(lostMarkerWrite);
    expect(await realStore.get(id, bob.handle.pubkey)).toBeUndefined();
    expect(group.leaves(bob.handle.pubkey)).toHaveLength(1);

    const { invitations } = bob.handle.client;
    await expect.poll(async () => (await invitations.pending()).length).toBe(1);
    const [pending] = await invitations.pending();
    await invitations.decline(pending.id, { declineRumor: true });
    await expect.poll(async () => (await first.handle.client.invitations.declineCandidates()).candidates[0]?.status)
      .toBe('actionable');
    expect(await realStore.get(id, bob.handle.pubkey)).toBeUndefined();
    const [initialCandidate] = (await first.handle.client.invitations.declineCandidates()).candidates;
    const pendingPublication = createDeclinePublication(noticeSender(first.handle.pubkey), realStore);
    await pendingPublication.publish(group, initialCandidate, 'stale-cleanup-proof', () => undefined);
    const prepared = await realStore.getNoticePublication(id, initialCandidate.candidateId);
    expect(await group.pendingIntents()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        operationRef: prepared?.operationRef,
        requiresCleanup: initialCandidate.cleanupRef,
        handoffs: 0,
        hold: expect.objectContaining({ reason: 'cleanup-unproven' }),
      }),
    ]));
    await first.teardown();
    accounts.delete(first);

    const errors: unknown[] = [];
    function startCoordinator(account: AccountClient) {
      const { client, enqueue, leaseHeld } = account.handle;
      const active = createAdmissionDecline({
        invitations: client.invitations, store: realStore, enqueue, queue: createGroupOpQueue(),
        publication: createDeclinePublication(noticeSender(account.handle.pubkey), realStore),
        getGroup: async (gid) => (await client.groups.get(gid)) ?? undefined,
        assertLease: () => { if (!leaseHeld()) throw new Error('sponsor lease lost'); },
        onError: (error) => { errors.push(error); },
        retryDelaysMs: [20, 100, 500],
      });
      client.on('welcomeRecorded', active.onWelcomeRecorded);
      client.on('declineCandidate', active.onDeclineCandidate);
      client.on('cleanupDisposition', active.onCleanupDisposition);
      client.on('publication', active.onPublication);
      active.startupRetry();
      return active;
    }

    const restarted = await boot(sponsorSecret, sponsorBackend, true);
    const { client } = restarted.handle;
    coordinator = startCoordinator(restarted);
    const [verified] = (await client.invitations.declineCandidates()).candidates;
    await expect.poll(async () => (await realStore.getNoticePublication(id, verified.candidateId))?.eventId, { timeout: 10_000 })
      .toEqual(expect.any(String));
    await coordinator.idle();
    expect(verified.candidateId).toBe(outcome.candidateId);
    expect(await client.invitations.cleanupDisposition(verified.cleanupRef)).toMatchObject({
      disposition: 'removed-revisable', lastKnown: false,
    });
    expect(await client.invitations.currentIssuance(firstPair)).toMatchObject({
      status: 'current', lastKnown: false, occupancy: 'ended', candidateId: outcome.candidateId,
    });
    expect((await client.groups.get(id))?.leaves(bob.handle.pubkey)).toHaveLength(0);
    const recorded = await realStore.getNoticePublication(id, verified.candidateId);
    expect(recorded?.operationRef).toBe(prepared?.operationRef);
    expect(relay.storedEvents.some((event) => event.id === recorded?.eventId)).toBe(true);
    expect(await realStore.get(id, bob.handle.pubkey)).toMatchObject({ candidateId: verified.candidateId, declined: true });
    const digest = (await client.invitations.cleanupDisposition(verified.cleanupRef)).commitDigest;
    expect(digest).toEqual(expect.any(String));

    const reloadedGroup = await client.groups.get(id);
    if (!reloadedGroup) throw new Error('Sponsor group missing after first restart');
    const reinvitation = await inviter.inviteByPubkey(reloadedGroup, bob.handle.pubkey);
    if (!('outcome' in reinvitation)) throw new Error('Replacement Welcome was not issued');
    const { outcome: replacement } = reinvitation;
    expect(replacement.inviteeRef).toBe(verified.inviteeRef);
    expect(replacement.keyPackageEventId).toBe(keyPackage.id);
    expect(replacement.candidateId).toEqual(expect.any(String));
    expect(replacement.candidateId).not.toBe(outcome.candidateId);
    expect(replacement.operationRef).not.toBe(outcome.operationRef);
    if (!replacement.operationId) throw new Error('Expected a replacement operation ID');
    const replacementPair = { groupId: id, operationId: replacement.operationId, inviteeRef: replacement.inviteeRef };
    expect(await client.invitations.currentIssuance(replacementPair)).toMatchObject({
      status: 'current', lastKnown: false, occupancy: 'occupying', candidateId: replacement.candidateId,
    });
    const replacementLeaves = reloadedGroup.leaves(bob.handle.pubkey);
    expect(replacementLeaves).toHaveLength(1);
    await coordinator.retryDeclined();
    const marker = await realStore.get(id, bob.handle.pubkey);
    expect(marker).toMatchObject({ candidateId: replacement.candidateId, declined: false });
    expect(marker?.issuanceUnavailable).toBeUndefined();
    await coordinator.retryDeclined();
    expect(reloadedGroup.leaves(bob.handle.pubkey)).toEqual(replacementLeaves);
    expect(await realStore.get(id, bob.handle.pubkey)).toEqual(marker);

    coordinator.dispose();
    await restarted.teardown();
    accounts.delete(restarted);

    const afterReplacement = await boot(sponsorSecret, sponsorBackend, true);
    coordinator = startCoordinator(afterReplacement);
    await afterReplacement.queue.idle();
    await coordinator.idle();
    await coordinator.retryDeclined();
    const afterClient = afterReplacement.handle.client;
    expect((await afterClient.invitations.declineCandidates()).candidates).toEqual([verified]);
    expect(await afterClient.invitations.cleanupDisposition(verified.cleanupRef)).toMatchObject({
      disposition: 'removed-revisable', commitDigest: digest, lastKnown: false,
    });
    expect((await afterClient.groups.get(id))?.leaves(bob.handle.pubkey)).toEqual(replacementLeaves);
    expect(await realStore.get(id, bob.handle.pubkey)).toEqual(marker);
    expect(await realStore.getNoticePublication(id, verified.candidateId)).toEqual(recorded);
    expect(errors).toEqual([]);
  } finally {
    coordinator?.dispose();
    for (const account of accounts) await account.teardown();
    await relay.stop();
  }
}, 20_000);
