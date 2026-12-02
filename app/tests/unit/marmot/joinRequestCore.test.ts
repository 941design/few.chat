// @vitest-environment node
/**
 * The transport-independent join-request acceptance core (S11; AC-RECV-6, AC-RECV-7, AC-ADM-5 suppression leg).
 *
 * `acceptRequest` is exercised directly and through its three entries (legacy inbox handler, link-key, forwarded) over
 * in-memory ports and a REAL tombstone store; every drop path is observed on the ports (store rows, bells, seen ids).
 * The equivalence property runs one generated admin state through all three entries and requires identical outcomes.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import fc from 'fast-check';
import type { Rumor } from '@941design/nostr-events/event';
import {
  createAcceptRequest,
  createJoinRequestAcceptance,
  JOIN_REQUEST_KIND,
  MAX_PENDING_JOIN_REQUESTS_PER_GROUP,
  PENDING_JOIN_REQUEST_TTL_MS,
  type AcceptRejectReason,
  type AcceptRequestDeps,
  type AcceptRequestInput,
  type AcceptRequestResult,
  type JoinRequestAcceptance,
  type ReceivedVia,
} from '@/src/lib/marmot/joinRequestHandler';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { createDenyLayer } from '@/src/lib/marmot/invitations';
import { createMemoryTombstoneStore } from './linkAdmission/helpers/memoryTombstonePort';

const REQUESTER = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const GROUP = 'ef'.repeat(32);
const LINK_PUBKEY = '12'.repeat(32);
const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

type LinkState = 'absent' | 'live' | 'muted' | 'expired' | 'stub';
interface AdminState {
  link: LinkState;
  /** Tombstones present before the arrival. */
  deleted: boolean;
  denied: boolean;
  approved: boolean;
  /** A tombstone of ANOTHER requester / ANOTHER nonce on the same group must not suppress. */
  unrelatedTombstones: boolean;
  member: boolean;
  blocked: boolean;
  seen: boolean;
  /** Live pending rows of other requesters in this group (the cap is 50). */
  pendingOthers: number;
  /** A stored row of this very requester in this group. */
  pendingSelf: boolean;
  /** Rows older than the TTL (do not count, are pruned). */
  staleOthers: number;
}

const calm: AdminState = { link: 'live', deleted: false, denied: false, approved: false, unrelatedTombstones: false, member: false, blocked: false, seen: false, pendingOthers: 0, pendingSelf: false, staleOthers: 0 };

const linkOf = (state: LinkState) => {
  if (state === 'absent') return undefined;
  const base = { nonce: 'n1', groupId: GROUP, createdAt: NOW - 1000, expiresAt: NOW + DAY, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false };
  if (state === 'muted') return { ...base, muted: true };
  if (state === 'expired') return { ...base, expiresAt: NOW - 1 };
  // A stub keeps a FUTURE expiresAt on purpose: only the stub flag makes it expired (D-S8).
  if (state === 'stub') return { ...base, expiredStub: true as const };
  return base;
};

const row = (i: number, over: Partial<PendingJoinRequest> = {}): PendingJoinRequest => ({
  pubkeyHex: i.toString(16).padStart(64, '0'), nonce: 'n1', groupId: GROUP, receivedAt: NOW - 10, eventId: `row-${i}`, ...over,
});

async function world(state: AdminState, over: Partial<Pick<AcceptRequestDeps, 'tombstones' | 'requests'>> = {}) {
  const tombstones = createMemoryTombstoneStore(() => NOW);
  const expiresAt = NOW + DAY;
  if (state.deleted) await tombstones.add({ kind: 'deleted', groupId: GROUP, nonce: 'n1', expiresAt });
  if (state.denied) await tombstones.add({ kind: 'denied', groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt });
  if (state.approved) await tombstones.add({ kind: 'approved', groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt });
  if (state.unrelatedTombstones) {
    await tombstones.add({ kind: 'denied', groupId: GROUP, nonce: 'n1', requester: OTHER, expiresAt });
    await tombstones.add({ kind: 'approved', groupId: GROUP, nonce: 'other-link', requester: REQUESTER, expiresAt });
    await tombstones.add({ kind: 'deleted', groupId: GROUP, nonce: 'other-link', expiresAt });
  }
  const rows: PendingJoinRequest[] = [];
  for (let i = 1; i <= state.pendingOthers; i++) rows.push(row(i));
  for (let i = 0; i < state.staleOthers; i++) rows.push(row(1000 + i, { receivedAt: NOW - PENDING_JOIN_REQUEST_TTL_MS - 1 }));
  if (state.pendingSelf) rows.push(row(0, { pubkeyHex: REQUESTER, eventId: 'self-row' }));
  const seen = new Set<string>(state.seen ? ['rumor-1'] : []);
  const bells: PendingJoinRequest[] = [];
  const errors: unknown[] = [];
  const blocked = new Set(state.blocked ? [REQUESTER] : []);
  const link = linkOf(state.link);
  const deps: AcceptRequestDeps = {
    denyLayer: createDenyLayer({ loadBlockedPeers: () => blocked }),
    inviteLinks: { get: async (nonce) => (nonce === 'n1' ? (link as never) : undefined) },
    memberPubkeys: () => (state.member ? [REQUESTER.toUpperCase()] : []),
    requests: over.requests ?? {
      loadAll: async () => [...rows],
      save: async (r) => void rows.push(r),
      remove: async (id) => void rows.splice(0, rows.length, ...rows.filter((r) => r.eventId !== id)),
    },
    tombstones: over.tombstones ?? tombstones,
    seen: { has: async (id) => seen.has(id), add: async (id) => void seen.add(id) },
    now: () => NOW,
    onReceived: (r) => void bells.push(r),
    // Every approval of the world counts as restorable (a confirmation timer is armed); the settled case is tested apart.
    isRestorable: () => true,
    onError: (e) => void errors.push(e),
  };
  return { deps, rows, seen, bells, errors, tombstones };
}

