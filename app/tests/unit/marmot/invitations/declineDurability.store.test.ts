/**
 * S11 — the extended pending-direct-invite marker (AC-DEL-2, AC-DECL-1 marker half), against the real idb-keyval
 * store over fake-indexeddb (no mock of get/set/del/entries): record shape, legacy markers ignored without
 * throwing, mark-declined by inviteeRef, declined listing, clear.
 */
import 'fake-indexeddb/auto';
import { createStore, entries, set } from 'idb-keyval';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentIssuanceCurrent, CurrentIssuanceReport, IssuedDelivery, WelcomeOutcome } from '@941design/marmot';
import {
  clearAllPendingDirectInvites,
  clearPendingDirectInvite,
  clearPendingDirectInviteIfRef,
  clearPendingDirectInvitesForGroup,
  clearSponsorPendingDirectInvites,
  consumePendingDirectInviteMarker,
  createSponsorDeclineMarkerStore,
  setPendingDirectInvitePhase,
  getPendingDirectInviteMarker,
  loadDeclinedPendingDirectInvites,
  loadPendingDirectInviteMarkers,
  markPendingDirectInviteDeclined,
  markerKey,
  noteForwardedInviteProfile,
  pendingDirectInviteMarkerStore,
  PHASES,
  recordPendingDirectInvite,
} from '@/src/lib/marmot/pendingDirectInviteStorage';

const G1 = 'aa'.repeat(32);
const G2 = 'bb'.repeat(32);
const BOB = 'cd'.repeat(32);
// sorts BEFORE BOB in key order: a marker selected by position instead of by inviteeRef would be Carol's
const CAROL = '01'.repeat(32);
const DAVE = '12'.repeat(32);
/** The module's own idb store, opened a second time to seed raw (legacy / hostile) values. */
const raw = createStore('few-pending-invite-markers', 'markers');

beforeEach(async () => {
  await clearAllPendingDirectInvites();
});

describe('AC-DEL-2: marker shape carries inviteeRef and declined', () => {
  it('recordPendingDirectInvite stores exactly {inviteeRef, pubkey (lowercase), declined:false}', async () => {
    await recordPendingDirectInvite(G1, BOB.toUpperCase(), 'ref-bob');
    expect(await getPendingDirectInviteMarker(G1, BOB)).toEqual({ inviteeRef: 'ref-bob', pubkey: BOB, declined: false });
    expect(await entries(raw)).toEqual([[markerKey(G1, BOB), { inviteeRef: 'ref-bob', pubkey: BOB, declined: false }]]);
  });

  it('a record is visible to the presence readers (the key shape is unchanged)', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref-bob');
    expect([...(await loadPendingDirectInviteMarkers(G1))]).toEqual([BOB]);
  });

  it('keeps a join approval eligible for decline without reporting a direct acceptance', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref-approval', undefined, undefined, true);
    expect(await getPendingDirectInviteMarker(G1, BOB)).toMatchObject({ viaJoinRequest: true });
    await expect(consumePendingDirectInviteMarker(G1, BOB)).resolves.toBe(false);
    expect(await getPendingDirectInviteMarker(G1, BOB)).toBeUndefined();
  });

  it('rejects an empty groupId, pubkey or inviteeRef instead of writing a marker that can never match', async () => {
    await expect(recordPendingDirectInvite('', BOB, 'r')).rejects.toThrow(TypeError);
    await expect(recordPendingDirectInvite(G1, '', 'r')).rejects.toThrow(TypeError);
    await expect(recordPendingDirectInvite(G1, BOB, '')).rejects.toThrow(TypeError);
    expect(await entries(raw)).toEqual([]);
  });

  it('legacy markers (bare true, record without inviteeRef, junk) are ignored without throwing', async () => {
    await set(markerKey(G1, BOB), true, raw);
    await set(markerKey(G1, CAROL), { pubkey: CAROL, declined: true }, raw); // no inviteeRef
    await set(markerKey(G1, DAVE), { inviteeRef: 'ref-dave', pubkey: DAVE, declined: 'yes' }, raw); // wrong type
    await set(markerKey(G2, DAVE), 'junk', raw);
    expect(await getPendingDirectInviteMarker(G1, BOB)).toBeUndefined();
    expect(await getPendingDirectInviteMarker(G1, CAROL)).toBeUndefined();
    expect(await getPendingDirectInviteMarker(G1, DAVE)).toBeUndefined();
    expect(await loadDeclinedPendingDirectInvites()).toEqual([]);
    expect(await markPendingDirectInviteDeclined(G1, 'ref-dave')).toBeUndefined();
    // nothing was written by any of those calls
    expect((await entries(raw)).length).toBe(4);
    expect((await entries(raw)).find(([k]) => k === markerKey(G1, DAVE))?.[1]).toEqual({ inviteeRef: 'ref-dave', pubkey: DAVE, declined: 'yes' });
  });
});

