import 'fake-indexeddb/auto';
import { createStore, set } from 'idb-keyval';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IssuedDelivery, WelcomeOutcome } from '@941design/marmot';
import {
  clearAllPendingDirectInvites,
  clearPendingDirectInviteIfRef,
  consumePendingDirectInviteMarker,
  createSponsorDeclineMarkerStore,
  getPendingDirectInviteMarker,
  loadOrphanDeclines,
  markerKey,
  ORPHAN_MAX,
  ORPHAN_TTL_MS,
  pendingDirectInviteMarkerStore,
  recordOrphanDecline,
  recordPendingDirectInvite,
  setPendingDirectInvitePhase,
} from '@/src/lib/marmot/pendingDirectInviteStorage';
import {
  createKeyPackageInviter,
  createMarkerRecordingInviter,
  type InviteGroup,
} from '@/src/lib/marmot/invitations';
import { createGroupOpQueue } from '@/src/lib/marmot/send';

const G1 = 'aa'.repeat(32);
const BOB = 'cd'.repeat(32);
const CAROL = 'ef'.repeat(32);
const raw = createStore('few-pending-invite-markers', 'markers');

beforeEach(async () => {
  await clearAllPendingDirectInvites();
});

describe('marker-recording inviter construction', () => {
  it('the marker-recording inviter validates its ports', () => {
    expect(() => createMarkerRecordingInviter({ onRecordedDeclined: () => undefined, inviter: {} as never, store: { record: async () => ({}) as never } })).toThrow(/inviter\.inviteByPubkey/);
    expect(() => createMarkerRecordingInviter({ onRecordedDeclined: () => undefined, inviter: { inviteByPubkey: async () => ({ error: 'already-member' }) }, store: {} as never })).toThrow(/store\.record/);
  });
  it('a missing handler throws at construction (an adopted decline would otherwise never be removed)', () => {
    const deps = { inviter: { inviteByPubkey: async () => ({ error: 'already-member' }) as never }, store: { record: async () => ({}) as never } };
    expect(() => createMarkerRecordingInviter(deps as never)).toThrow(/onRecordedDeclined/);
    expect(() => createMarkerRecordingInviter({ ...deps, onRecordedDeclined: 'x' } as never)).toThrow(/onRecordedDeclined/);
    expect(() => createMarkerRecordingInviter({ ...deps, onRecordedDeclined: () => undefined })).not.toThrow();
  });
});