const input = (over: Partial<AcceptRequestInput> = {}): AcceptRequestInput => ({
  eventId: 'rumor-1', requester: REQUESTER, nonce: 'n1', nickname: 'Alice', receivedVia: { kind: 'legacy' }, ...over,
});

const rumorOf = (over: Partial<Rumor> = {}): Rumor => ({
  id: 'rumor-1', pubkey: REQUESTER, kind: JOIN_REQUEST_KIND, created_at: 1, tags: [],
  content: JSON.stringify({ type: 'join_request', nonce: 'n1', name: 'Club', requesterName: 'Alice' }), ...over,
});

type EntryName = 'legacy' | 'link-key' | 'forwarded';
const ENTRIES: EntryName[] = ['legacy', 'link-key', 'forwarded'];

/** Runs ONE arrival of the same request through the named entry; the result is normalised so the entries compare equal. */
async function arrive(acceptance: JoinRequestAcceptance, entry: EntryName, over: Partial<AcceptRequestInput> = {}): Promise<AcceptRequestResult | 'dropped'> {
  const i = input(over);
  if (entry === 'legacy') {
    // The legacy entry has no result channel by design (a library handler returns void): the ports are the observable.
    await acceptance.inboxHandler(rumorOf({ id: i.eventId, pubkey: i.requester, content: JSON.stringify({ type: 'join_request', nonce: i.nonce, name: 'Club', requesterName: i.nickname }) }), {} as never);
    return 'dropped';
  }
  const { receivedVia: _via, ...rest } = i;
  return entry === 'link-key' ? acceptance.acceptViaLinkKey(rest, LINK_PUBKEY) : acceptance.acceptForwarded(rest, LINK_PUBKEY);
}