describe('exact candidate markers', () => {
  const delivery: IssuedDelivery = {
    groupId: G1,
    recipient: BOB,
    inviteeRef: 'reused-ref',
    candidateId: 'issued-1',
    welcomeId: 'welcome-1',
    issuedAt: 1,
  };

  it('lists only this sponsor’s live predicted IDs and binds one only after every identity field matches', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const other = createSponsorDeclineMarkerStore(DAVE);
    await sponsor.record(G1, BOB, delivery.inviteeRef, undefined, undefined, false, { expectedCandidateId: delivery.candidateId });
    await sponsor.record(G2, BOB, 'recorded', undefined, undefined, false, { candidateId: 'already-bound' });
    await other.record(G1, CAROL, 'other', undefined, undefined, false, { expectedCandidateId: 'other-sponsor' });
    await recordPendingDirectInvite(G1, DAVE, 'ownerless', undefined, undefined, false, { expectedCandidateId: 'ownerless-id' });
    await set([G1, 'old-ref', CAROL], {
      pubkey: BOB, sponsorPubkey: CAROL, declined: true, phase: 'announce-pending', inviteeRef: 'old-ref',
      expectedCandidateId: 'archived-id',
    }, raw);
    expect(await sponsor.listExpectedCandidateIds()).toEqual(new Set([delivery.candidateId]));
    expect(await other.listExpectedCandidateIds()).toEqual(new Set(['other-sponsor']));
    expect(await other.bindRecordedDelivery(delivery)).toBe(false);
    for (const changes of [{ candidateId: 'wrong' }, { groupId: G2 }, { recipient: CAROL }, { inviteeRef: 'wrong' }]) {
      expect(await sponsor.bindRecordedDelivery({ ...delivery, ...changes })).toBe(false);
    }
    expect(await sponsor.markCandidateDeclined(delivery)).toBeUndefined();
    expect(await sponsor.retireCandidateMarker(delivery)).toBe(false);
    expect(await sponsor.bindRecordedDelivery(delivery)).toBe(true);
    expect(await sponsor.bindRecordedDelivery(delivery)).toBe(false);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: delivery.candidateId, declined: false });
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('expectedCandidateId');
    expect(await sponsor.listExpectedCandidateIds()).toEqual(new Set());
  });

  it('keeps the first decline timestamp across store instances and preserves a same-ref replacement', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    await sponsor.record(G1, BOB, delivery.inviteeRef, undefined, undefined, false, { candidateId: delivery.candidateId });
    expect(await sponsor.markDeclined(G1, delivery.inviteeRef)).toBeUndefined();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000);
      expect(await sponsor.markCandidateDeclined(delivery)).toBe(1_000);
      vi.setSystemTime(2_000);
      const reopened = createSponsorDeclineMarkerStore(CAROL);
      expect(await reopened.markCandidateDeclined(delivery)).toBe(1_000);
      expect(await reopened.get(G1, BOB)).toMatchObject({ declined: true, declinedAt: 1_000 });

      const replacement = { ...delivery, candidateId: 'issued-2' };
      const record = reopened.record(G1, BOB, delivery.inviteeRef, undefined, undefined, false, { candidateId: replacement.candidateId });
      const staleMark = reopened.markCandidateDeclined(delivery);
      const staleRetire = reopened.retireCandidateMarker(delivery);
      await record;
      expect(await staleMark).toBeUndefined();
      expect(await staleRetire).toBe(false);
      expect(await reopened.get(G1, BOB)).toMatchObject({ candidateId: replacement.candidateId, declined: false });
      expect(await reopened.markCandidateDeclined(replacement)).toBe(2_000);
      expect(await reopened.retireCandidateMarker(replacement)).toBe(true);
      expect(await reopened.get(G1, BOB)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a declined legacy marker unchanged despite matching group, recipient and ref', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    await sponsor.record(G1, BOB, delivery.inviteeRef);
    await sponsor.markDeclined(G1, delivery.inviteeRef);
    const legacy = await sponsor.get(G1, BOB);
    expect(legacy).toMatchObject({ declined: true });
    expect(await sponsor.bindRecordedDelivery(delivery)).toBe(false);
    expect(await sponsor.markCandidateDeclined(delivery)).toBeUndefined();
    expect(await sponsor.retireCandidateMarker(delivery)).toBe(false);
    expect(await sponsor.get(G1, BOB)).toEqual(legacy);
  });

  it('deletes an exact pre-lineage candidate when occupancy ends', async () => {
    const changed = vi.fn();
    const sponsor = createSponsorDeclineMarkerStore(CAROL, changed);
    await sponsor.record(G1, BOB, delivery.inviteeRef, undefined, undefined, false, { candidateId: delivery.candidateId });
    expect(await sponsor.endCandidateOccupancy({ ...delivery, candidateId: 'wrong' })).toBe(false);
    expect(await sponsor.endCandidateOccupancy(delivery)).toBe(true);
    expect(await sponsor.endCandidateOccupancy(delivery)).toBe(false);
    expect(await sponsor.get(G1, BOB)).toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
  });
});