describe('invite time: inviteeRef -> pubkey is persisted (AC-DECL-1, AC-DEL-2)', () => {
  const outcome = (inviteeRef: string, identity?: Pick<WelcomeOutcome, 'candidateId' | 'expectedCandidateId'>) => ({
    outcome: { ...identity, inviteeRef, pubkey: BOB, status: 'delivered' as const, relays: [] },
    keyPackageEventId: 'k',
    attempts: 1,
  });
  const group = { id: G1 } as never;

  it('records the marker (declined:false, lowercase pubkey) before returning the invite result unchanged', async () => {
    const result = outcome('ref-bob');
    const inviter = createMarkerRecordingInviter({ onRecordedDeclined: () => undefined,
      inviter: { inviteByPubkey: async () => result },
      store: pendingDirectInviteMarkerStore,
    });
    expect(await inviter.inviteByPubkey(group, BOB.toUpperCase())).toBe(result);
    expect(await getPendingDirectInviteMarker(G1, BOB)).toMatchObject({ inviteeRef: 'ref-bob', pubkey: BOB, declined: false });
  });

  it.each<Pick<WelcomeOutcome, 'candidateId' | 'expectedCandidateId'>>([
    { candidateId: 'recorded' },
    { expectedCandidateId: 'predicted' },
    {},
  ])('ignores a ref-only orphan before recording an SDK outcome with IDs %j', async (identity) => {
    const ref = 'reused-ref';
    const store = createSponsorDeclineMarkerStore(CAROL);
    const reads: Array<ReturnType<typeof store.get>> = [];
    const onRecordedDeclined = vi.fn<Parameters<typeof createMarkerRecordingInviter>[0]['onRecordedDeclined']>((groupId, pubkey) => {
      reads.push(store.get(groupId, pubkey));
    });
    const inviter = createMarkerRecordingInviter({
      inviter: { inviteByPubkey: async () => {
        await recordOrphanDecline(G1, ref, Date.now(), CAROL);
        return { outcome: { ...identity, inviteeRef: ref, pubkey: BOB, status: 'retryable', relays: [] }, keyPackageEventId: 'k', attempts: 1 };
      } },
      store,
      onRecordedDeclined,
      now: () => Date.now() - 1_000,
    });

    await inviter.inviteByPubkey(group, BOB.toUpperCase());
    const marker = await store.get(G1, BOB);
    expect(marker).toMatchObject({ inviteeRef: ref, pubkey: BOB, declined: false, ...identity });
    expect(await loadOrphanDeclines()).toMatchObject([{ groupId: G1, inviteeRef: ref }]);
    if (identity.candidateId || identity.expectedCandidateId) {
      expect(onRecordedDeclined.mock.calls).toEqual([[G1, BOB, ref]]);
      expect(await Promise.all(reads)).toEqual([marker]);
    } else {
      expect(onRecordedDeclined).not.toHaveBeenCalled();
      expect(marker).not.toHaveProperty('candidateId');
      expect(marker).not.toHaveProperty('expectedCandidateId');
    }
  });

  it('an error value (no usable key package / already-member) records nothing; a throwing invite propagates', async () => {
    const noPkg = { error: 'no usable key package', reason: 'none-found', attempts: 0 } as never;
    const inviter = createMarkerRecordingInviter({ onRecordedDeclined: () => undefined, inviter: { inviteByPubkey: async () => noPkg }, store: pendingDirectInviteMarkerStore });
    expect(await inviter.inviteByPubkey(group, BOB)).toBe(noPkg);
    expect(await getPendingDirectInviteMarker(G1, BOB)).toBeUndefined();
    const boom = createMarkerRecordingInviter({ onRecordedDeclined: () => undefined, inviter: { inviteByPubkey: async () => { throw new Error('not-admin'); } }, store: pendingDirectInviteMarkerStore });
    await expect(boom.inviteByPubkey(group, BOB)).rejects.toThrow('not-admin');
  });

  it('a failing marker write is reported and the committed invite is returned unchanged', async () => {
    const result = outcome('ref-bob', { candidateId: 'issued' });
    const reported: unknown[] = [];
    const onRecordedDeclined = vi.fn();
    const inviter = createMarkerRecordingInviter({ onRecordedDeclined,
      inviter: { inviteByPubkey: async () => result },
      store: { record: async () => { throw new Error('quota'); } },
      onError: (e) => void reported.push(e),
    });
    expect(await inviter.inviteByPubkey(group, BOB)).toBe(result);
    expect(reported.map((e) => (e as Error).message)).toEqual(['quota']);
    expect(onRecordedDeclined).not.toHaveBeenCalled();
  });
});

describe('invite-time leaf binding', () => {
  it('records the selected KeyPackage leaf even when another leaf appears during the invite', async () => {
    const leaves: string[] = [];
    const group = { id: G1, leaves: () => leaves };
    const inviter = createMarkerRecordingInviter({
      onRecordedDeclined: () => undefined,
      inviter: { inviteByPubkey: async () => {
        leaves.push('leaf-welcome', 'leaf-other');
        return { outcome: { inviteeRef: 'ref-bob', pubkey: BOB, status: 'delivered', relays: [] }, keyPackageEventId: 'k', invitedLeafKey: 'leaf-welcome', attempts: 1 };
      } },
      store: pendingDirectInviteMarkerStore,
    });
    await inviter.inviteByPubkey(group as never, BOB.toUpperCase());
    expect(await getPendingDirectInviteMarker(G1, BOB)).toMatchObject({ inviteeRef: 'ref-bob', pubkey: BOB, declined: false, leafKey: 'leaf-welcome' });
  });
});