describe('acceptRequest: one rule set, each rejection reason', () => {
  const cases: Array<[AcceptRejectReason, Partial<AdminState>, Partial<AcceptRequestInput>?]> = [
    ['unknown-link', { link: 'absent' }],
    ['muted', { link: 'muted' }],
    ['expired', { link: 'expired' }],
    ['expired', { link: 'stub' }],
    ['tombstoned', { deleted: true }],
    ['tombstoned', { denied: true }],
    // An approval-only tombstone does not reject: the row is stored HIDDEN (VQ-S3-017), see the dedicated tests below.
    ['tombstoned', { approved: true, denied: true }],
    ['tombstoned', { approved: true, deleted: true }],
    ['member', { member: true }],
    ['blocked', { blocked: true }],
    ['seen', { seen: true }],
    ['duplicate', { pendingSelf: true }],
    ['full', { pendingOthers: MAX_PENDING_JOIN_REQUESTS_PER_GROUP }],
    ['group-mismatch', {}, { groupId: 'ff'.repeat(32) }],
    ['malformed', {}, { requester: 'not-hex' }],
    ['malformed', {}, { eventId: '' }],
  ];
  it.each(cases)('rejects "%s" for %j and stores nothing, rings nothing', async (reason, state, over) => {
    const w = await world({ ...calm, ...state });
    const before = w.rows.length;
    const result = await createAcceptRequest(w.deps)(input(over));
    expect(result).toEqual({ outcome: 'rejected', reason });
    expect(w.rows).toHaveLength(before);
    expect(w.bells).toEqual([]);
  });

  it('accepts a clean request: one row (lowercased requester, capped name), one bell, the rumor id remembered, receivedVia carried', async () => {
    const w = await world(calm);
    const via: ReceivedVia = { kind: 'link-key', linkPubkey: LINK_PUBKEY };
    const result = await createAcceptRequest(w.deps)(input({ requester: REQUESTER.toUpperCase(), receivedVia: via, groupId: GROUP }));
    const expected: PendingJoinRequest = { pubkeyHex: REQUESTER, nonce: 'n1', groupId: GROUP, receivedAt: NOW, nickname: 'Alice', eventId: 'rumor-1' };
    expect(result).toEqual({ outcome: 'accepted', request: expected, receivedVia: via });
    expect(w.rows).toEqual([expected]);
    expect(w.bells).toEqual([expected]);
    expect(w.seen.has('rumor-1')).toBe(true);
  });

  it('a blocked requester leaves no trace: no link lookup, no seen mark', async () => {
    const w = await world({ ...calm, blocked: true });
    let looked = 0;
    const deps = { ...w.deps, inviteLinks: { get: async () => { looked++; return undefined; } } };
    await createAcceptRequest(deps)(input());
    expect(looked).toBe(0);
    expect(w.seen.size).toBe(0);
  });

  it('a tombstone of ANOTHER requester or ANOTHER link does not suppress this request (AC-ADM-5)', async () => {
    const w = await world({ ...calm, unrelatedTombstones: true });
    expect((await createAcceptRequest(w.deps)(input())).outcome).toBe('accepted');
  });

  it('a denied requester stays suppressed on the same link but appears on a different link (AC-ADM-5)', async () => {
    const w = await world({ ...calm, denied: true });
    const deps: AcceptRequestDeps = { ...w.deps, inviteLinks: { get: async (nonce) => linkOf('live') && ({ ...linkOf('live')!, nonce } as never) } };
    const accept = createAcceptRequest(deps);
    expect(await accept(input({ eventId: 'r-a', nonce: 'n1' }))).toMatchObject({ outcome: 'rejected', reason: 'tombstoned' });
    expect(await accept(input({ eventId: 'r-b', nonce: 'n2' }))).toMatchObject({ outcome: 'accepted' });
  });

  it('an approved tombstone hides the request even though the approved row is still stored: no second visible row', async () => {
    const w = await world({ ...calm, approved: true, pendingSelf: true });
    const accept = createAcceptRequest(w.deps);
    expect(await accept(input({ eventId: 'again' }))).toMatchObject({ outcome: 'rejected', reason: 'duplicate' });
    expect(w.rows.filter((r) => r.pubkeyHex === REQUESTER)).toHaveLength(1);
    expect(w.bells).toEqual([]);
  });

  it('AC-ADM-5: a request on a DIFFERENT link appears while the requester\'s approval on the first link is still waiting for its Add', async () => {
    const w = await world({ ...calm, approved: true, pendingSelf: true });
    const deps: AcceptRequestDeps = { ...w.deps, inviteLinks: { get: async (nonce) => linkOf('live') && ({ ...linkOf('live')!, nonce } as never) } };
    const accept = createAcceptRequest(deps);
    expect(await accept(input({ eventId: 'l2', nonce: 'n2' }))).toMatchObject({ outcome: 'accepted' });
    expect(w.bells.map((r) => r.eventId)).toEqual(['l2']);
    expect(w.rows.filter((r) => r.pubkeyHex === REQUESTER).map((r) => r.nonce).sort()).toEqual(['n1', 'n2']);
    // Exactly one row per triple: the same link again is still dropped, hidden row or visible row alike.
    expect(await accept(input({ eventId: 'l1-again', nonce: 'n1' }))).toMatchObject({ outcome: 'rejected', reason: 'duplicate' });
    expect(await accept(input({ eventId: 'l2-again', nonce: 'n2' }))).toMatchObject({ outcome: 'rejected', reason: 'duplicate' });
    expect(w.rows.filter((r) => r.pubkeyHex === REQUESTER)).toHaveLength(2);
    expect(w.bells).toHaveLength(1);
  });

  it('VQ-S3-017: an approval-only tombstone stores the request HIDDEN (accepted, no bell, onStoredHidden), so the approval restore finds the row', async () => {
    const w = await world({ ...calm, approved: true });
    const hidden: PendingJoinRequest[] = [];
    const result = await createAcceptRequest({ ...w.deps, onStoredHidden: (r) => void hidden.push(r) })(input());
    expect(result.outcome).toBe('accepted');
    expect(w.rows.map((r) => r.eventId)).toEqual(['rumor-1']);
    expect(w.bells).toEqual([]);
    expect(hidden.map((r) => r.eventId)).toEqual(['rumor-1']);
    expect(w.seen.has('rumor-1')).toBe(true);
  });

  it('AC-ADM-11: an approval no confirmation timer can restore (settled) rejects tombstoned: nothing stored, no bell, never hidden; a core without the port fails closed', async () => {
    const w = await world({ ...calm, approved: true });
    const hidden: PendingJoinRequest[] = [];
    const asked: string[][] = [];
    const settled = { ...w.deps, onStoredHidden: (r: PendingJoinRequest) => void hidden.push(r), isRestorable: (g: string, n: string, r: string) => { asked.push([g, n, r]); return false; } };
    expect(await createAcceptRequest(settled)(input())).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(asked[0]).toEqual([GROUP, 'n1', REQUESTER]);
    expect(w.rows).toEqual([]);
    expect(w.bells).toEqual([]);
    expect(hidden).toEqual([]);
    expect(w.seen.has('rumor-1')).toBe(false);
    const { isRestorable: _port, ...portless } = w.deps;
    expect(await createAcceptRequest(portless)(input())).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    // A throwing port reads as "not restorable" and is reported.
    const throwing = { ...w.deps, isRestorable: () => { throw new Error('port down'); } };
    expect(await createAcceptRequest(throwing)(input())).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(w.errors).toHaveLength(1);
    // The same request while the approval IS restorable is stored hidden.
    expect((await createAcceptRequest(w.deps)(input())).outcome).toBe('accepted');
    expect(w.rows).toHaveLength(1);
  });

  it('AC-ADM-11: an approval that turns settled between the first check and the save is re-checked: the row is removed again, never rung', async () => {
    const w = await world(calm);
    let first = true;
    const tombstones = { ...w.tombstones, has: async (g: string, n: string, r?: string) => { if (first) { first = false; return false; } return w.tombstones.has(g, n, r); } };
    await w.tombstones.add({ kind: 'approved', groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt: NOW + DAY });
    const hidden: PendingJoinRequest[] = [];
    const result = await createAcceptRequest({ ...w.deps, tombstones, isRestorable: () => false, onStoredHidden: (r) => void hidden.push(r) })(input());
    expect(result).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(w.rows).toEqual([]);
    expect(hidden).toEqual([]);
    expect(w.bells).toEqual([]);
  });

  it('an approval-only tombstone for a requester who is already a member still rejects "member"; with a denial or deletion beside it, "tombstoned"', async () => {
    const asMember = await world({ ...calm, approved: true, member: true });
    expect(await createAcceptRequest(asMember.deps)(input())).toEqual({ outcome: 'rejected', reason: 'member' });
    // Fail closed: a store that cannot tell an approval from a denial (no isDenied / isDeleted) keeps rejecting.
    const w = await world({ ...calm, approved: true });
    const blind = { ...w.deps, tombstones: { has: w.tombstones.has, isApproved: w.tombstones.isApproved } };
    expect(await createAcceptRequest(blind)(input())).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
  });

  it('a tombstone that lands between the first check and the save is re-checked: an approval keeps the hidden row, a denial removes it', async () => {
    for (const kind of ['approved', 'denied'] as const) {
      const w = await world(calm);
      let first = true;
      // `has` answers "no" once (the pre-lock check), then the tombstone exists for the post-write re-check.
      const tombstones = { ...w.tombstones, has: async (g: string, n: string, r?: string) => { if (first) { first = false; return false; } return w.tombstones.has(g, n, r); } };
      await w.tombstones.add({ kind, groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt: NOW + DAY });
      const hidden: PendingJoinRequest[] = [];
      const result = await createAcceptRequest({ ...w.deps, tombstones, onStoredHidden: (r) => void hidden.push(r) })(input());
      if (kind === 'approved') {
        expect(result.outcome).toBe('accepted');
        expect(w.rows).toHaveLength(1);
        expect(hidden).toHaveLength(1);
      } else {
        expect(result).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
        expect(w.rows).toEqual([]);
      }
      expect(w.bells).toEqual([]);
    }
  });

  it('prunes stale rows, which then no longer fill the cap', async () => {
    const w = await world({ ...calm, pendingOthers: MAX_PENDING_JOIN_REQUESTS_PER_GROUP - 1, staleOthers: 5 });
    expect((await createAcceptRequest(w.deps)(input())).outcome).toBe('accepted');
    expect(w.rows.filter((r) => r.receivedAt < NOW - PENDING_JOIN_REQUEST_TTL_MS)).toEqual([]);
  });

  it('a requester name is capped on receive and an empty one is dropped', async () => {
    const w = await world(calm);
    const accept = createAcceptRequest(w.deps);
    const long = await accept(input({ nickname: 'x'.repeat(5000) }));
    expect(long.outcome === 'accepted' && (long.request.nickname?.length ?? 0)).toBeLessThan(200);
    const w2 = await world(calm);
    const empty = await createAcceptRequest(w2.deps)(input({ nickname: '' }));
    expect(empty.outcome === 'accepted' && empty.request.nickname).toBeUndefined();
  });
});