describe('operation lineage', () => {
  const initial: IssuedDelivery = {
    groupId: G1, recipient: BOB, inviteeRef: 'reused-ref', candidateId: 'initial', welcomeId: 'welcome',
    operationRef: 'few-operation', operationId: 'sdk-root', issuance: 'initial', issuedAt: 101,
  };
  const redrive: IssuedDelivery = { ...initial, candidateId: 'redrive', issuance: 'redrive', issuedAt: 102 };
  const reservation = { operationRef: 'few-operation', invitedAt: 100, leafKey: 'leaf', viaJoinRequest: true };

  function current(delivery: IssuedDelivery): CurrentIssuanceCurrent {
    const { groupId, operationId, inviteeRef, candidateId } = delivery;
    if (!operationId) throw new Error('Expected operation lineage');
    return { groupId, operationId, inviteeRef, candidateId, status: 'current', occupancy: 'occupying', lastKnown: false };
  }

  it('scopes recovery and advances to a newer same-operation re-drive while keeping the original metadata', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const other = createSponsorDeclineMarkerStore(DAVE);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    expect(await other.bindRecordedDelivery(initial, current(initial))).toBe(false);
    for (const change of [{ groupId: G2 }, { recipient: DAVE }, { operationRef: 'other' }, { issuedAt: NaN }]) {
      expect(await sponsor.bindRecordedDelivery({ ...initial, ...change }, current(initial))).toBe(false);
    }
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    const declinedAt = await sponsor.markCandidateDeclined(initial);
    expect(declinedAt).toEqual(expect.any(Number));
    for (const change of [{ operationId: 'other-root' }, { inviteeRef: 'other-ref' }]) {
      const foreign = { ...redrive, ...change };
      expect(await sponsor.bindRecordedDelivery(foreign, current(foreign))).toBe(false);
    }
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({
      candidateId: 'redrive', operationRef: reservation.operationRef, issuedAt: 102,
      leafKey: 'leaf', viaJoinRequest: true, invitedAt: 100, declined: false,
    });
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('declinedAt');
    expect(await sponsor.markCandidateDeclined(initial)).toBe(declinedAt);
    expect(await sponsor.retireCandidateMarker(initial)).toBe(true);
    expect(await sponsor.bindRecordedDelivery(initial, current(redrive))).toBe(false);
    expect(await sponsor.bindRecordedDelivery({ ...redrive, candidateId: 'different' }, current(redrive))).toBe(false);
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(await sponsor.retireCandidateMarker(redrive)).toBe(true);
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(false);
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef]));
  });

  it.each([102, 99])('binds the selected re-drive at %i and restores the original after rewind', async (issuedAt) => {
    const changed = vi.fn();
    const sponsor = createSponsorDeclineMarkerStore(CAROL, changed);
    const selected = { ...redrive, issuedAt, candidateId: 'second-redrive' };
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    expect(await sponsor.bindRecordedDelivery(selected, current(selected))).toBe(true);
    expect(await sponsor.bindRecordedDelivery(selected, current(selected))).toBe(false);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: selected.candidateId, issuedAt });

    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({
      candidateId: initial.candidateId, issuance: 'initial', issuedAt: initial.issuedAt,
      leafKey: reservation.leafKey, invitedAt: reservation.invitedAt,
    });
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it('restores an earlier candidate with its first decline deadline after a re-drive', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    const declinedAt = await sponsor.markCandidateDeclined(initial);
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: redrive.candidateId, declined: false });
    const restarted = createSponsorDeclineMarkerStore(CAROL);
    expect(await restarted.listDeclinedCandidateMarkers()).toMatchObject([{ candidateId: initial.candidateId, declinedAt }]);
    expect(await restarted.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: initial.candidateId, declined: true, declinedAt });
  });

  it('requires fresh and exact selection evidence before binding or hiding', async () => {
    const changed = vi.fn();
    const sponsor = createSponsorDeclineMarkerStore(CAROL, changed);
    const report = current(initial);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    const invalid = [undefined, { ...report, lastKnown: true }, { ...report, groupId: G2 },
      { ...report, operationId: 'wrong' }, { ...report, inviteeRef: 'wrong' }];
    for (const selection of invalid) {
      expect(await sponsor.bindRecordedDelivery(initial, selection)).toBe(false);
    }
    expect(await sponsor.bindRecordedDelivery(initial, current(redrive))).toBe(false);
    expect(await sponsor.get(G1, BOB)).toBeUndefined();
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef]));
    expect(await sponsor.bindRecordedDelivery(initial, report)).toBe(true);

    const ended = { ...report, occupancy: 'ended' } as const;
    for (const selection of [undefined, { ...ended, lastKnown: true }, { ...ended, operationId: 'wrong' }]) {
      expect(await sponsor.bindRecordedDelivery(initial, selection)).toBe(false);
    }
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(changed).toHaveBeenCalledTimes(1);
  });

  const { groupId, operationId, inviteeRef, lastKnown } = current(initial);
  const pair = { groupId, operationId, inviteeRef, lastKnown };
  const unavailable: CurrentIssuanceReport[] = [
    { ...current(initial), occupancy: 'ended' },
    { ...pair, status: 'unresolved', cause: 'no-anchor' },
    { ...pair, status: 'none', cause: 'add-off-path' },
    current(redrive),
  ];

  it.each(unavailable)('persists unavailable selection until the occupying delivery binds (%j)', async (report) => {
    const changed = vi.fn();
    const sponsor = createSponsorDeclineMarkerStore(CAROL, changed);
    const reopened = createSponsorDeclineMarkerStore(CAROL, changed);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    expect(await sponsor.bindRecordedDelivery(initial, report)).toBe(false);
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef]));
    expect(await sponsor.get(G1, BOB)).toBeUndefined();
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);

    const declinedAt = await sponsor.markCandidateDeclined(initial);
    expect(await sponsor.bindRecordedDelivery(initial, report)).toBe(false);
    expect(await reopened.bindRecordedDelivery(initial, report)).toBe(false);
    expect(await reopened.get(G1, BOB)).toMatchObject({
      candidateId: initial.candidateId, issuanceUnavailable: true, declined: true, declinedAt,
    });
    expect(await reopened.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef]));
    const selected = report.status === 'current' && report.occupancy === 'occupying' ? redrive : initial;
    expect(await reopened.bindRecordedDelivery(selected, current(selected))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({
      candidateId: selected.candidateId, declined: selected === initial,
    });
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it.each(['outcome-first', 'scan-first'])('journals a direct modern outcome until selection (%s)', async (order) => {
    const changed = vi.fn();
    const sponsor = createSponsorDeclineMarkerStore(CAROL, changed);
    const outcome: WelcomeOutcome = {
      pubkey: BOB, inviteeRef: initial.inviteeRef, status: 'delivered', relays: [],
      candidateId: initial.candidateId, operationRef: initial.operationRef, operationId: initial.operationId,
      issuance: 'initial',
    };
    const recordOutcome = () => sponsor.recordInviteOperationOutcome(G1, BOB, reservation.operationRef, outcome);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    if (order === 'outcome-first') {
      await recordOutcome();
      await recordOutcome();
      expect(await sponsor.get(G1, BOB)).toBeUndefined();
      expect(await entries(raw)).toEqual([[expect.any(Array), expect.objectContaining({
        candidateId: initial.candidateId, operationId: initial.operationId,
        issuance: initial.issuance, inviteeRef: initial.inviteeRef,
      })]]);
    }
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    await recordOutcome();
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: redrive.candidateId });
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(await entries(raw)).toHaveLength(1);
    expect(changed).toHaveBeenCalledOnce();
  });

  it.each(['reserved', 'hidden'])('keeps the %s predecessor recoverable after a newer outcome arrives', async (predecessor) => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const reopened = createSponsorDeclineMarkerStore(CAROL);
    const later = { ...initial, operationRef: 'later', operationId: 'later-root', candidateId: 'later-candidate' };
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    if (predecessor === 'hidden') {
      expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
      expect(await sponsor.endCandidateOccupancy(redrive)).toBe(true);
    }
    await sponsor.prepareInviteOperation(G1, BOB, { ...reservation, operationRef: later.operationRef });
    const earlierMarker = await sponsor.get(G1, BOB);
    await sponsor.recordInviteOperationOutcome(G1, BOB, later.operationRef, {
      ...later, pubkey: BOB, status: 'delivered', relays: [],
    });
    expect(await reopened.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef, later.operationRef]));
    expect(await reopened.get(G1, BOB)).toEqual(earlierMarker);
    const wrongOperation = { ...later, operationId: 'foreign-root' };
    expect(await reopened.bindRecordedDelivery(wrongOperation, current(wrongOperation))).toBe(false);
    expect(await reopened.bindRecordedDelivery(later, { ...current(later), occupancy: 'ended' })).toBe(false);

    expect(await reopened.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: initial.candidateId });
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef, later.operationRef]));

    expect(await sponsor.bindRecordedDelivery(later, current(later))).toBe(true);
    expect(await reopened.get(G1, BOB)).toMatchObject({ candidateId: later.candidateId });
    expect(await reopened.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef, later.operationRef]));
    expect(await reopened.bindRecordedDelivery(initial, current(initial))).toBe(false);
    expect(await reopened.bindRecordedDelivery(initial, current(initial), current(later))).toBe(false);
    expect(await reopened.bindRecordedDelivery(initial, current(initial), {
      ...current(later), lastKnown: true, occupancy: 'ended',
    })).toBe(false);
    expect(await reopened.bindRecordedDelivery(initial, current(initial), {
      ...current(later), inviteeRef: 'wrong-reference', occupancy: 'ended',
    })).toBe(false);
    expect(await reopened.bindRecordedDelivery(initial, current(initial), {
      ...current(later), occupancy: 'ended',
    })).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: initial.candidateId });
    expect(await sponsor.bindRecordedDelivery(later, current(later), current(initial))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: later.candidateId });
  });

  it.each(['consume', 'retire'])('keeps an ended marker gone after explicit %s and subsequent rewind', async (action) => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    await sponsor.prepareInviteOperation(G1, BOB, { ...reservation, viaJoinRequest: false });
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    expect(await sponsor.endCandidateOccupancy(redrive)).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ issuanceUnavailable: true });

    const removed = action === 'consume' ? await consumePendingDirectInviteMarker(G1, BOB, CAROL)
      : await sponsor.retireCandidateMarker(redrive);
    expect(removed).toBe(true);
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(false);
    expect(await sponsor.get(G1, BOB)).toBeUndefined();
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(action === 'retire');
  });

  it('CAS-hides a modern candidate for later rewind when occupancy ends', async () => {
    const changed = vi.fn();
    const sponsor = createSponsorDeclineMarkerStore(CAROL, changed);
    const other = createSponsorDeclineMarkerStore(DAVE);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    expect(await other.endCandidateOccupancy(redrive)).toBe(false);
    for (const scope of [{ groupId: G2 }, { recipient: DAVE }, { inviteeRef: 'wrong' }, { candidateId: 'old' }]) {
      expect(await sponsor.endCandidateOccupancy({ ...redrive, ...scope })).toBe(false);
    }
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(await sponsor.endCandidateOccupancy(redrive)).toBe(true);
    expect(await sponsor.endCandidateOccupancy(redrive)).toBe(false);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: redrive.candidateId, issuanceUnavailable: true });
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.endCandidateOccupancy(redrive)).toBe(false);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: initial.candidateId });
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('accepts a re-drive as first evidence and fences it out once a newer manual invite is reserved and bound', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const manual = { ...initial, operationRef: 'manual', operationId: 'manual-root', issuedAt: 105, candidateId: 'manual' };
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    await sponsor.prepareInviteOperation(G1, BOB, { operationRef: 'manual', invitedAt: 104 });
    expect(await sponsor.bindRecordedDelivery(manual, { ...current(manual), occupancy: 'ended' })).toBe(false);
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
    expect(await sponsor.bindRecordedDelivery(manual, current(manual))).toBe(true);
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(false);
    expect(await sponsor.bindRecordedDelivery(redrive, { ...current(redrive), occupancy: 'ended' })).toBe(false);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: 'manual', operationRef: 'manual' });
    expect(await sponsor.get(G1, BOB)).not.toHaveProperty('issuanceUnavailable');
  });

  it('binds an existing legacy prediction and still advances to a same-operation re-drive', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const { operationRef } = reservation;
    const { groupId, recipient, inviteeRef, candidateId, welcomeId, issuedAt } = initial;
    const legacy = { groupId, recipient, inviteeRef, candidateId, welcomeId, issuedAt };
    await set(markerKey(groupId, recipient), {
      pubkey: recipient, sponsorPubkey: CAROL, inviteeRef, operationRef,
      declined: false, issuanceUnavailable: true, expectedCandidateId: candidateId,
    }, raw);
    expect(await sponsor.bindRecordedDelivery({ ...legacy, candidateId: 'unpredicted' })).toBe(false);
    expect(await sponsor.bindRecordedDelivery({ ...initial, operationRef: 'unrelated' }, current(initial))).toBe(false);
    expect(await sponsor.bindRecordedDelivery(legacy)).toBe(true);
    expect(await sponsor.get(groupId, recipient)).not.toHaveProperty('issuanceUnavailable');
    expect(await sponsor.bindRecordedDelivery(redrive, current(redrive))).toBe(true);
    expect(await sponsor.get(groupId, recipient)).toMatchObject({ candidateId: redrive.candidateId });
  });

  it('recovers an issued initial Welcome parked under an identity different from the prediction', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    await sponsor.recordInviteOperationOutcome(G1, BOB, reservation.operationRef, {
      pubkey: BOB, inviteeRef: initial.inviteeRef, status: 'retryable', relays: [],
      reason: 'awaiting-confirmation', expectedCandidateId: 'predicted',
    });
    expect(await sponsor.get(G1, BOB)).toBeUndefined();
    expect(await entries(raw)).toEqual([[expect.any(Array), expect.objectContaining({
      inviteeRef: initial.inviteeRef, expectedCandidateId: 'predicted',
    })]]);
    const { groupId, recipient, inviteeRef, welcomeId, issuedAt } = initial;
    expect(await sponsor.bindRecordedDelivery({ groupId, recipient, inviteeRef, welcomeId, issuedAt, candidateId: 'predicted' }))
      .toBe(false);
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.bindRecordedDelivery({ ...redrive, issuedAt: initial.issuedAt }, current(redrive))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: redrive.candidateId });
  });

  it('recovers the newer operation after the previous exact candidate retires', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const old = { ...initial, candidateId: 'old' };
    await sponsor.record(G1, BOB, old.inviteeRef, undefined, 50, false, { candidateId: old.candidateId });
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    expect(await sponsor.retireCandidateMarker(old)).toBe(true);
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: 'initial' });
  });

  it('preserves a later reservation when its predecessor’s prediction is confirmed', async () => {
    const changed = vi.fn();
    const sponsor = createSponsorDeclineMarkerStore(CAROL, changed);
    await sponsor.record(G1, BOB, initial.inviteeRef, undefined, 50, false, { expectedCandidateId: 'old' });
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    const older: IssuedDelivery = {
      groupId: G1, recipient: BOB, inviteeRef: initial.inviteeRef, candidateId: 'old', welcomeId: 'old-welcome', issuedAt: 51,
    };
    expect(await sponsor.bindRecordedDelivery(older)).toBe(true);
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: initial.candidateId });
    await sponsor.markCandidateDeclined(initial);
    await sponsor.markCandidateDeclined(initial);
    await sponsor.retireCandidateMarker(initial);
    await sponsor.retireCandidateMarker(initial);
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it.each(['older', 'newer'] as const)('uses reservation order after a clock setback when the %s reply is recorded first', async (first) => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const reopened = createSponsorDeclineMarkerStore(CAROL);
    const newer = { ...initial, operationRef: 'newer', operationId: 'new-root', candidateId: 'new-candidate', issuedAt: 98 };
    await Promise.all([
      sponsor.prepareInviteOperation(G1, BOB, reservation),
      reopened.prepareInviteOperation(G1, BOB, { ...reservation, invitedAt: reservation.invitedAt - 1, operationRef: 'newer' }),
    ]);
    expect(await reopened.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef, 'newer']));
    if (first === 'older') {
      expect(await reopened.bindRecordedDelivery(initial, current(initial))).toBe(true);
      expect(await reopened.get(G1, BOB)).toMatchObject({ candidateId: 'initial' });
    }
    expect(await sponsor.bindRecordedDelivery(newer, current(newer))).toBe(true);
    expect(await reopened.get(G1, BOB)).toMatchObject({ candidateId: 'new-candidate' });
    expect(await sponsor.bindRecordedDelivery(initial, current(initial), current(newer))).toBe(false);
    expect(await consumePendingDirectInviteMarker(G1, BOB, CAROL)).toBe(false); // A join approval is consumed silently.
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(false);
    expect(await reopened.listInviteOperationRefs()).toEqual(new Set());
  });

  it('discards only the exact refused retry and can still recover the earlier lost outcome', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    await sponsor.prepareInviteOperation(G1, BOB, { ...reservation, operationRef: 'refused' });
    await sponsor.discardInviteOperation(G1, BOB, 'refused');
    await sponsor.discardInviteOperation(G1, BOB, 'never-prepared');
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef]));
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
  });

  it.each(['before', 'after'] as const)('keeps the earlier lost reply when the retry is provisional %s recovery', async (when) => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const newer = { ...initial, operationRef: 'newer', operationId: 'new-root', candidateId: 'new-candidate' };
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    await sponsor.prepareInviteOperation(G1, BOB, { ...reservation, operationRef: 'newer' });
    if (when === 'after') expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);

    await sponsor.recordInviteOperationOutcome(G1, BOB, 'newer', {
      pubkey: BOB, inviteeRef: newer.inviteeRef, status: 'retryable', relays: [],
      reason: 'awaiting-confirmation', expectedCandidateId: newer.candidateId,
    });
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set([reservation.operationRef, 'newer']));
    if (when === 'before') {
      expect(await sponsor.get(G1, BOB)).toBeUndefined();
      expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    }
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: initial.candidateId });
    expect(await sponsor.bindRecordedDelivery({ ...newer, inviteeRef: 'wrong-ref' }, current({ ...newer, inviteeRef: 'wrong-ref' }))).toBe(false);
    expect(await sponsor.bindRecordedDelivery(newer, current(newer))).toBe(true);
    expect(await sponsor.get(G1, BOB)).toMatchObject({ candidateId: newer.candidateId });
  });

  it('stores only an opaque comparison token for a prior foreign marker and leaves its removal unarchived', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const other = createSponsorDeclineMarkerStore(DAVE);
    await other.record(G1, BOB, 'foreign-ref', 'foreign-leaf', 40);
    await other.markDeclined(G1, 'foreign-ref');
    await other.setPhase(G1, BOB, 'foreign-ref', 'removing');
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    const row = (await entries(raw)).find(([key]) => Array.isArray(key) && key[3] === 'invite-operation')?.[1];
    expect(row).toEqual({ ...reservation, sponsorPubkey: CAROL, order: 1, previousToken: expect.any(String) });
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(true);
    expect(await other.getDeclined(G1, BOB, 'foreign-ref')).toBeUndefined();
  });

  it('group purge removes the reservation and any marker bound during the purge', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    await Promise.all([clearPendingDirectInvitesForGroup(G1, CAROL), sponsor.bindRecordedDelivery(initial, current(initial))]);
    expect(await sponsor.get(G1, BOB)).toBeUndefined();
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set());
  });

  it('keeps reservations and publication receipts isolated across sponsors and purges by group and account', async () => {
    const sponsor = createSponsorDeclineMarkerStore(CAROL);
    const other = createSponsorDeclineMarkerStore(DAVE);
    const notice = { operationRef: 'notice-ref', eventId: 'event', createdAt: 100 };
    await sponsor.prepareInviteOperation(G1, BOB, reservation);
    await other.prepareInviteOperation(G1, BOB, { ...reservation, operationRef: 'other' });
    await sponsor.prepareInviteOperation(G2, BOB, { ...reservation, operationRef: 'second-group' });
    await sponsor.recordNoticePublication(G1, initial.candidateId, notice);
    await sponsor.recordAnnouncementDigest(G1, initial.candidateId, 'legacy-digest');
    expect(await sponsor.getNoticePublication(G1, initial.candidateId)).toEqual(notice);
    expect(await sponsor.getAnnouncementDigest(G1, initial.candidateId)).toBe('legacy-digest');
    expect(await other.getNoticePublication(G1, initial.candidateId)).toBeUndefined();
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set(['few-operation', 'second-group']));
    expect(await other.listInviteOperationRefs()).toEqual(new Set(['other']));

    await clearPendingDirectInvitesForGroup(G1, CAROL);
    expect(await sponsor.getNoticePublication(G1, initial.candidateId)).toBeUndefined();
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set(['second-group']));
    expect(await other.listInviteOperationRefs()).toEqual(new Set(['other']));
    expect(await sponsor.bindRecordedDelivery(initial, current(initial))).toBe(false);

    await clearSponsorPendingDirectInvites(DAVE);
    expect(await other.listInviteOperationRefs()).toEqual(new Set());
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set(['second-group']));
    await clearPendingDirectInvite(G2, BOB);
    expect(await sponsor.listInviteOperationRefs()).toEqual(new Set());
  });
});