describe('invite-operation recovery', () => {
  function setup(invite: InviteGroup['invite']) {
    const store = createSponsorDeclineMarkerStore(CAROL);
    const group: InviteGroup = { id: G1, synced: async () => undefined, leaves: () => [], invite };
    const inviter = createMarkerRecordingInviter({
      inviter: createKeyPackageInviter({
        queue: createGroupOpQueue(),
        lookup: { lookup: async () => ({ ok: true, candidates: [{ id: 'candidate', content: '' } as never], relays: [] }) },
      }),
      store,
      onRecordedDeclined: vi.fn(),
      now: () => 100,
    });
    return { store, group, inviter };
  }

  function delivery(operationRef: string): IssuedDelivery & { operationRef: string; operationId: string } {
    return {
      groupId: G1, recipient: BOB, inviteeRef: 'ref', candidateId: 'initial', welcomeId: 'welcome',
      issuedAt: 101, operationRef, operationId: 'sdk-root', issuance: 'initial',
    };
  }

  it('recovers a lost reply from an issued delivery after reopening the sponsor store', async () => {
    let recorded: ReturnType<typeof delivery> | undefined;
    const { store, group, inviter } = setup(async (_packages, options) => {
      expect(options?.operationRef).toEqual(expect.any(String));
      expect(await store.listInviteOperationRefs()).toEqual(new Set([options?.operationRef]));
      expect(await store.get(G1, BOB)).toBeUndefined();
      recorded = delivery(options!.operationRef!);
      throw new Error('reply lost');
    });

    await expect(inviter.inviteByPubkey(group, BOB.toUpperCase(), { viaJoinRequest: true })).rejects.toThrow('reply lost');
    const reopened = createSponsorDeclineMarkerStore(CAROL.toUpperCase());
    expect(await reopened.listInviteOperationRefs()).toEqual(new Set([recorded?.operationRef]));
    expect(await reopened.bindRecordedDelivery(recorded!, {
      ...recorded!, status: 'current', occupancy: 'occupying', lastKnown: false,
    })).toBe(true);
    expect(await reopened.get(G1, BOB)).toMatchObject({
      candidateId: 'initial', invitedAt: 100, viaJoinRequest: true, sponsorPubkey: CAROL, pubkey: BOB,
    });
    expect(await reopened.listInviteOperationRefs()).toEqual(new Set([recorded?.operationRef]));
  });

  it('a late invite reply cannot recreate the marker after the recorded event and acceptance', async () => {
    const { store, group, inviter } = setup(async (_packages, options) => {
      const recorded = delivery(options!.operationRef!);
      expect(await store.bindRecordedDelivery(recorded, {
        ...recorded, status: 'current', occupancy: 'occupying', lastKnown: false,
      })).toBe(true);
      expect(await consumePendingDirectInviteMarker(G1, BOB, CAROL)).toBe(true);
      return [{
        candidateId: recorded.candidateId, inviteeRef: recorded.inviteeRef, operationRef: recorded.operationRef,
        operationId: recorded.operationId, issuance: recorded.issuance,
        pubkey: BOB, status: 'delivered', relays: [],
      }];
    });
    await expect(inviter.inviteByPubkey(group, BOB)).resolves.toHaveProperty('outcome');
    expect(await store.get(G1, BOB)).toBeUndefined();
    expect(await store.listInviteOperationRefs()).toEqual(new Set());
  });

  it('discards the reservation if membership changes while the operation is being saved', async () => {
    const invite = vi.fn<InviteGroup['invite']>();
    const { store, group, inviter } = setup(invite);
    const prepare = store.prepareInviteOperation;
    let joined = false;
    group.leaves = () => joined ? [{} as never] : [];
    vi.spyOn(store, 'prepareInviteOperation').mockImplementation(async (...args) => {
      await prepare(...args);
      joined = true;
    });

    await expect(inviter.inviteByPubkey(group, BOB)).resolves.toEqual({ error: 'already-member' });
    expect(invite).not.toHaveBeenCalled();
    expect(await store.listInviteOperationRefs()).toEqual(new Set());
  });
});

it('preserves an owed notice when a queued Add verifies the invitee was absent', async () => {
  const sponsor = createSponsorDeclineMarkerStore(CAROL);
  await sponsor.record(G1, BOB, 'ref-old', 'leaf-old');
  await sponsor.markDeclined(G1, 'ref-old');
  await sponsor.setPhase(G1, BOB, 'ref-old', 'removing');

  let delivery: IssuedDelivery | undefined;
  const group: InviteGroup = {
    id: G1,
    synced: async () => undefined,
    leaves: () => [],
    invite: async (_packages, options) => {
      delivery = {
        groupId: G1, recipient: BOB, inviteeRef: 'ref-new', candidateId: 'candidate-new', welcomeId: 'welcome-new',
        issuedAt: 101, operationRef: options?.operationRef, operationId: 'root-new', issuance: 'initial',
      };
      return [{ ...delivery, pubkey: BOB, status: 'delivered', relays: [] }];
    },
  };
  const inviter = createMarkerRecordingInviter({
    inviter: createKeyPackageInviter({
      queue: createGroupOpQueue(),
      lookup: { lookup: async () => ({ ok: true, candidates: [{ id: 'candidate', content: '' } as never], relays: [] }) },
    }),
    store: sponsor,
    onRecordedDeclined: () => undefined,
  });

  expect(await inviter.inviteByPubkey(group, BOB)).toMatchObject({ outcome: { inviteeRef: 'ref-new' } });
  expect(await sponsor.getDeclined(G1, BOB, 'ref-old')).toMatchObject({
    archived: false,
    marker: { phase: 'removing' },
  });
  if (!delivery?.operationId) throw new Error('Expected an issued delivery with lineage');
  expect(await sponsor.bindRecordedDelivery(delivery, {
    groupId: delivery.groupId, operationId: delivery.operationId, inviteeRef: delivery.inviteeRef,
    candidateId: delivery.candidateId, status: 'current', occupancy: 'occupying', lastKnown: false,
  })).toBe(true);
  expect(await sponsor.get(G1, BOB)).toMatchObject({ inviteeRef: 'ref-new', sponsorPubkey: CAROL, declined: false });
  expect(await sponsor.getDeclined(G1, BOB, 'ref-old')).toMatchObject({
    archived: true,
    marker: { inviteeRef: 'ref-old', phase: 'announce-pending' },
  });
});