describe('fail closed and redelivery', () => {
  it('an unreadable tombstone store reports and rethrows, stores nothing (the library redelivers)', async () => {
    const w = await world(calm, { tombstones: { has: async () => { throw new Error('tombstone idb down'); } } });
    await expect(createAcceptRequest(w.deps)(input())).rejects.toThrow('tombstone idb down');
    expect(w.rows).toEqual([]);
    expect(w.bells).toEqual([]);
    expect(w.errors).toHaveLength(1);
  });

  it('a save failure reports, rethrows, rings nothing and marks nothing seen; the retry then succeeds exactly once', async () => {
    let fail = true;
    const base = await world(calm);
    const deps: AcceptRequestDeps = { ...base.deps, requests: { ...base.deps.requests, save: async (r) => { if (fail) throw new Error('idb down'); base.rows.push(r); } } };
    const accept = createAcceptRequest(deps);
    await expect(accept(input())).rejects.toThrow('idb down');
    expect(base.bells).toEqual([]);
    expect(base.seen.size).toBe(0);
    fail = false;
    expect((await accept(input())).outcome).toBe('accepted');
    expect(base.rows).toHaveLength(1);
    expect(base.bells).toHaveLength(1);
  });

  it('redelivery of an accepted request never makes a second row or a second bell (same id, and a new id of the same requester)', async () => {
    const w = await world(calm);
    const accept = createAcceptRequest(w.deps);
    await accept(input());
    expect(await accept(input())).toMatchObject({ outcome: 'rejected', reason: 'seen' });
    expect(await accept(input({ eventId: 'rumor-2' }))).toMatchObject({ outcome: 'rejected', reason: 'duplicate' });
    expect(w.rows).toHaveLength(1);
    expect(w.bells).toHaveLength(1);
  });

  it('a failing seen-mark is reported, not rethrown, after the bell rang once; the replay is dropped by the duplicate check', async () => {
    const w = await world(calm);
    const deps: AcceptRequestDeps = { ...w.deps, seen: { has: async () => false, add: async () => { throw new Error('seen down'); } } };
    const accept = createAcceptRequest(deps);
    expect((await accept(input())).outcome).toBe('accepted');
    expect(w.errors).toHaveLength(1);
    expect(await accept(input())).toMatchObject({ outcome: 'rejected', reason: 'duplicate' });
    expect(w.bells).toHaveLength(1);
  });

  it('a throwing bell never fails the acceptance (the row is already stored)', async () => {
    const w = await world(calm);
    const deps: AcceptRequestDeps = { ...w.deps, onReceived: () => { throw new Error('bell'); } };
    expect((await createAcceptRequest(deps)(input())).outcome).toBe('accepted');
    expect(w.rows).toHaveLength(1);
    expect(w.errors).toHaveLength(1);
  });
});