describe('markPendingDirectInviteDeclined', () => {
  it('an older decline is ignored when its rescan finds a newer invite carrying the same ref', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const receivedAt = Date.now();
    try {
      const decline = markPendingDirectInviteDeclined(G1, 'ref');
      vi.setSystemTime(receivedAt + 1);
      await recordPendingDirectInvite(G1, BOB, 'ref', 'matching-leaf', receivedAt + 1);
      await expect(decline).resolves.toBeUndefined();
      expect(await getPendingDirectInviteMarker(G1, BOB)).toMatchObject({ declined: false, invitedAt: receivedAt + 1 });
      expect(await markPendingDirectInviteDeclined(G1, 'ref')).toMatchObject({ marker: { declined: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a forwarded profile received before a decline retains the reference for recovery', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref', 'matching-leaf');
    await noteForwardedInviteProfile(G1, BOB);
    expect(await markPendingDirectInviteDeclined(G1, 'ref')).toMatchObject({
      marker: { inviteeRef: 'ref', declined: true, leafKey: 'matching-leaf' },
    });
  });

  it('direct and forwarded profiles leave a declined marker available for recovery', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref', 'matching-leaf');
    await markPendingDirectInviteDeclined(G1, 'ref');
    await expect(consumePendingDirectInviteMarker(G1, BOB)).resolves.toBe(false);
    await noteForwardedInviteProfile(G1, BOB);
    expect(await loadDeclinedPendingDirectInvites()).toEqual([
      { groupId: G1, marker: expect.objectContaining({ inviteeRef: 'ref', declined: true }) },
    ]);
  });

  it('sets declined:true on the marker with that inviteeRef of that group and returns its entry', async () => {
    // seeded out of key order on purpose
    await recordPendingDirectInvite(G1, CAROL, 'ref-carol');
    await recordPendingDirectInvite(G1, BOB, 'ref-bob');
    const entry = await markPendingDirectInviteDeclined(G1, 'ref-bob');
    expect(entry).toEqual({ groupId: G1, marker: { inviteeRef: 'ref-bob', pubkey: BOB, declined: true, declinedAt: expect.any(Number) } });
    expect(await getPendingDirectInviteMarker(G1, BOB)).toEqual({ inviteeRef: 'ref-bob', pubkey: BOB, declined: true, declinedAt: expect.any(Number) });
    expect(await getPendingDirectInviteMarker(G1, CAROL)).toEqual({ inviteeRef: 'ref-carol', pubkey: CAROL, declined: false });
  });

  it('is scoped to the group: the same inviteeRef in another group is untouched, an unknown ref writes nothing', async () => {
    await recordPendingDirectInvite(G1, BOB, 'same-ref');
    await recordPendingDirectInvite(G2, BOB, 'same-ref');
    expect(await markPendingDirectInviteDeclined(G2, 'same-ref')).toMatchObject({ groupId: G2 });
    expect((await getPendingDirectInviteMarker(G1, BOB))?.declined).toBe(false);
    const before = await entries(raw);
    expect(await markPendingDirectInviteDeclined(G1, 'unknown-ref')).toBeUndefined();
    expect(await markPendingDirectInviteDeclined('no-such-group', 'same-ref')).toBeUndefined();
    expect(await markPendingDirectInviteDeclined(G1, '')).toBeUndefined();
    expect(await entries(raw)).toEqual(before);
  });

  it('is idempotent: a repeated decline returns the same entry and keeps the marker', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref-bob');
    const first = await markPendingDirectInviteDeclined(G1, 'ref-bob');
    const second = await markPendingDirectInviteDeclined(G1, 'ref-bob');
    expect(second).toEqual(first);
    expect(await entries(raw)).toHaveLength(1);
  });

  it('never resurrects a marker cleared meanwhile (clear and mark-declined are serialised per key)', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref-bob');
    // the mark-declined scan has seen the marker, but the clear takes the key chain first: the serialised re-read finds it gone
    const [declined] = await Promise.all([markPendingDirectInviteDeclined(G1, 'ref-bob'), clearPendingDirectInvite(G1, BOB)]);
    expect(declined).toBeUndefined();
    expect(await getPendingDirectInviteMarker(G1, BOB)).toBeUndefined();
    expect(await entries(raw)).toEqual([]);
  });
});

