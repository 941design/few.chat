// @vitest-environment node
/**
 * Unit tests for the auto-accept correlation (S12): AC-AUTO-1 (match on sponsor + group, accept exactly once outside the
 * listener frame, consume the request; no match stays pending with zero accepts) and the carried-over AC-AUTO rules
 * (name disambiguation, one record per invitation).
 *
 * The pending view is the REAL `createPendingInvitationView` over a fake library list, and the accept goes through the REAL
 * `createInvitationActions`, so "only an invitation the view shows can be accepted" (a blocked sponsor) is exercised, not
 * stubbed.
 */
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { set, setMany } from 'idb-keyval';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InvitationOutcome, PendingInvitation } from '@941design/marmot';
import {
  createAutoAccept,
  type OutboundRequestRef,
} from '@/src/lib/marmot/invitations/autoAccept';
import { createDenyLayer, createInvitationActions, createPendingInvitationView } from '@/src/lib/marmot/invitations';
import {
  associateOutboundJoinRequestGroup,
  cancelOutboundJoinRequest,
  claimOutboundJoinRequest,
  clearAllOutboundJoinRequests,
  consumeOutboundJoinRequestClaim,
  createOutboundJoinRequestStore,
  getSnapshot,
  loadBoundOutboundJoinRequests,
  loadUnexpiredOutboundJoinRequestsForAdmin,
  loadUnexpiredLinkedOutboundJoinRequests,
  OUTBOUND_JOIN_REQUEST_CAP,
  OUTBOUND_JOIN_REQUEST_TTL_MS,
  releaseOutboundJoinRequestClaim,
  saveOutboundJoinRequest,
} from '@/src/lib/marmot/outboundJoinRequests';
import { noPurge } from './noPurge';

const hex = (n: number) => n.toString(16).padStart(64, '0');
const ADMIN = hex(1);
const OTHER = hex(2);
const ACCOUNT = hex(3);
const SENT_AT = Date.now();

const inv = (id: string, sponsor: string, groupId = `g-${id}`): PendingInvitation => ({
  id, groupId, sponsorAccount: sponsor, sponsors: [sponsor], keyPackageRef: `kp-${id}`, receivedAt: SENT_AT,
});
const rec = (nonce: string, admin: string, groupName: string): OutboundRequestRef => ({
  accountPubkey: ACCOUNT, nonce, adminPubkeyHex: admin, groupName, sentAt: SENT_AT,
});

type OutboundPort = Parameters<typeof createAutoAccept>[0]['outbound'];
const disposeAfterTest: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposeAfterTest.splice(0)) dispose();
  vi.useRealTimers();
});

function setup(opts: {
  list?: PendingInvitation[];
  records?: OutboundRequestRef[];
  names?: Record<string, string>;
  blocked?: string[];
  acceptFails?: boolean;
  consumeFails?: boolean;
  purge?: Partial<typeof noPurge>;
  outbound?: OutboundPort;
  assertLease?: () => void;
  attachJoined?: (groupId: string) => Promise<void>;
  now?: () => number;
  outcomes?: Map<string, InvitationOutcome>;
} = {}) {
  let list = [...(opts.list ?? [])];
  let records = [...(opts.records ?? [])];
  const jobs: Array<() => Promise<void>> = [];
  const accepts: string[] = [];
  const consumed: string[] = [];
  const errors: unknown[] = [];
  const outcomes = opts.outcomes ?? new Map<string, InvitationOutcome>();
  const invitations = {
    outcome: vi.fn(async (id: string): Promise<InvitationOutcome> =>
      outcomes.get(id) ?? { status: list.some((i) => i.id === id) ? 'pending' : 'unknown' }),
    pending: async () => [...list],
    decline: async () => undefined,
    accept: vi.fn(async (id: string) => {
      accepts.push(id);
      if (opts.acceptFails) throw new Error('accept failed');
      const before = outcomes.get(id);
      const groupId = (before?.status === 'joining' ? before.groupId : list.find((i) => i.id === id)?.groupId) ?? `g-${id}`;
      outcomes.set(id, { status: 'joined', groupId, via: 'adoption' });
      list = list.filter((i) => i.id !== id);
      return { id } as never;
    }),
  };
  const blocked = new Set(opts.blocked ?? []);
  const enqueue = (job: () => Promise<void>) => void jobs.push(job);
  const view = createPendingInvitationView({
    invitations,
    denyLayer: createDenyLayer({ loadBlockedPeers: () => blocked }),
    enqueue,
    isTrustedSponsor: () => false,
    now: Date.now,
    onError: (e) => void errors.push(e),
  });
  const purge = { ...noPurge, ...opts.purge };
  const actions = createInvitationActions({ invitations, view, attachGroup: () => undefined, purge, onError: (e) => void errors.push(e) });
  const attachJoined = vi.fn(opts.attachJoined ?? (async (_groupId: string) => undefined));
  const loadUnexpiredForAdmin = vi.fn(async (account: string, admin: string) =>
    records.filter((r) => r.accountPubkey === account && r.adminPubkeyHex === admin));
  const auto = createAutoAccept({
    accountPubkey: ACCOUNT,
    assertLease: opts.assertLease ?? (() => undefined),
    now: opts.now,
    view,
    actions: {
      ...actions,
      resume: (id, groupId, beforeJoin) => purge.withGroupLock(groupId, async () => {
        if (await beforeJoin()) await invitations.accept(id);
      }),
      attachJoined,
    },
    invitations,
    isBlockedSponsor: (sponsor) => blocked.has(sponsor),
    enqueue,
    outbound: opts.outbound ?? {
      loadBound: async (account) => records.filter((r) => r.accountPubkey === account && r.claimedInvitationId !== undefined),
      loadUnexpiredLinked: async () => [],
      loadUnexpiredForAdmin,
      claim: async (account, record, id, match) => {
        const index = records.indexOf(record);
        if (index < 0 || records.some((r) => r.accountPubkey === account &&
          r.nonce !== record.nonce && r.claimedInvitationId === id)) return { kind: 'unavailable' };
        if (record.claimedInvitationId !== undefined) {
          return { kind: record.claimedInvitationId === id ? 'existing' : 'unavailable' };
        }
        const checkedAt = Date.now();
        if (match && records.filter((r) => r.claimedInvitationId === undefined && match(r, checkedAt)).length !== 1) {
          return { kind: 'unavailable' };
        }
        records[index] = { ...record, claimedInvitationId: id };
        return { kind: 'acquired', token: 'test-acquisition' };
      },
      releaseClaim: async () => false,
      consume: async (account, { nonce }, id) => {
        if (opts.consumeFails) throw new Error('idb down');
        const matching = records.filter((r) => r.accountPubkey === account && r.claimedInvitationId === id);
        if (matching.length !== 1 || matching[0].nonce !== nonce) return;
        consumed.push(nonce);
        records = records.filter((r) => r !== matching[0]);
      },
    },
    groupNameOf: (i) => opts.names?.[i.groupId],
    purge,
    onError: (e) => void errors.push(e),
  });
  disposeAfterTest.push(auto.dispose);
  const runJobs = async () => {
    while (jobs.length) await jobs.shift()!();
  };
  const addInvitation = (i: PendingInvitation) => { list = [...list, i]; };
  return { auto, view, actions, attachJoined, jobs, runJobs, accepts, consumed, errors, invitations, outcomes, blocked, loadUnexpiredForAdmin, addInvitation, getRecords: () => records };
}