describe('serialization of the tombstone check and the row write (two stores, no atomic insert-unless-tombstoned)', () => {
  it('a tombstone written between the first check and the save is caught by the re-check: the row is removed again, no bell, rejected', async () => {
    const w = await world(calm);
    const deps: AcceptRequestDeps = {
      ...w.deps,
      requests: {
        ...w.deps.requests,
        save: async (r) => {
          await w.deps.requests.save(r);
          // The admin denies this requester while the arrival is between its check and its write.
          await w.tombstones.add({ kind: 'denied', groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt: NOW + DAY });
        },
      },
    };
    const result = await createAcceptRequest(deps)(input());
    expect(result).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(w.rows).toEqual([]);
    expect(w.bells).toEqual([]);
    expect(w.seen.size).toBe(0);
  });

  it('control: without the in-flight tombstone the same arrival is accepted (the re-check is what discriminates)', async () => {
    const w = await world(calm);
    expect((await createAcceptRequest(w.deps)(input())).outcome).toBe('accepted');
    expect(w.rows).toHaveLength(1);
  });

  it('a failing compensation (the row cannot be removed) is reported and rethrown; the redelivery is rejected as tombstoned and purges the leftover without touching the badge', async () => {
    const w = await world(calm);
    let removeDown = true;
    const retracted: PendingJoinRequest[] = [];
    const deps: AcceptRequestDeps = {
      ...w.deps,
      onRetracted: (r) => void retracted.push(r),
      requests: {
        ...w.deps.requests,
        save: async (r) => { await w.deps.requests.save(r); await w.tombstones.add({ kind: 'denied', groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt: NOW + DAY }); },
        remove: async (id) => { if (removeDown) throw new Error('remove down'); await w.deps.requests.remove(id); },
      },
    };
    const accept = createAcceptRequest(deps);
    await expect(accept(input())).rejects.toThrow('remove down');
    expect(w.bells).toEqual([]);
    expect(w.rows).toHaveLength(1); // the leftover, never rung
    // Redelivery with the store healthy again: rejected by the first tombstone check, which removes the leftover.
    removeDown = false;
    expect(await accept(input())).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(w.rows).toEqual([]);
    expect(w.bells).toEqual([]);
    expect(retracted).toEqual([]); // the row never rang: nothing to take back
    expect(w.seen.size).toBe(0);
  });

  it('a throwing post-write re-check removes the row before the rethrow, so the redelivery starts clean and rings exactly once', async () => {
    const w = await world(calm);
    let calls = 0;
    const deps: AcceptRequestDeps = {
      ...w.deps,
      tombstones: { has: async (g, n, r) => { if (++calls === 2) throw new Error('tombstone store down'); return w.tombstones.has(g, n, r); } },
    };
    const accept = createAcceptRequest(deps);
    await expect(accept(input())).rejects.toThrow('tombstone store down');
    expect(w.rows).toEqual([]);
    expect(w.bells).toEqual([]);
    expect(w.seen.size).toBe(0);
    expect((await accept(input())).outcome).toBe('accepted');
    expect(w.rows.map((r) => r.eventId)).toEqual(['rumor-1']);
    expect(w.bells).toHaveLength(1);
  });

  it('a redelivery rejected by a denial tombstone purges a rung row of the same requester and takes the bell back exactly once', async () => {
    const w = await world(calm);
    const retracted: PendingJoinRequest[] = [];
    const accept = createAcceptRequest({ ...w.deps, onRetracted: (r) => void retracted.push(r) });
    expect((await accept(input())).outcome).toBe('accepted');
    await w.tombstones.add({ kind: 'denied', groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt: NOW + DAY });
    expect(await accept(input({ eventId: 'rumor-2' }))).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(w.rows).toEqual([]);
    expect(retracted.map((r) => r.eventId)).toEqual(['rumor-1']);
    expect(await accept(input({ eventId: 'rumor-3' }))).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(retracted).toHaveLength(1);
  });

  it('a deleted-link tombstone purges the stored row of its triple too; other requesters\' rows stay', async () => {
    const w = await world({ ...calm, pendingOthers: 2 });
    const accept = createAcceptRequest(w.deps);
    expect((await accept(input())).outcome).toBe('accepted');
    await w.tombstones.add({ kind: 'deleted', groupId: GROUP, nonce: 'n1', expiresAt: NOW + DAY });
    expect(await accept(input({ eventId: 'rumor-2' }))).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    expect(w.rows.map((r) => r.eventId).sort()).toEqual(['row-1', 'row-2']);
  });

  it('an APPROVAL tombstone never purges: its row stays hidden-but-stored for restore (AC-ADM-3)', async () => {
    const w = await world(calm);
    const retracted: PendingJoinRequest[] = [];
    const accept = createAcceptRequest({ ...w.deps, tombstones: w.tombstones, onRetracted: (r) => void retracted.push(r) });
    expect((await accept(input())).outcome).toBe('accepted');
    await w.tombstones.add({ kind: 'approved', groupId: GROUP, nonce: 'n1', requester: REQUESTER, expiresAt: NOW + DAY });
    expect(await accept(input({ eventId: 'rumor-2' }))).toEqual({ outcome: 'rejected', reason: 'duplicate' });
    expect(w.rows.map((r) => r.eventId)).toEqual(['rumor-1']);
    expect(retracted).toEqual([]);
  });

  it('concurrent arrivals of distinct requesters through every entry store exactly the per-group cap (one lock per group, shared by the entries)', async () => {
    const w = await world(calm);
    // A slow scan widens the race window: without the per-group lock every arrival would see an empty group.
    const slowScan: AcceptRequestDeps['requests'] = { ...w.deps.requests, loadAll: async () => { const snapshot = [...w.rows]; await new Promise((r) => setTimeout(r, 1)); return snapshot; } };
    const acceptance = createJoinRequestAcceptance({ ...w.deps, requests: slowScan });
    const total = MAX_PENDING_JOIN_REQUESTS_PER_GROUP + 12;
    const results = await Promise.all(Array.from({ length: total }, (_, i) => {
      const who = (i + 1).toString(16).padStart(64, 'a');
      const base = { eventId: `c-${i}`, requester: who, nonce: 'n1' };
      return i % 2 === 0 ? acceptance.acceptViaLinkKey(base, LINK_PUBKEY) : acceptance.acceptForwarded(base, LINK_PUBKEY);
    }));
    expect(results.filter((r) => r.outcome === 'accepted')).toHaveLength(MAX_PENDING_JOIN_REQUESTS_PER_GROUP);
    expect(w.rows).toHaveLength(MAX_PENDING_JOIN_REQUESTS_PER_GROUP);
    expect(w.bells).toHaveLength(MAX_PENDING_JOIN_REQUESTS_PER_GROUP);
  });

  it('concurrent arrivals of ONE requester over the three entries yield one row and one bell', async () => {
    const w = await world(calm);
    const acceptance = createJoinRequestAcceptance({ ...w.deps, requests: { ...w.deps.requests, loadAll: async () => { const s = [...w.rows]; await new Promise((r) => setTimeout(r, 1)); return s; } } });
    await Promise.all([
      acceptance.acceptViaLinkKey({ eventId: 'x-1', requester: REQUESTER, nonce: 'n1' }, LINK_PUBKEY),
      acceptance.acceptForwarded({ eventId: 'x-2', requester: REQUESTER, nonce: 'n1' }, LINK_PUBKEY),
      acceptance.inboxHandler(rumorOf({ id: 'x-3' }), {} as never),
    ]);
    expect(w.rows).toHaveLength(1);
    expect(w.bells).toHaveLength(1);
  });

  it('a failed arrival does not block the next arrival of its group', async () => {
    const w = await world(calm);
    let fail = true;
    const acceptance = createJoinRequestAcceptance({ ...w.deps, requests: { ...w.deps.requests, save: async (r) => { if (fail) { fail = false; throw new Error('once'); } w.rows.push(r); } } });
    const [first, second] = await Promise.allSettled([
      acceptance.acceptViaLinkKey({ eventId: 'f-1', requester: REQUESTER, nonce: 'n1' }, LINK_PUBKEY),
      acceptance.acceptViaLinkKey({ eventId: 'f-2', requester: OTHER, nonce: 'n1' }, LINK_PUBKEY),
    ]);
    expect(first.status).toBe('rejected');
    expect(second.status).toBe('fulfilled');
    expect(w.rows.map((r) => r.pubkeyHex)).toEqual([OTHER]);
  });
});