describe('loadDeclinedPendingDirectInvites', () => {
  it('lists only declined record markers of every group, with their group id; clear removes one', async () => {
    await recordPendingDirectInvite(G2, DAVE, 'ref-dave');
    await recordPendingDirectInvite(G1, CAROL, 'ref-carol');
    await recordPendingDirectInvite(G1, BOB, 'ref-bob');
    await markPendingDirectInviteDeclined(G2, 'ref-dave');
    await markPendingDirectInviteDeclined(G1, 'ref-bob');
    const listed = await loadDeclinedPendingDirectInvites();
    expect(listed.map((e) => `${e.groupId}:${e.marker.pubkey}`).sort()).toEqual([`${G1}:${BOB}`, `${G2}:${DAVE}`].sort());
    await clearPendingDirectInvite(G1, BOB);
    expect((await loadDeclinedPendingDirectInvites()).map((e) => e.marker.pubkey)).toEqual([DAVE]);
  });

  it('the injectable store object exposes the real functions', () => {
    expect(pendingDirectInviteMarkerStore.markDeclined).toBe(markPendingDirectInviteDeclined);
    expect(pendingDirectInviteMarkerStore.listDeclined).toBe(loadDeclinedPendingDirectInvites);
    expect(pendingDirectInviteMarkerStore.record).toBe(recordPendingDirectInvite);
    expect(pendingDirectInviteMarkerStore.clearIfRef).toBe(clearPendingDirectInviteIfRef);
    expect(pendingDirectInviteMarkerStore.setPhase).toBe(setPendingDirectInvitePhase);
    expect(pendingDirectInviteMarkerStore.get).toBe(getPendingDirectInviteMarker);
  });
});