describe('AC-AUTO-1: correlation on inboxDisposition pending', () => {
  it('a matching invitation is accepted exactly once, outside the listener frame, and the request is consumed', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    // frame-safe: nothing ran in the listener's frame, only a job was enqueued
    expect(t.accepts).toEqual([]);
    expect(t.loadUnexpiredForAdmin).not.toHaveBeenCalled();
    expect(t.jobs).toHaveLength(1);
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
    expect(t.consumed).toEqual(['n1']);
    expect(t.errors).toEqual([]);
  });

  it('a stale pending list does not trigger a second accept after durable adoption', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' }, consumeFails: true });
    // the library list keeps showing the invitation after accept (a lagging read)
    t.invitations.accept.mockImplementation(async (id: string) => {
      t.accepts.push(id);
      t.outcomes.set(id, { status: 'joined', groupId: 'gx', via: 'adoption' });
      return { id } as never;
    });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
    expect(t.getRecords()).toHaveLength(1); // the record was never consumed, yet no second accept
  });

  it('after a successful accept the second matching event finds no record and no invitation: zero further accepts', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
    expect(t.consumed).toEqual(['n1']);
  });

  it('a request of another admin never matches: the invitation stays pending with zero accept calls', async () => {
    const t = setup({ list: [inv('i1', OTHER)], records: [rec('n1', ADMIN, 'Club')] });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(t.consumed).toEqual([]);
    expect((await t.invitations.pending()).map((i) => i.id)).toEqual(['i1']);
  });

  it('no outbound request at all (expired ones are not returned by the store): stays pending', async () => {
    const t = setup({ list: [inv('i1', ADMIN)], records: [] });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual([]);
  });

  it('a different group of the same sponsor stays pending when its name is known and differs (the record is kept)', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'other-group')], records: [rec('n1', ADMIN, 'Club')], names: { 'other-group': 'Chess' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(t.getRecords().map((r) => r.nonce)).toEqual(['n1']);
  });

  it('the name is compared after the invite-context normalisation (case and spacing of the link name do not matter beyond it)', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Book​  Club')], names: { gx: 'Book Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
  });

  it('a known name picks the one matching record among several of the same admin', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Chess'), rec('n2', ADMIN, 'Club')], names: { gx: 'Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
    expect(t.consumed).toEqual(['n2']);
    expect(t.getRecords().map((r) => r.nonce)).toEqual(['n1']);
  });

  it('a known name matching several records is ambiguous: never guesses', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club'), rec('n2', ADMIN, 'Club')], names: { gx: 'Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual([]);
  });

  it('consent: an invitation whose claimed name is unknown is NEVER auto-accepted (even with a single record); it stays a manual card', async () => {
    const t = setup({ list: [inv('i1', ADMIN)], records: [rec('n1', ADMIN, 'Club')] });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(t.consumed).toEqual([]);
    expect(t.getRecords().map((r) => r.nonce)).toEqual(['n1']);
    expect((await t.view.refresh()).map((i) => i.id)).toEqual(['i1']);
  });

  it('invitation first, context later: a matching name accepts exactly once and consumes the record', async () => {
    const names: Record<string, string> = {};
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    names.gx = 'Club';
    t.auto.evaluate();
    await t.runJobs();
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
    expect(t.consumed).toEqual(['n1']);
  });

  it('invitation first, context later: a DIFFERENT name never accepts and keeps the outbound record', async () => {
    const names: Record<string, string> = {};
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    names.gx = 'Totally Different';
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(t.getRecords().map((r) => r.nonce)).toEqual(['n1']);
  });

  it('an unknown name with several records stays pending until the name is known, then the matching one accepts', async () => {
    const names: Record<string, string> = {};
    const many = setup({ list: [inv('i2', ADMIN, 'gy')], records: [rec('n1', ADMIN, 'Chess'), rec('n2', ADMIN, 'Club')], names });
    many.auto.onInboxDisposition({ kind: 'pending' });
    await many.runJobs();
    expect(many.accepts).toEqual([]);
    // the context arrives later: evaluate() re-runs the correlation without a new event
    names.gy = 'Club';
    many.auto.evaluate();
    await many.runJobs();
    expect(many.accepts).toEqual(['i2']);
    expect(many.consumed).toEqual(['n2']);
  });

  it('one record answers one invitation: two invitations of the same admin and name consume the record once', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'ga'), inv('i2', ADMIN, 'gb')], records: [rec('n1', ADMIN, 'Club')], names: { ga: 'Club', gb: 'Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
    expect(t.consumed).toEqual(['n1']);
  });

  it('a blocked sponsor\'s invitation is never auto-accepted: a block beats a correlation', async () => {
    const t = setup({ list: [inv('i1', ADMIN)], records: [rec('n1', ADMIN, 'Club')], blocked: [ADMIN] });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(t.consumed).toEqual([]);
  });

  it('a failed accept keeps the record, is reported, is not remembered (a later event may retry) and the invitation stays pending', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' }, acceptFails: true });
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
    expect(t.consumed).toEqual([]);
    expect(t.getRecords()).toHaveLength(1);
    expect(t.errors.length).toBeGreaterThan(0);
    t.errors.length = 0;
    t.auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual(['i1', 'i1']);
  });

  it('dispose resets the queued flag: idle() settles even though the queued job never ran, and that job later does nothing', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' } });
    t.auto.evaluate();
    expect(t.jobs).toHaveLength(1);
    t.auto.dispose();
    const settled = await Promise.race([t.auto.idle().then(() => 'idle'), new Promise((r) => setTimeout(() => r('hung'), 200))]);
    expect(settled).toBe('idle');
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(t.jobs).toHaveLength(0); // no refresh scheduled after dispose
  });

  it('only the pending disposition triggers it', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' } });
    for (const kind of ['joined', 'already-member', 'rejected', 'deferred', 'no-matching-keypackage']) t.auto.onInboxDisposition({ kind });
    expect(t.jobs).toHaveLength(0);
  });

  it('collapses events while a job is queued (one job, one accept)', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    t.auto.onInboxDisposition({ kind: 'pending' });
    t.auto.evaluate();
    expect(t.jobs).toHaveLength(1);
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
  });

  it('the job\'s last action refreshes the pending view (scheduleRefresh enqueues one more job)', async () => {
    const t = setup({ list: [inv('i1', ADMIN, 'gx')], records: [rec('n1', ADMIN, 'Club')], names: { gx: 'Club' } });
    t.auto.onInboxDisposition({ kind: 'pending' });
    const first = t.jobs.shift()!;
    await first();
    expect(t.jobs).toHaveLength(1); // the view's refresh job
    const before = t.accepts.length;
    await t.runJobs();
    expect(t.accepts.length).toBe(before);
  });

  it('a non-accepting queue (disposed) neither wedges nor throws; a later event can enqueue again', () => {
    let accept = false;
    const calls: number[] = [];
    const auto = createAutoAccept({
      accountPubkey: ACCOUNT,
      assertLease: () => undefined,
      view: { refresh: async () => [], scheduleRefresh: () => undefined },
      actions: { accept: async () => ({}) as never, resume: async () => undefined, attachJoined: async () => undefined },
      invitations: { outcome: async () => ({ status: 'unknown' }) },
      isBlockedSponsor: () => false,
      enqueue: () => { calls.push(1); return accept; },
      outbound: {
        loadBound: async () => [],
        loadUnexpiredLinked: async () => [],
        loadUnexpiredForAdmin: async () => [],
        claim: async () => ({ kind: 'unavailable' }),
        releaseClaim: async () => false,
        consume: async () => undefined,
      },
      groupNameOf: () => undefined,
      purge: noPurge,
    });
    auto.onInboxDisposition({ kind: 'pending' });
    auto.onInboxDisposition({ kind: 'pending' });
    expect(calls).toHaveLength(2); // the first rejection reset the collapse flag
    accept = true;
  });

  it('a throwing outbound store is reported and never blocks the pending fallback', async () => {
    const errors: unknown[] = [];
    const t = setup({ list: [inv('i1', ADMIN)] });
    const auto = createAutoAccept({
      accountPubkey: ACCOUNT,
      assertLease: () => undefined,
      view: t.view,
      actions: { ...t.actions, resume: async () => undefined, attachJoined: t.attachJoined },
      invitations: t.invitations,
      isBlockedSponsor: () => false,
      enqueue: (job) => void t.jobs.push(job),
      outbound: {
        loadBound: async () => [],
        loadUnexpiredLinked: async () => [],
        loadUnexpiredForAdmin: async () => { throw new Error('idb down'); },
        claim: async () => ({ kind: 'unavailable' }),
        releaseClaim: async () => false,
        consume: async () => undefined,
      },
      groupNameOf: () => undefined,
      purge: noPurge,
      onError: (e) => void errors.push(e),
    });
    auto.onInboxDisposition({ kind: 'pending' });
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(errors.map((e) => (e as Error).message)).toEqual(['idb down']);
  });
});