describe('reference-scoped marker updates', () => {
  it('clearPendingDirectInviteIfRef clears only a record carrying that ref (never a newer, a legacy or an absent marker)', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref-1', `leaf-${BOB.slice(0, 2)}`);
    expect(await clearPendingDirectInviteIfRef(G1, BOB, 'ref-other')).toBe(false);
    expect(await getPendingDirectInviteMarker(G1, BOB)).toBeDefined();
    expect(await clearPendingDirectInviteIfRef(G1, BOB, 'ref-1')).toBe(true);
    expect(await getPendingDirectInviteMarker(G1, BOB)).toBeUndefined();
    expect(await clearPendingDirectInviteIfRef(G1, BOB, 'ref-1')).toBe(false);
    await set(markerKey(G1, CAROL), true, raw);
    expect(await clearPendingDirectInviteIfRef(G1, CAROL, 'ref-1')).toBe(false);
  });

  it('setPendingDirectInvitePhase refuses a marker that is not declined or carries another ref', async () => {
    await recordPendingDirectInvite(G1, BOB, 'ref-1', `leaf-${BOB.slice(0, 2)}`);
    expect(await setPendingDirectInvitePhase(G1, BOB, 'ref-1', 'removing')).toBe(false); // not declined
    await pendingDirectInviteMarkerStore.markDeclined(G1, 'ref-1');
    expect(await setPendingDirectInvitePhase(G1, BOB, 'ref-2', 'removing')).toBe(false);
    expect(await setPendingDirectInvitePhase(G1, BOB, 'ref-1', 'removing')).toBe(true);
    expect((await getPendingDirectInviteMarker(G1, BOB))?.phase).toBe('removing');
  });
});

describe('orphan declines', () => {
  it('a record of a different ref does not consume the orphan; the orphan expires after 7 days and is then not adopted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      await recordOrphanDecline(G1, 'ref-bob');
      expect((await recordPendingDirectInvite(G1, BOB, 'ref-other', `leaf-${BOB.slice(0, 2)}`)).declined).toBe(false);
      expect(await loadOrphanDeclines()).toHaveLength(1);
      vi.setSystemTime(new Date(Date.parse('2026-01-01T00:00:00Z') + ORPHAN_TTL_MS + 1000));
      expect(await loadOrphanDeclines()).toEqual([]);
      expect((await recordPendingDirectInvite(G1, BOB, 'ref-bob', `leaf-${BOB.slice(0, 2)}`)).declined).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is bounded: only the newest ORPHAN_MAX orphans are kept', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i < ORPHAN_MAX + 5; i++) {
        vi.setSystemTime(new Date(1_800_000_000_000 + i * 1000));
        await recordOrphanDecline(G1, `ref-${i}`);
      }
      const kept = (await loadOrphanDeclines()).map((o) => o.inviteeRef);
      expect(kept).toHaveLength(ORPHAN_MAX);
      expect(kept[0]).toBe('ref-5');
      expect(kept[kept.length - 1]).toBe(`ref-${ORPHAN_MAX + 4}`);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('a second record for the same account is serialized after the first', async () => {
  const first = recordPendingDirectInvite(G1, BOB, 'ref-first', `leaf-${BOB.slice(0, 2)}`);
  const second = recordPendingDirectInvite(G1, BOB, 'ref-second', `leaf-${BOB.slice(0, 2)}`);
  await Promise.all([first, second]);
  expect((await getPendingDirectInviteMarker(G1, BOB))?.inviteeRef).toBe('ref-second');
});

it('legacy records adopt an orphan when invitedAt is at or before its arrival or absent', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const t = Date.now();
    await recordOrphanDecline(G1, 'r1');
    expect((await recordPendingDirectInvite(G1, BOB, 'r1', undefined, t + 1)).declined).toBe(false);
    expect(await loadOrphanDeclines()).toEqual([]);
    await recordOrphanDecline(G1, 'r2');
    expect((await recordPendingDirectInvite(G1, BOB, 'r2', undefined, t)).declined).toBe(true);
    await recordOrphanDecline(G1, 'r3');
    expect((await recordPendingDirectInvite(G1, CAROL, 'r3', `leaf-${CAROL.slice(0, 2)}`)).declined).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