describe('phase membership: an unknown phase makes the marker invalid (never coerced to declined)', () => {
  it('PHASES is exactly the three phases and each round-trips through the store', async () => {
    expect([...PHASES].sort()).toEqual(['announce-pending', 'declined', 'removing']);
    for (const phase of ['declined', 'removing', 'announce-pending'] as const) {
      await recordPendingDirectInvite(G1, BOB, 'ref-bob');
      await markPendingDirectInviteDeclined(G1, 'ref-bob');
      expect(await setPendingDirectInvitePhase(G1, BOB, 'ref-bob', phase)).toBe(true);
      expect((await getPendingDirectInviteMarker(G1, BOB))?.phase).toBe(phase);
    }
  });

  it.each(['removed', '', 'DECLINED', 7, null, {}])('stored phase %j: marker ignored, never listed, reported to onInvalid, not touched by writes', async (phase) => {
    const bad = { inviteeRef: 'ref-bob', pubkey: BOB, declined: true, phase };
    await set(markerKey(G1, BOB), bad, raw);
    const invalid: Array<[string, unknown]> = [];
    expect(await getPendingDirectInviteMarker(G1, BOB)).toBeUndefined();
    expect(await loadDeclinedPendingDirectInvites((k, p) => void invalid.push([k, p]))).toEqual([]);
    expect(invalid).toEqual([[markerKey(G1, BOB), phase]]);
    expect(await markPendingDirectInviteDeclined(G1, 'ref-bob')).toBeUndefined();
    expect(await setPendingDirectInvitePhase(G1, BOB, 'ref-bob', 'removing')).toBe(false);
    expect(await clearPendingDirectInviteIfRef(G1, BOB, 'ref-bob')).toBe(false);
    expect((await entries(raw)).find(([k]) => k === markerKey(G1, BOB))?.[1]).toEqual(bad);
  });
});