describe('entries: the same validation, only receivedVia differs (AC-RECV-6)', () => {
  it('link-key and forwarded carry their kind and the lowercased link public key; legacy carries none', async () => {
    const w = await world(calm);
    const acceptance = createJoinRequestAcceptance(w.deps);
    const viaKey = await acceptance.acceptViaLinkKey({ eventId: 'k', requester: REQUESTER, nonce: 'n1' }, LINK_PUBKEY.toUpperCase());
    expect(viaKey).toMatchObject({ outcome: 'accepted', receivedVia: { kind: 'link-key', linkPubkey: LINK_PUBKEY } });
    const viaFwd = await acceptance.acceptForwarded({ eventId: 'f', requester: OTHER, nonce: 'n1' });
    expect(viaFwd).toMatchObject({ outcome: 'accepted', receivedVia: { kind: 'forwarded' } });
  });

  it('the legacy handler still drops a wrong kind, a malformed sender, a missing id and malformed content without touching any port', async () => {
    const w = await world(calm);
    const acceptance = createJoinRequestAcceptance(w.deps);
    for (const bad of [rumorOf({ kind: 1 }), rumorOf({ pubkey: 'zz' }), rumorOf({ id: '' }), rumorOf({ content: 'nope' }), rumorOf({ content: JSON.stringify({ type: 'other', nonce: 'n1', name: 'x' }) })]) {
      await acceptance.inboxHandler(bad, {} as never);
    }
    expect(w.rows).toEqual([]);
    expect(w.seen.size).toBe(0);
  });

  const stateArb: fc.Arbitrary<AdminState> = fc.record({
    link: fc.constantFrom<LinkState>('absent', 'live', 'live', 'muted', 'expired', 'stub'),
    deleted: fc.boolean(), denied: fc.boolean(), approved: fc.boolean(), unrelatedTombstones: fc.boolean(),
    member: fc.boolean(), blocked: fc.boolean(), seen: fc.boolean(),
    pendingOthers: fc.constantFrom(0, 1, MAX_PENDING_JOIN_REQUESTS_PER_GROUP - 1, MAX_PENDING_JOIN_REQUESTS_PER_GROUP, MAX_PENDING_JOIN_REQUESTS_PER_GROUP + 3),
    pendingSelf: fc.boolean(),
    staleOthers: fc.constantFrom(0, 3),
  });

  it('PROPERTY: the same input and admin state yield the same stored rows, bells and seen ids through the legacy, link-key and forwarded entries', async () => {
    await fc.assert(fc.asyncProperty(stateArb, async (state) => {
      const observed: string[] = [];
      for (const entry of ENTRIES) {
        const w = await world(state);
        await arrive(createJoinRequestAcceptance(w.deps), entry);
        observed.push(JSON.stringify({ rows: w.rows.map((r) => [r.eventId, r.pubkeyHex, r.groupId, r.nonce, r.nickname]).sort(), bells: w.bells.map((r) => r.eventId), seen: [...w.seen].sort() }));
      }
      expect(observed[1]).toBe(observed[0]);
      expect(observed[2]).toBe(observed[0]);
    }), { numRuns: 300 });
  });

  it('PROPERTY: the accept/reject RESULT (reason included) of link-key and forwarded equals the core\'s own and, for accepts, the legacy stored row', async () => {
    await fc.assert(fc.asyncProperty(stateArb, async (state) => {
      const core = await arrive(createJoinRequestAcceptance((await world(state)).deps), 'link-key');
      const fwd = await arrive(createJoinRequestAcceptance((await world(state)).deps), 'forwarded');
      const direct = await createAcceptRequest((await world(state)).deps)(input({ receivedVia: { kind: 'link-key', linkPubkey: LINK_PUBKEY } }));
      expect(core).toEqual(direct);
      expect(fwd).toEqual(direct.outcome === 'accepted' ? { ...direct, receivedVia: { kind: 'forwarded', linkPubkey: LINK_PUBKEY } } : direct);
      const legacy = await world(state);
      await arrive(createJoinRequestAcceptance(legacy.deps), 'legacy');
      // An approval-only tombstone stores the row hidden: accepted, but no bell.
      expect(legacy.bells.length).toBe(direct.outcome === 'accepted' && !state.approved ? 1 : 0);
    }), { numRuns: 300 });
  });
});