describe('durable outbound consent over IndexedDB', () => {
  const original = inv('i1', ADMIN, 'gx');
  const other = inv('i2', ADMIN, 'gy');
  const outbound = {
    loadBound: loadBoundOutboundJoinRequests,
    loadUnexpiredLinked: loadUnexpiredLinkedOutboundJoinRequests,
    loadUnexpiredForAdmin: loadUnexpiredOutboundJoinRequestsForAdmin,
    // The sponsor argument is dropped: these tests model claims that carry no `claimedSponsor` (legacy claims, which resume on `admin=`).
    claim: (account: string, record: Parameters<typeof claimOutboundJoinRequest>[1], id: string, match?: Parameters<typeof claimOutboundJoinRequest>[3], groupId?: string, _sponsor?: string) =>
      claimOutboundJoinRequest(account, record, id, match, groupId),
    releaseClaim: releaseOutboundJoinRequestClaim,
    consume: consumeOutboundJoinRequestClaim,
  };
  const options = { names: { gx: 'Club', gy: 'Club' }, outbound };

  it('recovers ambiguous SDK replies across restarts with one adoption of the exact bound Welcome', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.boolean(), fc.integer({ min: 1, max: 3 }),
      async (incompleteCalls, loseCommittedReply, duplicateEvents) => {
        await clearAllOutboundJoinRequests();
        const consent = rec('join', ADMIN, 'Club');
        const unrelated = rec('other', OTHER, 'Unrelated');
        await saveOutboundJoinRequest(consent);
        await saveOutboundJoinRequest(unrelated);
        const outcomes = new Map<string, InvitationOutcome>();
        const port = { ...outbound, claim: claimOutboundJoinRequest };
        const calls: string[] = [];
        let adoptions = 0;
        for (let attempt = 0; attempt <= incompleteCalls; attempt++) {
          const t = setup({ ...options, outbound: port, outcomes, list: attempt === 0 ? [original] : [other, original] });
          t.invitations.accept.mockImplementation(async id => {
            calls.push(id);
            expect(await port.loadBound(ACCOUNT)).toMatchObject([{
              nonce: consent.nonce, claimedInvitationId: original.id, claimedGroupId: original.groupId, claimedSponsor: ADMIN,
            }]);
            if (attempt < incompleteCalls) throw new Error('incomplete SDK accept');
            adoptions++;
            outcomes.set(id, { status: 'joined', via: 'adoption', groupId: original.groupId });
            if (loseCommittedReply) {
              t.auto.dispose(); // stop before the coordinator can observe the committed outcome
              throw new Error('reply lost');
            }
            return { id } as never;
          });
          for (let i = 0; i < duplicateEvents; i++) t.auto.onInboxDisposition({ kind: 'pending' });
          await t.runJobs();
          t.auto.dispose();
          if (attempt < incompleteCalls) {
            // A stale same-name card or contradictory SDK outcome must not redirect this binding.
            const wrong = setup({ ...options, outbound: port, outcomes: new Map([[original.id,
              { status: 'joined', via: 'adoption', groupId: other.groupId }]]), list: [other] });
            await wrong.auto.reconcileJoinedAtStartup();
            expect(wrong.attachJoined).not.toHaveBeenCalled();
            expect(await port.loadBound(ACCOUNT)).toHaveLength(1);
            wrong.auto.dispose();
          }
        }
        const restarted = setup({ ...options, outbound: port, outcomes, list: [other, original] });
        await restarted.auto.reconcileJoinedAtStartup();
        restarted.auto.evaluate();
        await restarted.runJobs();
        expect(calls).toEqual(Array(incompleteCalls + 1).fill(original.id));
        expect(adoptions).toBe(1);
        expect(restarted.accepts).toEqual([]);
        expect(await port.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([]);
        expect(await port.loadUnexpiredForAdmin(ACCOUNT, OTHER)).toEqual([unrelated]);
        restarted.auto.dispose();
      }), { seed: 55801, numRuns: 200 });
  }, 30_000);

  it('reclaims capacity from a terminal binding while preserving uncertain claims', async () => {
    await clearAllOutboundJoinRequests();
    const rows = Array.from({ length: OUTBOUND_JOIN_REQUEST_CAP }, (_, index) => ({
      ...rec(`prior-${index}`, ADMIN, 'Club'),
      claimedInvitationId: `welcome-${index}`,
    }));
    await setMany(rows.map((row) => [[ACCOUNT, row.nonce], row]), createOutboundJoinRequestStore());
    const fresh = rec('new-request', ADMIN, 'Club');
    expect(await saveOutboundJoinRequest(fresh)).toBe(false);
    expect(await outbound.loadBound(ACCOUNT)).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP);

    const t = setup({ ...options, outcomes: new Map<string, InvitationOutcome>([
      ['welcome-0', { status: 'not-joined', reason: 'rejected' }],
      ['welcome-1', { status: 'indeterminate' }],
    ]) });
    await t.auto.reconcileJoinedAtStartup();
    expect(await saveOutboundJoinRequest(fresh)).toBe(true);

    const bound = await outbound.loadBound(ACCOUNT);
    expect(bound).toHaveLength(OUTBOUND_JOIN_REQUEST_CAP - 1);
    expect(bound).toContainEqual(rows[1]);
    expect(bound).not.toContainEqual(rows[0]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toContainEqual(fresh);
    expect(t.accepts).toEqual([]);
    expect(t.attachJoined).not.toHaveBeenCalled();
  });

  it('repairs a genuinely pending legacy binding without a current sponsor context', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('pending-legacy', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    await outbound.claim(ACCOUNT, record, original.id);
    const t = setup({ list: [original], outbound: { ...outbound, associateGroup: associateOutboundJoinRequestGroup } });

    const getAll = IDBObjectStore.prototype.getAll;
    const read = vi.spyOn(IDBObjectStore.prototype, 'getAll');
    read.mockImplementationOnce(function (this: IDBObjectStore) { return getAll.call(this); });
    read.mockImplementationOnce(() => { throw new Error('snapshot read failed'); });
    try { await t.auto.reconcileJoinedAtStartup(); }
    finally { read.mockRestore(); }
    expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toEqual([
      { ...record, claimedInvitationId: original.id, claimedGroupId: original.groupId },
    ]);
    expect(getSnapshot()).toMatchObject([{ nonce: record.nonce, claimedGroupId: original.groupId }]);
    expect(t.accepts).toEqual([]);
  });

  it('refuses automatic adoption if cancellation commits after the claim write', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('canceled-after-claim', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    const t = setup({
      ...options, list: [original],
      outbound: {
        ...outbound,
        claim: async (...args) => {
          const result = await outbound.claim(...args);
          expect(result.kind).toBe('acquired');
          await cancelOutboundJoinRequest(record.nonce, ACCOUNT);
          return result;
        },
      },
    });

    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(await t.view.refresh()).toEqual([original]);
    expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toEqual([]);
  });

  it('refuses the SDK handoff if sponsor context expires during the final binding read', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('expired-context-at-handoff', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    const names: Record<string, string> = { gx: 'Club' };
    let reads = 0;
    const t = setup({
      names, list: [original],
      outbound: { ...outbound, loadBound: async (owner) => {
        const bound = await outbound.loadBound(owner);
        if (++reads === 3) delete names.gx;
        return bound;
      } },
    });
    t.auto.evaluate();
    await t.runJobs();
    expect(reads).toBe(3);
    expect(t.accepts).toEqual([]);
    expect(await t.view.refresh()).toEqual([original]);
    expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toEqual([]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([record]);
  });

  it('allows cancellation after the SDK handoff while adoption is still in flight', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('cancel-after-handoff', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    const t = setup({ ...options, list: [original] });
    const accept = t.invitations.accept.getMockImplementation()!;
    let sdkStarted!: () => void;
    let finishSdk!: () => void;
    const started = new Promise<void>((resolve) => { sdkStarted = resolve; });
    const release = new Promise<void>((resolve) => { finishSdk = resolve; });
    t.invitations.accept.mockImplementation(async (id) => {
      sdkStarted();
      await release;
      return accept(id);
    });
    t.auto.evaluate();
    const running = t.runJobs();
    try {
      await started;
      await cancelOutboundJoinRequest(record.nonce, ACCOUNT);
      expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toEqual([]);
    } finally {
      finishSdk();
      await running;
      t.auto.dispose();
    }
  });

  it.each([false, true])('checks a late matching send inside the claim transaction (sent after Welcome: %s)', async (late) => {
    await clearAllOutboundJoinRequests();
    const record = rec('original-send', ADMIN, 'Club');
    const concurrent = { ...rec('late-persisted', ADMIN, 'Club\n'), sentAt: SENT_AT + Number(late) };
    await saveOutboundJoinRequest(record);
    const t = setup({
      ...options,
      list: [original],
      outbound: {
        ...outbound,
        claim: async (...args) => {
          await saveOutboundJoinRequest(concurrent);
          return outbound.claim(...args);
        },
      },
    });
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual(late ? [original.id] : []);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual(late ? [concurrent] : [concurrent, record]);
  });

  it.each([false, true])('keeps the first binding after a failed accept and a context rename (expired: %s)', async (expired) => {
    await clearAllOutboundJoinRequests();
    const first = { ...rec('first', ADMIN, 'Club'), sentAt: SENT_AT - 1 };
    const second = rec('second', ADMIN, 'Chess');
    await saveOutboundJoinRequest(first);
    await saveOutboundJoinRequest(second);
    const names = { gx: 'Club' };
    const t = setup({ ...options, names, list: [original] });
    t.invitations.accept.mockImplementationOnce(async () => { throw new Error('accept interrupted'); });
    t.auto.evaluate();
    await t.runJobs();
    const bound = { ...first, claimedInvitationId: original.id, claimedGroupId: original.groupId };
    expect(await outbound.loadBound(ACCOUNT)).toEqual([bound]);
    expect(await t.invitations.outcome(original.id)).toEqual({ status: 'pending' });

    const clock = vi.spyOn(Date, 'now');
    if (expired) clock.mockReturnValue(first.sentAt + OUTBOUND_JOIN_REQUEST_TTL_MS);
    try {
      names.gx = 'Chess';
      expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toContainEqual(second);
      if (expired) expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([second]);
      t.auto.evaluate();
      await t.runJobs();
      expect(t.invitations.accept).toHaveBeenCalledTimes(1);
      expect(await outbound.claim(ACCOUNT, second, original.id)).toEqual({ kind: 'unavailable' });
      expect(await outbound.loadBound(ACCOUNT)).toEqual([bound]);

      if (!expired) {
        names.gx = 'Club';
        t.auto.evaluate();
        await t.runJobs();
        expect(t.invitations.accept).toHaveBeenCalledTimes(2);
        expect(await outbound.loadBound(ACCOUNT)).toEqual([]);
        expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([second]);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('retains ambiguous legacy bindings across pending, joining, and joined outcomes', async () => {
    await clearAllOutboundJoinRequests();
    const first = { ...rec('legacy-a', ADMIN, 'Club'), claimedInvitationId: original.id };
    const second = { ...rec('legacy-b', ADMIN, 'Chess'), claimedInvitationId: original.id };
    const store = createOutboundJoinRequestStore();
    await set([ACCOUNT, first.nonce], first, store);
    await set([ACCOUNT, second.nonce], second, store);

    const t = setup({ ...options, list: [original] });
    const outcomes: InvitationOutcome[] = [
      { status: 'pending' },
      { status: 'joining', groupId: original.groupId },
      { status: 'joined', groupId: original.groupId, via: 'adoption' },
    ];
    for (const outcome of outcomes) {
      t.outcomes.set(original.id, outcome);
      t.auto.evaluate();
      await t.runJobs();
    }
    expect(t.invitations.accept).not.toHaveBeenCalled();
    expect(t.attachJoined).not.toHaveBeenCalled();
    expect(await outbound.claim(ACCOUNT, first, original.id)).toEqual({ kind: 'unavailable' });
    await Promise.all([outbound.consume(ACCOUNT, first, original.id), outbound.consume(ACCOUNT, second, original.id)]);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([first, second]);
  });

  it('consumes a committed claim at startup after disposal interrupted cleanup and pending lost the Welcome', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('interrupted', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    const first = setup({ ...options, list: [original] });
    const accept = first.invitations.accept.getMockImplementation()!;
    first.invitations.accept.mockImplementation(async (id) => {
      const handle = await accept(id);
      first.auto.dispose();
      return handle;
    });
    first.auto.evaluate();
    await first.runJobs();
    expect(await first.invitations.pending()).toEqual([]);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([{ ...record, claimedInvitationId: original.id, claimedGroupId: original.groupId }]);

    const restarted = setup({ ...options, list: [other], outcomes: first.outcomes });
    restarted.auto.evaluate();
    await restarted.runJobs();
    expect(restarted.accepts).toEqual([]);
    expect(restarted.attachJoined).toHaveBeenCalledExactlyOnceWith(original.groupId);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([]);
    expect(await restarted.view.refresh()).toEqual([other]);
  });

  it.each(['recover', 'dispose', 'lease lost'] as const)(
    'retries durable recovery at the capped delay without starting pending work (%s)',
    async (end) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await clearAllOutboundJoinRequests();
      const record = rec('durable-retry', ADMIN, 'Club');
      const unrelated = rec('unrelated', ADMIN, 'Chess');
      await saveOutboundJoinRequest(record);
      await outbound.claim(ACCOUNT, record, original.id);
      await saveOutboundJoinRequest(unrelated);
      let leaseHeld = true;
      const t = setup({
        ...options,
        names: { gx: 'Club', gy: 'Chess' },
        outcomes: new Map([[original.id, { status: 'joined', groupId: original.groupId, via: 'adoption' }]]),
        assertLease: () => { if (!leaseHeld) throw new Error('lease lost'); },
      });
      t.invitations.outcome.mockRejectedValueOnce(new Error('outcome temporarily unavailable'));
      t.attachJoined.mockRejectedValue(new Error('overlay temporarily unavailable'));

      // Start with the bound outcome only. A matching pending Welcome arrives during the outage.
      t.auto.evaluate();
      await t.runJobs();
      t.addInvitation(other);
      expect(await outbound.loadBound(ACCOUNT)).toEqual([{ ...record, claimedInvitationId: original.id }]);

      for (const delay of [1_000, 5_000, 30_000, 120_000, 120_000]) {
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(delay);
        await t.runJobs();
      }
      expect(t.attachJoined).toHaveBeenCalledTimes(5);
      expect(t.invitations.outcome).toHaveBeenCalledTimes(6);
      t.attachJoined.mockResolvedValue(undefined);
      if (end === 'dispose') t.auto.dispose();
      if (end === 'lease lost') leaseHeld = false;
      await vi.advanceTimersByTimeAsync(120_000);
      await t.runJobs();

      expect(vi.getTimerCount()).toBe(0);
      expect(t.invitations.accept).not.toHaveBeenCalled();
      expect(t.attachJoined).toHaveBeenCalledTimes(end === 'recover' ? 6 : 5);
      expect(await outbound.loadBound(ACCOUNT)).toEqual(end === 'recover' ? [] : [{ ...record, claimedInvitationId: original.id }]);
      expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toContainEqual(unrelated);
    },
  );

  it.each(['accept reply', 'outcome read', 'overlay write', 'lease loss'] as const)(
    'recovers a committed join after %s fails without accepting again',
    async (failure) => {
      await clearAllOutboundJoinRequests();
      const record = rec('committed-before-error', ADMIN, 'Club');
      const bound = { ...record, claimedInvitationId: original.id, claimedGroupId: original.groupId };
      await saveOutboundJoinRequest(record);
      const error = new Error(failure);
      let attempt = 0;
      let leaseHeld = true;
      const t = setup({
        ...options,
        list: [original],
        assertLease: () => { if (!leaseHeld) throw error; },
        attachJoined: async () => {
          expect(await outbound.loadBound(ACCOUNT)).toEqual([bound]);
          if (++attempt !== 1) return;
          if (failure === 'overlay write') throw error;
          if (failure === 'lease loss') leaseHeld = false;
        },
      });
      const accept = t.invitations.accept.getMockImplementation()!;
      t.invitations.accept.mockImplementation(async (id) => {
        const handle = await accept(id);
        if (failure === 'accept reply') throw error;
        if (failure === 'outcome read') t.invitations.outcome.mockRejectedValueOnce(error);
        return handle;
      });

      t.auto.evaluate();
      await t.runJobs();
      expect(t.errors).toEqual([error]);
      expect(await outbound.loadBound(ACCOUNT)).toEqual(failure === 'accept reply' ? [] : [bound]);
      expect(t.attachJoined).toHaveBeenCalledTimes(failure === 'outcome read' ? 0 : 1);

      leaseHeld = true;
      t.auto.evaluate();
      await t.runJobs();
      expect(t.accepts).toEqual([original.id]);
      const repairs = failure === 'overlay write' || failure === 'lease loss' ? 2 : 1;
      expect(t.attachJoined.mock.calls).toEqual(Array.from({ length: repairs }, () => [original.groupId]));
      expect(await outbound.loadBound(ACCOUNT)).toEqual([]);
    },
  );

  it('leaves a kept-out claim bound even when both Welcomes return the same group handle', async () => {
    await clearAllOutboundJoinRequests();
    const firstRecord = rec('first-send', ADMIN, 'Club');
    const secondRecord = rec('second-send', ADMIN, 'Club');
    await saveOutboundJoinRequest(firstRecord);
    const first = setup({ ...options, list: [original] });
    const handle = { id: original.groupId } as never;
    const accept = first.invitations.accept.getMockImplementation()!;
    first.invitations.accept.mockImplementation(async (id) => {
      await accept(id);
      return handle;
    });
    first.auto.evaluate();
    await first.runJobs();
    expect(first.accepts).toEqual([original.id]);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([]);

    await saveOutboundJoinRequest(secondRecord);
    const competing = { ...other, groupId: original.groupId };
    const restarted = setup({ ...options, list: [competing], outcomes: first.outcomes });
    const acceptCompeting = restarted.invitations.accept.getMockImplementation()!;
    restarted.invitations.accept.mockImplementation(async (id) => {
      await acceptCompeting(id);
      restarted.outcomes.set(id, { status: 'not-joined', reason: 'kept-out', groupId: original.groupId });
      return handle;
    });
    restarted.auto.evaluate();
    await restarted.runJobs();
    expect(restarted.accepts).toEqual([competing.id]);
    expect(restarted.attachJoined).not.toHaveBeenCalled();
    restarted.addInvitation(inv('third', ADMIN, original.groupId));
    restarted.auto.evaluate();
    await restarted.runJobs();
    expect(restarted.accepts).toEqual([competing.id]);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([{ ...secondRecord, claimedInvitationId: competing.id, claimedGroupId: competing.groupId }]);
  });

  it.each(['resume', 'blocked', 'canceled', 'expired', 'lease lost', 'indeterminate', 'joined'] as const)(
    'rechecks a joining Welcome inside the group lock (%s)',
    async (change) => {
      await clearAllOutboundJoinRequests();
      const record = rec('interrupted-join', ADMIN, 'Club');
      await saveOutboundJoinRequest(record);
      expect(await outbound.claim(ACCOUNT, record, original.id)).toMatchObject({ kind: 'acquired' });
      const outcomes = new Map<string, InvitationOutcome>([
        [original.id, { status: 'joining', groupId: original.groupId }],
      ]);
      let now = record.sentAt;
      let leaseHeld = true;
      const t = setup({
        outbound,
        outcomes,
        now: () => now,
        assertLease: () => { if (!leaseHeld) throw new Error('lease lost'); },
        purge: {
          withGroupLock: async (groupId, join) => {
            expect(groupId).toBe(original.groupId);
            if (change === 'blocked') t.blocked.add(ADMIN);
            if (change === 'canceled') await cancelOutboundJoinRequest(record.nonce, ACCOUNT);
            if (change === 'expired') now += OUTBOUND_JOIN_REQUEST_TTL_MS;
            if (change === 'lease lost') leaseHeld = false;
            if (change === 'indeterminate') outcomes.set(original.id, { status: 'indeterminate' });
            if (change === 'joined') outcomes.set(original.id, { status: 'joined', groupId, via: 'adoption' });
            return join();
          },
        },
      });
      expect(await t.invitations.pending()).toEqual([]);
      t.auto.evaluate();
      await t.runJobs();
      expect(t.accepts).toEqual(change === 'resume' ? [original.id] : []);
      if (change === 'joined') {
        t.auto.evaluate();
        await t.runJobs();
        expect(t.accepts).toEqual([]);
      }
      expect(await outbound.loadBound(ACCOUNT)).toEqual(
        ['resume', 'canceled', 'joined'].includes(change) ? [] : [{
          ...record, claimedInvitationId: original.id, ...(change === 'blocked' ? { claimedGroupId: original.groupId } : {}),
        }],
      );
    },
  );

  it('isolates same-nonce consent, legacy cancellation, and targeted reset by account', async () => {
    await clearAllOutboundJoinRequests();
    const { accountPubkey: _, ...legacy } = rec('same-nonce', ADMIN, 'Club');
    const first = { ...legacy, accountPubkey: ACCOUNT };
    const second = { ...legacy, accountPubkey: OTHER };
    await saveOutboundJoinRequest(legacy);
    await saveOutboundJoinRequest(second);
    expect(getSnapshot()).toEqual([legacy, second]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([]);
    const t = setup({ ...options, list: [original] });
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual([]);

    await saveOutboundJoinRequest(first);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([first]);
    expect(await outbound.loadUnexpiredForAdmin(OTHER, ADMIN)).toEqual([second]);
    expect(await outbound.claim(OTHER, first, original.id)).toEqual({ kind: 'unavailable' });
    expect(await outbound.claim(ACCOUNT, first, original.id)).toMatchObject({ kind: 'acquired' });
    expect(await outbound.claim(OTHER, second, other.id)).toMatchObject({ kind: 'acquired' });
    expect(await outbound.loadBound(ACCOUNT)).toEqual([{ ...first, claimedInvitationId: original.id }]);
    await outbound.consume(OTHER, first, original.id);

    await cancelOutboundJoinRequest(legacy.nonce);
    expect(await loadUnexpiredOutboundJoinRequestsForAdmin(ADMIN)).toEqual([]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([{ ...first, claimedInvitationId: original.id }]);
    await saveOutboundJoinRequest(legacy);
    await clearAllOutboundJoinRequests(ACCOUNT);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([]);
    expect(await loadUnexpiredOutboundJoinRequestsForAdmin(ADMIN)).toEqual([legacy]);

    await saveOutboundJoinRequest(first);
    await cancelOutboundJoinRequest(first.nonce, ACCOUNT);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([]);
    await clearAllOutboundJoinRequests(ACCOUNT, true);
    expect(await loadUnexpiredOutboundJoinRequestsForAdmin(ADMIN)).toEqual([]);
    expect(getSnapshot()).toMatchObject([{ ...second }]);
    expect(await outbound.loadUnexpiredForAdmin(OTHER, ADMIN)).toEqual([{ ...second, claimedInvitationId: other.id }]);
  });

  it('leaves a Welcome received before the request pending and accepts a later one', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('newer-send', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    const old = { ...original, receivedAt: record.sentAt - 1 };
    const t = setup({ ...options, list: [old, other] });
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual([other.id]);
    expect(await t.view.refresh()).toEqual([old]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([]);
  });

  it.each(['canceled', 'replaced', 'ambiguous', 'lease lost'] as const)(
    'rechecks eligibility inside the group lock when consent is %s',
    async (change) => {
      await clearAllOutboundJoinRequests();
      const record = rec('waiting-for-lock', ADMIN, 'Club');
      await saveOutboundJoinRequest(record);
      let leaseHeld = true;
      const t = setup({
        ...options,
        list: [original],
        assertLease: () => { if (!leaseHeld) throw new Error('lease lost'); },
        purge: {
          withGroupLock: async (_groupId, join) => {
            switch (change) {
              case 'canceled': await cancelOutboundJoinRequest(record.nonce, ACCOUNT); break;
              case 'replaced': await saveOutboundJoinRequest({ ...record, sentAt: record.sentAt - 1 }); break;
              case 'ambiguous': await saveOutboundJoinRequest({ ...record, nonce: 'second-request' }); break;
              case 'lease lost': leaseHeld = false; break;
            }
            return join();
          },
        },
      });
      t.auto.evaluate();
      await t.runJobs();
      expect(t.accepts).toEqual([]);
      expect(await t.view.refresh()).toEqual([original]);
      const unclaimed = await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN);
      expect(unclaimed.some((candidate) => candidate.claimedInvitationId !== undefined)).toBe(false);
    },
  );

  it('rejects consent that reaches the exact TTL boundary while its claim commits', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('expires-during-claim', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    let now = record.sentAt + OUTBOUND_JOIN_REQUEST_TTL_MS - 1;
    const t = setup({
      ...options,
      list: [original],
      now: () => now,
      outbound: {
        ...outbound,
        claim: async (...args) => {
          const claimed = await outbound.claim(...args);
          now += 1;
          return claimed;
        },
      },
    });
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual([]);
    expect(await t.view.refresh()).toEqual([original]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([record]);
  });

  it.each(['name changed', 'disposed', 'lease lost', 'existing claim'] as const)(
    'uses the acquisition and the lease to decide whether to release after a final veto (%s)',
    async (change) => {
      await clearAllOutboundJoinRequests();
      const record = rec('vetoed-after-claim', ADMIN, 'Club');
      await saveOutboundJoinRequest(record);
      if (change === 'existing claim') {
        expect(await outbound.claim(ACCOUNT, record, original.id)).toMatchObject({ kind: 'acquired' });
      }
      const names = { ...options.names };
      let leaseHeld = true;
      const releaseClaim = vi.fn(outbound.releaseClaim);
      const t = setup({
        ...options,
        names,
        list: [original],
        assertLease: () => { if (!leaseHeld) throw new Error('lease lost'); },
        outbound: {
          ...outbound,
          claim: async (...args) => {
            const result = await outbound.claim(...args);
            if (change === 'lease lost') leaseHeld = false;
            else if (change === 'disposed') t.auto.dispose();
            else names.gx = 'Chess';
            return result;
          },
          releaseClaim,
        },
      });
      t.auto.evaluate();
      await t.runJobs();
      expect(t.accepts).toEqual([]);
      const preserved = change === 'lease lost' || change === 'existing claim';
      expect(releaseClaim).toHaveBeenCalledTimes(preserved ? 0 : 1);
      expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([
        preserved ? { ...record, claimedInvitationId: original.id, claimedGroupId: original.groupId } : record,
      ]);
      if (change === 'lease lost') {
        expect(t.errors).toContainEqual(expect.objectContaining({
          message: expect.stringContaining('Could not release'),
          cause: expect.objectContaining({ message: 'lease lost' }),
        }));
      }
    },
  );

  it.each([
    { failure: 'accept', deleteAttempts: 0, errors: 1 },
    { failure: 'transient delete', deleteAttempts: 2, errors: 1 },
    { failure: 'persistent delete', deleteAttempts: 2, errors: 2 },
    { failure: 'lease loss after failed delete', deleteAttempts: 1, errors: 2 },
  ])('handles $failure without reusing consent', async ({ failure, deleteAttempts, errors }) => {
    await clearAllOutboundJoinRequests();
    const record = rec('durable', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    let leaseHeld = true;
    const first = setup({
      ...options,
      list: [original],
      acceptFails: failure === 'accept',
      assertLease: () => { if (!leaseHeld) throw new Error('lease lost'); },
    });
    const accept = first.invitations.accept.getMockImplementation()!;
    first.invitations.accept.mockImplementation(async (id) => {
      expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([{ ...record, claimedInvitationId: id, claimedGroupId: original.groupId }]);
      expect(getSnapshot()).toEqual([expect.objectContaining({ nonce: record.nonce, claimedGroupId: original.groupId })]);
      return accept(id);
    });
    const deleteRow = IDBObjectStore.prototype.delete;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete');
    function abortDelete(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      const request = deleteRow.call(this, key);
      this.transaction.abort();
      if (failure === 'lease loss after failed delete') leaseHeld = false;
      return request;
    }
    if (failure === 'persistent delete') {
      deleteSpy.mockImplementation(abortDelete);
    } else if (failure !== 'accept') {
      deleteSpy.mockImplementationOnce(abortDelete);
    }
    try {
      first.auto.evaluate();
      await first.runJobs();
      expect(first.accepts).toEqual(['i1']);
      expect(deleteSpy).toHaveBeenCalledTimes(deleteAttempts);
      expect(first.errors).toHaveLength(errors);
    } finally {
      deleteSpy.mockRestore();
      first.auto.dispose();
    }

    if (failure === 'transient delete') {
      expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([]);
      expect(getSnapshot()).toEqual([]);
      return;
    }
    expect(getSnapshot()).toEqual([expect.objectContaining({ nonce: record.nonce, claimedGroupId: original.groupId })]);
    const restarted = setup({ ...options, list: [other] });
    restarted.auto.evaluate();
    await restarted.runJobs();
    expect(restarted.accepts).toEqual([]);
    expect(await restarted.view.refresh()).toEqual([other]);
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([{ ...record, claimedInvitationId: 'i1', claimedGroupId: original.groupId }]);

    if (failure === 'accept') {
      restarted.addInvitation(original);
      restarted.auto.evaluate();
      await restarted.runJobs();
      expect(restarted.accepts).toEqual(['i1']);
      expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([]);
      expect(getSnapshot()).toEqual([]);
    }
  });

  it('leaves the invitation available for manual acceptance if the claim transaction aborts', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('aborted', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    const t = setup({ ...options, list: [original] });
    const put = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });
    try {
      t.auto.evaluate();
      await t.runJobs();
      expect(t.accepts).toEqual([]);
      expect(t.errors).toHaveLength(1);
      expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([record]);
      await t.actions.accept(original.id);
      expect(t.accepts).toEqual(['i1']);
    } finally {
      putSpy.mockRestore();
    }
  });

  it('serializes conflicting claims and protects a replacement send from stale cleanup', async () => {
    await clearAllOutboundJoinRequests();
    const record = rec('concurrent', ADMIN, 'Club');
    await saveOutboundJoinRequest(record);
    const claims = await Promise.all([outbound.claim(ACCOUNT, record, 'i1'), outbound.claim(ACCOUNT, record, 'i2')]);
    expect(claims).toEqual([{ kind: 'acquired', token: expect.any(String) }, { kind: 'unavailable' }]);
    const [first] = claims;
    if (first.kind !== 'acquired') throw new Error('expected a new claim');
    expect(await outbound.claim(ACCOUNT, record, 'i1')).toEqual({ kind: 'existing' });
    expect(await outbound.releaseClaim(OTHER, record, 'i1', first.token)).toBe(false);
    expect(await outbound.releaseClaim(ACCOUNT, record, 'i2', first.token)).toBe(false);
    expect(await outbound.releaseClaim(ACCOUNT, record, 'i1', first.token)).toBe(true);
    expect(await outbound.claim(ACCOUNT, record, 'i1')).toMatchObject({ kind: 'acquired' });
    expect(await outbound.releaseClaim(ACCOUNT, record, 'i1', first.token)).toBe(false);
    await outbound.consume(ACCOUNT, record, 'i2');
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([{ ...record, claimedInvitationId: 'i1' }]);

    const replacement = { ...record, sentAt: record.sentAt + 1 };
    await saveOutboundJoinRequest(replacement);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([{ ...record, claimedInvitationId: 'i1' }]);
    await cancelOutboundJoinRequest(record.nonce, ACCOUNT);
    await saveOutboundJoinRequest(replacement);
    expect(await outbound.claim(ACCOUNT, record, 'i2')).toEqual({ kind: 'unavailable' });
    expect(await outbound.claim(ACCOUNT, replacement, 'i1')).toMatchObject({ kind: 'acquired' });
    await outbound.consume(ACCOUNT, record, 'i1');
    expect(await outbound.loadUnexpiredForAdmin(ACCOUNT, ADMIN)).toEqual([{ ...replacement, claimedInvitationId: 'i1' }]);
  });

  it('allows one claim per account and Welcome when different sends race', async () => {
    await clearAllOutboundJoinRequests();
    const first = rec('racing-a', ADMIN, 'Club');
    const second = rec('racing-b', OTHER, 'Chess');
    const otherAccount = { ...second, accountPubkey: OTHER };
    await saveOutboundJoinRequest(first);
    await saveOutboundJoinRequest(second);
    await saveOutboundJoinRequest(otherAccount);
    const results = await Promise.all([
      outbound.claim(ACCOUNT, first, original.id),
      outbound.claim(ACCOUNT, second, original.id),
      outbound.claim(OTHER, otherAccount, original.id),
    ]);
    expect(results.map((result) => result.kind)).toEqual(['acquired', 'unavailable', 'acquired']);
    expect(await outbound.loadBound(ACCOUNT)).toEqual([{ ...first, claimedInvitationId: original.id }]);
    expect(await outbound.loadBound(OTHER)).toEqual([{ ...otherAccount, claimedInvitationId: original.id }]);
  });
});

describe('construction validates every required port (no silent degradation)', () => {
  const full = () => ({
    accountPubkey: ACCOUNT,
    assertLease: () => undefined,
    view: { refresh: async () => [], scheduleRefresh: () => undefined },
    actions: { accept: async () => ({}) as never, resume: async () => undefined, attachJoined: async () => undefined },
    invitations: { outcome: async () => ({ status: 'unknown' as const }) },
    isBlockedSponsor: () => false,
    enqueue: () => undefined,
    outbound: {
      loadBound: async () => [],
      loadUnexpiredLinked: async () => [],
      loadUnexpiredForAdmin: async () => [],
      claim: async () => ({ kind: 'unavailable' }),
      releaseClaim: async () => false,
      consume: async () => undefined,
    },
    groupNameOf: () => undefined,
    purge: noPurge,
  });
  it.each([
    ['accountPubkey'],
    ['assertLease'],
    ['view'],
    ['actions'],
    ['invitations'],
    ['isBlockedSponsor'],
    ['enqueue'],
    ['outbound'],
    ['groupNameOf'],
    ['purge'],
  ])('throws when %s is missing', (key) => {
    const deps = full() as Record<string, unknown>;
    delete deps[key];
    expect(() => createAutoAccept(deps as never)).toThrow(TypeError);
  });
  it('throws without dependencies', () => {
    expect(() => createAutoAccept(undefined as never)).toThrow(TypeError);
  });
  it('throws without the joined attachment port', () => {
    const deps = full();
    expect(() => createAutoAccept({ ...deps, actions: { ...deps.actions, attachJoined: undefined } } as never))
      .toThrow('actions.attachJoined');
  });
  it.each(['loadBound', 'claim', 'releaseClaim'])('throws without the %s port', (port) => {
    const deps = full();
    expect(() => createAutoAccept({ ...deps, outbound: { ...deps.outbound, [port]: undefined } } as never))
      .toThrow(`outbound.${port}`);
  });
});

describe('accept and a purge of the same group id are mutually exclusive', () => {
  it('a matching invitation is NOT accepted while a purge of its group runs; it is accepted once the purge settled', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const asked: string[] = [];
    const t = setup({
      list: [inv('i1', ADMIN, 'gx')],
      records: [rec('n1', ADMIN, 'Club')],
      names: { gx: 'Club' },
      purge: { whenPurged: async (g) => (asked.push(g), gate) },
    });
    t.auto.onInboxDisposition({ kind: 'pending' });
    const run = t.runJobs();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(asked).toContain('gx');
    expect(t.accepts).toEqual([]); // deferred behind the purge
    release();
    await run;
    expect(t.accepts).toEqual(['i1']);
    expect(t.consumed).toEqual(['n1']);
  });
});
