// @vitest-environment node
/**
 * S13, AC-XINV-1 (tombstones vs backfill / resurrection) through the REAL composition root: generated sequences over
 * {request delivery, request re-delivery, backfill, denial, approval, deletion, `link-created`, `link-deleted`} reach the
 * receiving admin through its real inbound handler (admin messages from B) and its real link-key receive path (requests
 * wrapped to the link key, delivered live and by backfill). A listed-but-leafless admin Z forges deletions and denials: never
 * authenticated, so no effect.
 *
 * After EVERY event the stored state is compared with an independent model of the guarantee:
 *   - no pending row for a request covered by a denial or approval tombstone (denied: stored row consumed; approved: row hidden);
 *   - no row ever created for a request that arrives after the nonce's deletion tombstone applied (rows decided before the
 *     deletion stay, AC-ADM-10: a link deleted while an approval is in flight lets the approval complete);
 *   - no live record for a nonce whose `link-deleted` was applied, and `link-created` after it never revives it;
 *   - at most one row per (nonce, requester).
 * Note on the literal AC wording: a row that already exists when the deletion arrives is kept by design (AC-ADM-10 / AC-ADM-8);
 * the property therefore pins "no NEW row after the tombstone", which is the resurrection guarantee.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { clearAllInviteLinks, getInviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { clearAllLinkAdmissionState } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { clearAllLinkKeySeen } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { A, B, GROUP, setup } from './helpers/sessionHarness';
import { LINK_NONCE, freshLink, requestWithResend, rowsOf, settleUntil, sleep, wireLinkOf } from './helpers/crossCuttingWorld';

const Z = 'f7'.repeat(32); // listed in group.admins, holds no leaf

type Ev =
  | { t: 'created' } | { t: 'deleted' } | { t: 'request'; r: 0 | 1 } | { t: 'resend'; r: 0 | 1 } | { t: 'redeliver'; r: 0 | 1 } | { t: 'backfill' }
  | { t: 'deny'; r: 0 | 1 } | { t: 'approve'; r: 0 | 1 } | { t: 'zForge' };

const evArb: fc.Arbitrary<Ev> = fc.oneof(
  fc.constant<Ev>({ t: 'created' }), fc.constant<Ev>({ t: 'deleted' }), fc.constant<Ev>({ t: 'backfill' }), fc.constant<Ev>({ t: 'zForge' }),
  fc.constantFrom<0 | 1>(0, 1).map((r): Ev => ({ t: 'request', r })), fc.constantFrom<0 | 1>(0, 1).map((r): Ev => ({ t: 'redeliver', r })), fc.constantFrom<0 | 1>(0, 1).map((r): Ev => ({ t: 'resend', r })),
  fc.constantFrom<0 | 1>(0, 1).map((r): Ev => ({ t: 'deny', r })), fc.constantFrom<0 | 1>(0, 1).map((r): Ev => ({ t: 'approve', r })),
);

/** Every iteration of a property starts from empty stores (the stores are module-global, `beforeEach` runs once per test). */
async function reset() {
  for (const account of [A, B]) await deleteGroup(GROUP, account);
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllLinkAdmissionState();
  await clearAllLinkKeySeen();
}
beforeEach(reset);

/** The independent model of the guarantee. */
interface Model { held: boolean; deleted: boolean; published: Set<0 | 1>; denied: Set<0 | 1>; approved: Set<0 | 1>; rows: Set<0 | 1> }
const freshModel = (): Model => ({ held: false, deleted: false, published: new Set(), denied: new Set(), approved: new Set(), rows: new Set() });
function modelStep(m: Model, e: Ev): void {
  const process = (r: 0 | 1) => { if (m.held && !m.deleted && !m.denied.has(r)) m.rows.add(r); };
  switch (e.t) {
    case 'created': if (!m.deleted) { m.held = true; for (const r of m.published) process(r); } break;
    case 'deleted': m.deleted = true; m.held = false; break; // the tombstone is recorded either way; the live record goes
    case 'request': case 'resend': m.published.add(e.r); process(e.r); break; // a resend is the same request under another event id
    case 'redeliver': if (m.published.has(e.r)) process(e.r); break;
    case 'backfill': if (m.held) for (const r of m.published) process(r); break;
    case 'deny': m.denied.add(e.r); m.rows.delete(e.r); break;
    case 'approve': m.approved.add(e.r); break;
    case 'zForge': break;
  }
}

