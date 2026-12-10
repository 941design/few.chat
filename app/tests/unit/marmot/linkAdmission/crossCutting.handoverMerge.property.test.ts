// @vitest-environment node
/**
 * S13, AC-XINV-3 (handover merge) through the REAL composition root: two handover payloads P1 (admin B) and P2 (admin D) are
 * built by the real `createHandoverBuilder`, split into parts by the real `packHandover` (a generated bound), and applied to a
 * receiver session (real inbound handler, real link store, real tombstone store) in generated shuffled order with repeats.
 * The receiver's merged state must equal the SEC-9 union computed independently from the generated spec, must be identical
 * for every order, unchanged by re-applying the parts, and must never re-date a record or stub.
 *
 * Generator constraints (VQ-S10-015 + the S10 lead decision): one record per nonce within a payload; across the two payloads a
 * nonce may be live in both, stub in both, or live in one and a stub in the other, and then BOTH copies share one
 * already-past `expiresAt` (the receiver refuses a live copy that is already past, so live-vs-stub for one nonce converges
 * in either order; there is no stub-supersedes-live rule). Deletion wins over a live copy of the same nonce in either order.
 */
import 'fake-indexeddb/auto';
import { set } from 'idb-keyval';
import type { MarmotGroup } from '@941design/marmot';
import { beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { clearAllInviteLinks, createInviteLinkStore, loadInviteLinks, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import type { LinkHandoverMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { createHandoverBuilder, packHandover } from '@/src/lib/marmot/linkAdmission/handover';
import { A, B, GROUP, setup } from './helpers/sessionHarness';

const D = 'd4'.repeat(32);
const R1 = 'e1'.repeat(32);
const R2 = 'e2'.repeat(32);
const NOW = Date.now();
const BUILDER_NOW = NOW - 2 * 3_600_000; // a skewed (earlier) sender clock
const nonce = (n: number) => n.toString(16).padStart(32, '0');

type Copy = 'none' | 'live' | 'stub';
interface NonceSpec { n: number; p1: Copy; p2: Copy; deletedBy: 'none' | 'p1' | 'p2' | 'both' }
interface TombSpec { kind: 'denied' | 'approved'; n: number; requester: string; p1?: number; p2?: number }
interface Spec { nonces: NonceSpec[]; tombs: TombSpec[]; bound: number; order: number[]; extras: number[]; at: number[] }

/** A nonce is "past" when any copy is a stub: both copies then share the past expiry. */
const isPast = (s: NonceSpec) => s.p1 === 'stub' || s.p2 === 'stub';
const record = (s: NonceSpec) => (isPast(s)
  ? { createdAt: NOW - 5 * 3_600_000, expiresAt: NOW - 3_600_000 }
  : { createdAt: NOW - 3_600_000, expiresAt: NOW + 20 * 3_600_000 });

const nonceArb = (n: number): fc.Arbitrary<NonceSpec> => fc.record({
  n: fc.constant(n),
  p1: fc.constantFrom<Copy>('none', 'live', 'stub'),
  p2: fc.constantFrom<Copy>('none', 'live', 'stub'),
  deletedBy: fc.constantFrom<NonceSpec['deletedBy']>('none', 'none', 'p1', 'p2', 'both'),
}).filter((s) => s.p1 !== 'none' || s.p2 !== 'none' || s.deletedBy !== 'none');
const TOMB_EXPIRY = [NOW + 3_600_000, NOW + 2 * 3_600_000, NOW + 23 * 3_600_000];
const tombArb: fc.Arbitrary<TombSpec> = fc.record({
  kind: fc.constantFrom('denied' as const, 'approved' as const), n: fc.integer({ min: 1, max: 4 }), requester: fc.constantFrom(R1, R2),
  p1: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }), p2: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
});

const specArb: fc.Arbitrary<Spec> = fc.record({
  nonces: fc.tuple(fc.option(nonceArb(1), { nil: undefined }), fc.option(nonceArb(2), { nil: undefined }), fc.option(nonceArb(3), { nil: undefined }), fc.option(nonceArb(4), { nil: undefined }))
    .map((xs) => xs.filter((x): x is NonceSpec => x !== undefined)),
  tombs: fc.array(tombArb, { maxLength: 4 }),
  bound: fc.integer({ min: 1500, max: 6000 }),
  order: fc.array(fc.nat(), { minLength: 24, maxLength: 24 }),
  extras: fc.array(fc.nat(), { maxLength: 4 }),
  at: fc.array(fc.nat(), { maxLength: 4 }),
});

const linkOf = (s: NonceSpec, owner: string): InviteLink => ({
  nonce: nonce(s.n), groupId: GROUP, ownerPubkey: owner, ...record(s), usageCount: 3, expiryNotified: false, expiryAcknowledged: false, muted: true,
  privateKey: (0x20 + s.n).toString(16).repeat(32), relays: ['wss://relay.example', `wss://r${s.n}.example`], makerPubkey: B,
});

/** One payload as the real builder produces it, re-split into parts by the real packer. */
async function parts(spec: Spec, side: 'p1' | 'p2'): Promise<LinkHandoverMessage[]> {
  const owner = side === 'p1' ? B : D;
  const records: InviteLink[] = [];
  for (const s of spec.nonces) {
    if (s[side] === 'live') records.push(linkOf(s, owner));
    if (s[side] === 'stub') records.push({ ...linkOf(s, owner), expiredStub: true, privateKey: undefined, relays: undefined });
  }
  const tombstones = [
    ...spec.nonces.filter((s) => s.deletedBy === side || s.deletedBy === 'both').map((s) => ({ kind: 'deleted' as const, groupId: GROUP, nonce: nonce(s.n), expiresAt: TOMB_EXPIRY[0] })),
    ...spec.tombs.filter((t) => t[side] !== undefined).map((t) => ({ kind: t.kind, groupId: GROUP, nonce: nonce(t.n), requester: t.requester, expiresAt: TOMB_EXPIRY[t[side]!] })),
  ];
  const builder = createHandoverBuilder({
    ownPubkey: owner, links: { loadGroup: async () => records }, tombstones: { listForHandover: async () => tombstones },
    isSettledApproval: () => true, now: () => BUILDER_NOW,
  });
  const built = (await builder.build(GROUP)).messages;
  const flat = { links: built.flatMap((m) => m.links), stubs: built.flatMap((m) => m.stubs), tombstones: built.flatMap((m) => m.tombstones) };
  return packHandover(GROUP, flat, spec.bound).messages;
}

/** The SEC-9 union, computed from the spec alone (no code of the SUT). */
function expected(spec: Spec) {
  const deleted = (s: NonceSpec) => s.deletedBy !== 'none';
  const links = spec.nonces.filter((s) => (s.p1 === 'live' || s.p2 === 'live') && !isPast(s) && !deleted(s)).map((s) => ({ nonce: nonce(s.n), ...record(s), privateKey: (0x20 + s.n).toString(16).repeat(32), relays: ['wss://relay.example', `wss://r${s.n}.example`], makerPubkey: B }));
  const stubs = spec.nonces.filter(isPast).map((s) => ({ nonce: nonce(s.n), ...record(s) }));
  const tomb = new Map<string, number>();
  const put = (key: string, at: number) => tomb.set(key, Math.max(tomb.get(key) ?? 0, at));
  for (const s of spec.nonces) if (deleted(s)) put(`deleted:${nonce(s.n)}:`, TOMB_EXPIRY[0]);
  for (const t of spec.tombs) for (const side of ['p1', 'p2'] as const) if (t[side] !== undefined) put(`${t.kind}:${nonce(t.n)}:${t.requester}`, TOMB_EXPIRY[t[side]!]);
  return {
    links: links.sort((a, b) => a.nonce.localeCompare(b.nonce)),
    stubs: stubs.sort((a, b) => a.nonce.localeCompare(b.nonce)),
    tombstones: [...tomb.entries()].map(([key, expiresAt]) => ({ key, expiresAt })).sort((a, b) => a.key.localeCompare(b.key)),
  };
}

type Order = Array<[string, LinkHandoverMessage]>;
const orderOf = (spec: Spec, p1: LinkHandoverMessage[], p2: LinkHandoverMessage[]): Order => {
  const all: Order = [...p1.map((m): [string, LinkHandoverMessage] => [B, m]), ...p2.map((m): [string, LinkHandoverMessage] => [D, m])];
  const sorted = all.map((x, i) => ({ x, k: spec.order[i % spec.order.length] ?? 0, i })).sort((a, b) => a.k - b.k || a.i - b.i).map((e) => e.x);
  spec.extras.forEach((e, i) => sorted.splice((spec.at[i] ?? 0) % (sorted.length + 1), 0, all[e % all.length]));
  return sorted;
};

beforeEach(async () => {
  for (const account of [A, B, D]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

async function snapshot(t: ReturnType<typeof setup>) {
  const records = await loadInviteLinks(GROUP, A);
  return {
    links: records.filter((r) => !r.expiredStub).map((r) => ({ nonce: r.nonce, createdAt: r.createdAt, expiresAt: r.expiresAt, privateKey: r.privateKey, relays: r.relays, makerPubkey: r.makerPubkey })).sort((a, b) => a.nonce.localeCompare(b.nonce)),
    stubs: records.filter((r) => r.expiredStub).map((r) => ({ nonce: r.nonce, createdAt: r.createdAt, expiresAt: r.expiresAt })).sort((a, b) => a.nonce.localeCompare(b.nonce)),
    tombstones: (await t.session.tombstoneStore.listForHandover(GROUP)).map((x) => ({ key: `${x.kind}:${x.nonce}:${x.requester ?? ''}`, expiresAt: x.expiresAt })).sort((a, b) => a.key.localeCompare(b.key)),
  };
}

/** `drop`: the receiver loses its last message. `redate`: a store that overwrites on insert, re-dating every stub it holds (breaks the insert-only RULE). */
type Violation = 'drop' | 'redate';
async function receive(order: Order, again: boolean, violation?: Violation) {
  const dropLast = violation === 'drop';
  await clearAllInviteLinks();
  await clearLinkAdmissionStateForGroup(A, GROUP);
  const t = setup({ own: A, roster: { admins: [A, B, D], members: [A, B, D] } });
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  let id = 0;
  const run = order.slice(0, dropLast ? Math.max(0, order.length - 1) : undefined);
  for (const [author, message] of run) {
    await t.deliver(author, message, `h-${id++}`);
    if (violation === 'redate') for (const r of (await loadInviteLinks(GROUP, A)).filter((x) => x.expiredStub)) await set([A, r.nonce], { ...r, expiresAt: r.expiresAt + 1000 }, createInviteLinkStore());
  }
  const first = await snapshot(t);
  if (again) {
    for (const [author, message] of order) await t.deliver(author, message, `h-${id++}`);
    expect(await snapshot(t)).toEqual(first);
  }
  await t.session.dispose();
  t.jobs.dispose();
  return first;
}

async function check(spec: Spec, violation?: Violation) {
  const [p1, p2] = [await parts(spec, 'p1'), await parts(spec, 'p2')];
  const want = expected(spec);
  const forward = await receive(orderOf(spec, p1, p2), true, violation);
  const reference = await receive([...p1.map((m): [string, LinkHandoverMessage] => [B, m]), ...p2.map((m): [string, LinkHandoverMessage] => [D, m])], false, violation);
  const backward = await receive([...p2.map((m): [string, LinkHandoverMessage] => [D, m]), ...p1.map((m): [string, LinkHandoverMessage] => [B, m])], false, violation);
  expect(forward).toEqual(want); // equals the union (and, since every record in the spec carries one date, never re-dated)
  expect(reference).toEqual(forward); // order (P1, P2) equals the shuffled / repeated order
  expect(backward).toEqual(forward); // order (P2, P1) equals order (P1, P2)
}

describe('AC-XINV-3: handover merge is the SEC-9 union, commutative, idempotent and never re-dates', () => {
  it('property over real builder payloads, real packing, shuffled and repeated application', async () => {
    await fc.assert(fc.asyncProperty(specArb, (spec) => check(spec)), { numRuns: 60, seed: 0x5133, endOnFailure: true });
  }, 90_000);

  it('fails on a deliberate violation: a receiver that loses one delivered message is caught', async () => {
    const result = await fc.check(fc.asyncProperty(specArb, (spec) => check(spec, 'drop')), { numRuns: 20, seed: 0x5133 });
    expect(result.failed).toBe(true);
  }, 90_000);

  it('fails on a second deliberate violation: a store that overwrites on insert and re-dates stubs breaks the merge rule and is caught', async () => {
    const result = await fc.check(fc.asyncProperty(specArb, (spec) => check(spec, 'redate')), { numRuns: 40, seed: 0x5133 });
    expect(result.failed).toBe(true);
  }, 90_000);

  it('live-vs-stub for ONE nonce with a shared past expiry converges in both orders, and a deletion beats the live copy in both orders', async () => {
    const spec: Spec = {
      nonces: [{ n: 1, p1: 'live', p2: 'stub', deletedBy: 'none' }, { n: 2, p1: 'live', p2: 'live', deletedBy: 'p2' }, { n: 3, p1: 'stub', p2: 'live', deletedBy: 'none' }],
      tombs: [{ kind: 'denied', n: 1, requester: R1, p1: 0, p2: 2 }], bound: 6000, order: [], extras: [], at: [],
    };
    const [p1, p2] = [await parts(spec, 'p1'), await parts(spec, 'p2')];
    const fwd = await receive([...p1, ...p2].map((m, i): [string, LinkHandoverMessage] => [i < p1.length ? B : D, m]), true);
    expect(fwd.links.map((l) => l.nonce)).toEqual([]);
    expect(fwd.stubs.map((s) => s.nonce)).toEqual([nonce(1), nonce(3)]);
    expect(fwd.tombstones.find((x) => x.key.startsWith('denied'))?.expiresAt).toBe(TOMB_EXPIRY[2]); // the longer lifetime wins, both orders
  }, 30_000);
});