describe('AC-RECV-7 at the core: exactly one bell per created row on every entry, none per rejection or redelivery', () => {
  it.each(ENTRIES)('%s: one accepted request rings once; its replay rings no more', async (entry) => {
    const w = await world(calm);
    const acceptance = createJoinRequestAcceptance(w.deps);
    await arrive(acceptance, entry);
    await arrive(acceptance, entry);
    await arrive(acceptance, entry, { eventId: 'rumor-2' });
    expect(w.rows).toHaveLength(1);
    expect(w.bells).toHaveLength(1);
  });
  it.each(ENTRIES)('%s: a tombstoned request rings nothing', async (entry) => {
    const w = await world({ ...calm, denied: true });
    await arrive(createJoinRequestAcceptance(w.deps), entry);
    expect(w.bells).toEqual([]);
  });
});

describe('structure: one validation path, wired with the real tombstone store (no vacuous degradation)', () => {
  const strip = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const read = (rel: string) => strip(readFileSync(resolve(__dirname, '../../../src/lib/marmot', rel), 'utf8'));
  it('joinRequestHandler.ts holds each validation rule exactly once, inside the core', () => {
    const src = read('joinRequestHandler.ts');
    for (const rule of [/\bisExpired\(/g, /\.isBlocked\(/g, /\.muted\b/g, /MAX_PENDING_JOIN_REQUESTS_PER_GROUP\b(?!\s*=)/g, /\.members\(\)|memberPubkeys\(/g]) {
      expect((src.match(rule) ?? []).length, String(rule)).toBe(1);
    }
    expect((src.match(/tombstones\.has\(/g) ?? []).length).toBe(2); // before the write and the re-check after it
  });
  it('the session builds ONE acceptance core over its own tombstone store and registers its inbox handler', () => {
    const src = read('groupSessionMembership.ts');
    expect((src.match(/createJoinRequestAcceptance\(/g) ?? []).length).toBe(1);
    expect(src).toMatch(/createJoinRequestAcceptance\(\{[\s\S]*?tombstones:\s*tombstoneStore[\s\S]*?\}\);\s*const inboxHandlers/);
    expect(src).toMatch(/joinRequest:\s*handoverSync\.forwardLegacyRequests\(joinRequestAcceptance\.inboxHandler\)/);
    expect(src).not.toMatch(/createJoinRequestInboxHandler/);
  });
});

describe('per-admin link lookup (the invite-link store is shared by every local account)', () => {
  const ADMIN_A = '0a'.repeat(32);
  const ADMIN_B = '0b'.repeat(32);
  const linkOwnedBy = (owner: string | undefined) => ({ ...(linkOf('live') as object), ...(owner ? { ownerPubkey: owner } : {}) });

  it('a link owned by ANOTHER local account rejects unknown-link with nothing stored or rung; the owner and an owner-less record accept', async () => {
    const w = await world(calm);
    const withLink = (owner: string | undefined, own: string | undefined) => createAcceptRequest({ ...w.deps, ownPubkey: own, inviteLinks: { get: async () => linkOwnedBy(owner) as never } });
    // Account B receives a request for the nonce of account A's link.
    expect(await withLink(ADMIN_A, ADMIN_B)(input())).toEqual({ outcome: 'rejected', reason: 'unknown-link' });
    expect(w.rows).toEqual([]);
    expect(w.bells).toEqual([]);
    expect(w.seen.size).toBe(0);
    // Account A (case-insensitive) and a record without an owner are accepted.
    expect((await withLink(ADMIN_A.toUpperCase(), ADMIN_A)(input({ eventId: 'r-a', requester: REQUESTER }))).outcome).toBe('accepted');
    expect((await withLink(undefined, ADMIN_B)(input({ eventId: 'r-b', requester: OTHER }))).outcome).toBe('accepted');
    expect(w.rows.map((r) => r.eventId)).toEqual(['r-a', 'r-b']);
  });
});

describe('entry input hardening', () => {
  it('a malformed link public key is a malformed request (resolved, never thrown; nothing stored)', async () => {
    const w = await world(calm);
    const acceptance = createJoinRequestAcceptance(w.deps);
    const base = { eventId: 'k', requester: REQUESTER, nonce: 'n1' };
    for (const bad of ['', 'zz', 'ab'.repeat(31), undefined as unknown as string, 7 as unknown as string]) {
      await expect(acceptance.acceptViaLinkKey(base, bad)).resolves.toEqual({ outcome: 'rejected', reason: 'malformed' });
    }
    await expect(acceptance.acceptForwarded(base, 'not-hex')).resolves.toEqual({ outcome: 'rejected', reason: 'malformed' });
    expect(w.rows).toEqual([]);
    expect(w.bells).toEqual([]);
  });

  it('a missing dependency names the function that validates it', () => {
    expect(() => createAcceptRequest({} as never)).toThrow(/^createAcceptRequest: /);
  });
});