it('an aborted re-invite transaction leaves the owed notice on the original marker', async () => {
  const sponsor = createSponsorDeclineMarkerStore(CAROL);
  await sponsor.record(G1, BOB, 'ref-old');
  await sponsor.markDeclined(G1, 'ref-old');
  await sponsor.setPhase(G1, BOB, 'ref-old', 'announce-pending');
  const oldMarker = await sponsor.get(G1, BOB);

  const put = IDBObjectStore.prototype.put;
  const transactions: IDBTransaction[] = [];
  const abortHandoff = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    const request = put.call(this, value, key);
    if (key === markerKey(G1, BOB) || Array.isArray(key)) transactions.push(this.transaction);
    if (Array.isArray(key)) this.transaction.abort();
    return request;
  });
  try {
    await expect(sponsor.record(G1, BOB, 'ref-new')).rejects.toBeDefined();
  } finally {
    abortHandoff.mockRestore();
  }
  expect(transactions).toHaveLength(2);
  expect(transactions[0]).toBe(transactions[1]);
  expect(await entries(raw)).toEqual([[markerKey(G1, BOB), oldMarker]]);
});

it('preflight evidence for an earlier marker cannot promote a different removing marker', async () => {
  const sponsor = createSponsorDeclineMarkerStore(CAROL);
  await sponsor.record(G1, BOB, 'ref-old', 'leaf-old');
  await sponsor.markDeclined(G1, 'ref-old');
  await sponsor.setPhase(G1, BOB, 'ref-old', 'removing');
  const removingBeforeInvite = await sponsor.get(G1, BOB);
  expect(removingBeforeInvite?.phase).toBe('removing');

  await sponsor.record(G1, BOB, 'ref-intervening', 'leaf-intervening');
  await sponsor.markDeclined(G1, 'ref-intervening');
  await sponsor.setPhase(G1, BOB, 'ref-intervening', 'removing');
  await sponsor.record(G1, BOB, 'ref-new', 'leaf-new', undefined, false, { removingBeforeInvite });
  expect(await sponsor.listDeclined()).toEqual([]);
  expect(await sponsor.get(G1, BOB)).toMatchObject({ inviteeRef: 'ref-new', declined: false });
});
