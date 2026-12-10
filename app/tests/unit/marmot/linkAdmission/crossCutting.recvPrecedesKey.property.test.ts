// @vitest-environment node
/**
 * S13, AC-RECV-5 (request precedes key): through the REAL composition root, for every generated ordering of
 * {link key received (a `link-created` through the real inbound handler), request published (on the relay: stored, and
 * delivered live to whatever subscription is open), admin promoted, admin online (session start)}, the admin that holds the
 * key has exactly one pending row for the request. The receiver starts as a non-admin, so a key that arrives first is PARKED
 * and the promotion releases it; a request that arrives before the key is read back by the key's backfill. A listed-but-leafless
 * admin sits in `group.admins` throughout and must change nothing. Only the library client and the per-key relay transport are
 * doubled: a relay-shaped store with NO replay on subscribe, so a request published before the key is found only by the real
 * `until`-paginated backfill (disabling the backfill fails the property). A RESEND (same requester and link, another event id)
 * must still leave exactly one row, which is what "more than one row" can fail on.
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
import { LINK_NONCE, freshLink, requestWithResend, rowsOf, settleUntil, wireLinkOf } from './helpers/crossCuttingWorld';

const Z = 'f7'.repeat(32); // listed in group.admins, holds no leaf
type EventName = 'key' | 'request' | 'promote' | 'online';
const EVENTS: EventName[] = ['key', 'request', 'promote', 'online'];

/** Every iteration of a property starts from empty stores (the stores are module-global, `beforeEach` runs once per test). */
async function reset() {
  for (const account of [A, B]) await deleteGroup(GROUP, account);
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllLinkAdmissionState();
  await clearAllLinkKeySeen();
}
beforeEach(reset);

interface Case { keys: number[]; redeliver: boolean; keyTwice: boolean; resend: boolean }

/** Violations of the property for one ordering. `sabotage`: the relay retains nothing (a request published before the key is lost). */
async function run(c: Case, sabotage = false): Promise<string[]> {
  await reset();
  // replayOnSubscribe: false => a subscription sees only live events; a request published BEFORE the key is found only by the real backfill.
  const t = setup({ own: A, roster: { admins: [B], listed: [B, Z], members: [A, B] }, linkKeyRelay: { replayOnSubscribe: false } });
  const link = freshLink();
  const { first: request, resend } = requestWithResend(link);
  const sync = async () => { t.roster.listed = [...new Set([...t.roster.admins, Z])]; await t.session.syncOverlay(t.group as unknown as MarmotGroup); await t.jobs.idle(); };
  await sync();
  const emit = () => { for (const net of t.linkKeyNets.nets) if (!net.closed) { net.emit(request.wrap); if (c.resend) net.emit(resend.wrap); } };
  const steps = EVENTS.map((e, i) => ({ e, k: c.keys[i] ?? 0, i })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.e);
  let keySeq = 0;
  for (const e of steps) {
    if (e === 'key') {
      await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLinkOf(link, B) }, `key-${keySeq++}`);
      if (c.keyTwice) await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLinkOf(link, B) }, `key-${keySeq++}`);
    } else if (e === 'request') {
      if (!sabotage) { t.linkKeyNets.store.push(request.wrap); if (c.resend) t.linkKeyNets.store.push(resend.wrap); }
      emit(); // a relay delivers a newly stored event to every open subscription; a closed one finds it by backfill
    } else if (e === 'promote') {
      t.roster.admins = [A, B];
      await sync();
    } else {
      await t.session.start();
    }
    await t.jobs.idle();
  }
  if (c.redeliver) emit();
  await t.jobs.idle();

  const violations: string[] = [];
  const held = await settleUntil(async () => (await rowsOf()).length >= 1, sabotage ? 400 : 3000);
  const rows = await rowsOf();
  const stored = await getInviteLink(LINK_NONCE, A);
  if (!stored || stored.ownerPubkey !== A) violations.push('the admin does not hold the key');
  if (!held || rows.length === 0) violations.push('no pending row although the key is held');
  if (rows.length > 1) violations.push(`${rows.length} pending rows for one request`);
  if (rows.length === 1 && ![request.rumorId, resend.rumorId].includes(rows[0].eventId)) violations.push('the row is not the published request');
  if (!t.session.linkKeyReceive.activeNonces().includes(LINK_NONCE)) violations.push('the key is held but not listened on');
  await t.session.dispose();
  t.jobs.dispose();
  return violations;
}

const caseArb: fc.Arbitrary<Case> = fc.record({
  keys: fc.array(fc.nat(), { minLength: 4, maxLength: 4 }),
  redeliver: fc.boolean(), keyTwice: fc.boolean(), resend: fc.boolean(),
});

describe('AC-RECV-5: the pending row appears once the key is held, for every ordering', () => {
  it('property over generated orderings of {key, request, promotion, online}', async () => {
    await fc.assert(fc.asyncProperty(caseArb, async (c) => { expect(await run(c)).toEqual([]); }), { numRuns: 30, seed: 0x5135, endOnFailure: true });
  }, 120_000);

  it('every one of the 24 orderings, with and without a redelivery and a resend', async () => {
    const perms = (xs: number[]): number[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    for (const p of perms([0, 1, 2, 3])) for (const redeliver of [true, false]) {
      expect(await run({ keys: p, redeliver, keyTwice: false, resend: redeliver })).toEqual([]);
    }
  }, 180_000);

  it('fails on a deliberate violation: a relay that retains nothing loses every request published before the key', async () => {
    const result = await fc.check(fc.asyncProperty(caseArb, async (c) => { expect(await run(c, true)).toEqual([]); }), { numRuns: 12, seed: 0x5135 });
    expect(result.failed).toBe(true);
  }, 60_000);
});