async function run(events: readonly Ev[], sabotage = false): Promise<string[]> {
  await reset();
  const t = setup({ own: A, roster: { admins: [A, B], listed: [A, B, Z], members: [A, B] } });
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  const link = freshLink();
  const pairs = [requestWithResend(link, 'Rae'), requestWithResend(link, 'Sam')];
  const wraps = pairs.map((x) => x.first);
  const model = freshModel();
  const violations: string[] = [];
  let id = 0;
  const resolved = (r: 0 | 1, outcome: 'approved' | 'denied') => ({ type: 'request-resolved', groupId: GROUP, nonce: LINK_NONCE, requester: wraps[r].requester, outcome });
  const emit = (r: 0 | 1) => { for (const net of t.linkKeyNets.nets) if (!net.closed) net.emit(wraps[r].wrap); };

  const observed = async () => {
    const rows = await rowsOf();
    const visible = (await t.session.visiblePendingRequests(GROUP)).filter((x) => x.nonce === LINK_NONCE);
    const stored = await getInviteLink(LINK_NONCE, A);
    return {
      rows: rows.map((x) => wraps.findIndex((w) => w.requester === x.pubkeyHex)).sort(),
      rowCount: rows.length,
      visible: visible.map((x) => wraps.findIndex((w) => w.requester === x.pubkeyHex)).sort(),
      live: stored !== undefined && stored.expiredStub !== true && typeof stored.privateKey === 'string',
    };
  };
  const expectedNow = () => ({
    rows: [...model.rows].sort(),
    visible: [...model.rows].filter((r) => !model.approved.has(r)).sort(),
    live: model.held,
  });

  for (const e of events) {
    modelStep(model, e);
    switch (e.t) {
      case 'created': await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLinkOf(link, B) }, `ev-${id++}`); break;
      case 'deleted': await t.deliver(B, { type: 'link-deleted', groupId: GROUP, nonce: LINK_NONCE }, `ev-${id++}`); break;
      case 'request': t.linkKeyNets.store.push(wraps[e.r].wrap); emit(e.r); break;
      case 'resend': t.linkKeyNets.store.push(pairs[e.r].resend.wrap); for (const net of t.linkKeyNets.nets) if (!net.closed) net.emit(pairs[e.r].resend.wrap); break;
      case 'redeliver': if (model.published.has(e.r)) emit(e.r); break; // only a request that was published can be delivered again
      case 'backfill': if (model.held) { await t.session.linkKeyReceive.stop(LINK_NONCE); await t.session.linkKeyReceive.start({ nonce: LINK_NONCE }); } break;
      case 'deny': if (!sabotage) await t.deliver(B, resolved(e.r, 'denied'), `ev-${id++}`); break;
      case 'approve': await t.deliver(B, resolved(e.r, 'approved'), `ev-${id++}`); break;
      case 'zForge':
        await t.deliver(Z, { type: 'link-deleted', groupId: GROUP, nonce: LINK_NONCE }, `ev-${id++}`);
        await t.deliver(Z, resolved(0, 'denied'), `ev-${id++}`);
        await t.deliver(Z, resolved(1, 'approved'), `ev-${id++}`);
        break;
    }
    await t.jobs.idle();
    const want = expectedNow();
    await settleUntil(async () => JSON.stringify(await observed().then((o) => ({ rows: o.rows, visible: o.visible, live: o.live }))) === JSON.stringify(want), sabotage ? 300 : 1500, 5);
  }
  await sleep(70); // a late duplicate or resurrection would show up here
  await t.jobs.idle();
  const got = await observed();
  const want = expectedNow();
  if (got.rowCount !== got.rows.length || new Set(got.rows).size !== got.rows.length) violations.push(`more than one row for a request: ${JSON.stringify(got.rows)}`);
  if (JSON.stringify(got.rows) !== JSON.stringify(want.rows)) violations.push(`stored rows ${JSON.stringify(got.rows)} != expected ${JSON.stringify(want.rows)}`);
  if (JSON.stringify(got.visible) !== JSON.stringify(want.visible)) violations.push(`visible rows ${JSON.stringify(got.visible)} != expected ${JSON.stringify(want.visible)}`);
  for (const r of model.denied) if (got.rows.includes(r)) violations.push(`a row for a denied request ${r}`);
  for (const r of model.approved) if (got.visible.includes(r)) violations.push(`a visible row for an approved request ${r}`);
  if (model.deleted && got.live) violations.push('a live record for a deleted nonce');
  if (got.live !== want.live) violations.push(`link live=${got.live}, expected ${want.live}`);
  await t.session.dispose();
  t.jobs.dispose();
  return violations;
}

const seqArb = fc.array(evArb, { minLength: 2, maxLength: 9 });

describe('AC-XINV-1: a tombstoned request never yields a pending row and a deleted link is never revived', () => {
  it('property over generated sequences of delivery, redelivery, backfill, denial, approval, deletion, link-created, link-deleted', async () => {
    await fc.assert(fc.asyncProperty(seqArb, async (events) => { expect(await run(events)).toEqual([]); }), { numRuns: 60, seed: 0x5131_1, endOnFailure: true });
  }, 180_000);

  it('the named adversarial sequences: delete then link-created, deny then backfill, approve then redeliver', async () => {
    const R = (r: 0 | 1) => ({ t: 'request', r }) as Ev;
    expect(await run([{ t: 'created' }, { t: 'deleted' }, { t: 'created' }, R(0), { t: 'backfill' }])).toEqual([]);
    expect(await run([{ t: 'created' }, R(0), { t: 'deny', r: 0 }, { t: 'backfill' }, { t: 'redeliver', r: 0 }, R(1), { t: 'resend', r: 0 }, { t: 'resend', r: 1 }])).toEqual([]);
    expect(await run([R(0), { t: 'approve', r: 0 }, { t: 'created' }, { t: 'redeliver', r: 0 }, { t: 'zForge' }])).toEqual([]);
    expect(await run([R(1), { t: 'deny', r: 1 }, { t: 'created' }, { t: 'backfill' }, { t: 'deleted' }, { t: 'redeliver', r: 1 }])).toEqual([]);
  }, 60_000);

  it('fails on a deliberate violation: a lost denial lets the request reappear and the property reports it', async () => {
    const result = await fc.check(fc.asyncProperty(seqArb, async (events) => { expect(await run(events, true)).toEqual([]); }), { numRuns: 25, seed: 0x5131_1 });
    expect(result.failed).toBe(true);
  }, 90_000);
});
