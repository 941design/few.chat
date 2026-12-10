// @vitest-environment node
/**
 * S13, AC-XINV-2 (parking vs admin-list change) through the REAL composition root (`createGroupSessionMembership` over
 * fake-indexeddb; only the library client and relay transport are doubled): for every generated arrival order of
 * {message from X, promotion of X, promotion of the receiver A, non-member flood} (plus an optional redelivery of the message),
 * a message that fails the admin check on arrival and whose author and receiver both later pass it is applied exactly once
 * after the admin-list change (a second application leaves the store unchanged), and non-member flood never evicts it.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { DAY_MS, clearAllInviteLinks, loadInviteLinks } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { MAX_PARKED_ADMIN_MESSAGES } from '@/src/lib/marmot/linkAdmission/parkingStore';
import { A, GROUP, setup } from './helpers/sessionHarness';

const X = 'ee'.repeat(32);
const Y = 'c3'.repeat(32);
/** Listed in `group.admins` but holds no leaf: never an active admin, never authenticated (N-S12). */
const Z = 'f7'.repeat(32);
const MNONCE = '00000000000000000000000000000abc';
const now = Date.now();
const wire = (nonce: string, maker: string) => ({ nonce, createdAt: now - 1000, expiresAt: now - 1000 + DAY_MS, makerPubkey: maker, privateKey: '77'.repeat(32), relays: ['wss://relay.example'] });

type EventName = 'message' | 'promoteX' | 'promoteA' | 'flood';
const EVENTS: EventName[] = ['message', 'promoteX', 'promoteA', 'flood'];

/** Every iteration of a property starts from empty stores (the stores are module-global, `beforeEach` runs once per test). */
async function reset() {
  for (const account of [A, X, Y]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
}
beforeEach(reset);

interface Case { perm: number[]; floodAuthors: number; floodEach: number; redeliver: 'none' | 'same-id' | 'new-id'; redeliverAt: number; kind: 'link-created' | 'link-handover' }

const permutation = (keys: number[]): EventName[] => EVENTS.map((e, i) => ({ e, k: keys[i] ?? 0, i })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.e);

/** Runs one order and returns the violations (an empty list when every guarantee holds). */
async function run(c: Case, sabotage = false): Promise<string[]> {
  await reset();
  const t = setup({ own: A, roster: { admins: [Y], listed: [Y, Z], members: [A, X, Y] } });
  const added: string[] = [];
  t.session.linkAdmission.registerHooks({ onLinksChanged: (change) => { if (change.change === 'added') added.push(change.nonce); } });
  const sync = async () => { t.roster.listed = [...new Set([...t.roster.admins, Z])]; await t.session.syncOverlay(t.group as unknown as MarmotGroup); await t.jobs.idle(); };
  await sync();
  const message = c.kind === 'link-created'
    ? { type: 'link-created', groupId: GROUP, link: wire(MNONCE, X) }
    : { type: 'link-handover', groupId: GROUP, links: [wire(MNONCE, X)], stubs: [], tombstones: [] };
  let delivered = 0;
  const deliverMessage = async (id: string) => { await t.deliver(X, message, id); await t.jobs.idle(); delivered++; };
  const flood = async () => {
    for (let a = 0; a < c.floodAuthors; a++) {
      const author = (0x10 + a).toString(16).padStart(2, '0').repeat(32); // never a member
      for (let i = 0; i < c.floodEach; i++) await t.deliver(author, { type: 'link-created', groupId: GROUP, link: wire((a * 1000 + i + 1).toString(16).padStart(32, '0'), author) }, `f-${a}-${i}`);
    }
    // the listed-but-leafless admin floods too: it is not a member, so nothing of it is authenticated or parked
    await t.deliver(Z, { type: 'link-created', groupId: GROUP, link: wire('00000000000000000000000000000fff', Z) }, 'z-1');
    await t.jobs.idle();
  };
  const order = permutation(c.perm);
  const steps: Array<() => Promise<void>> = order.map((e) => async () => {
    if (e === 'message') await deliverMessage('m1');
    else if (e === 'flood') await flood();
    else if (e === 'promoteX') { if (!sabotage) t.roster.admins = [...new Set([...t.roster.admins, X])]; await sync(); }
    else { t.roster.admins = [...new Set([...t.roster.admins, A])]; await sync(); }
  });
  if (c.redeliver !== 'none') steps.splice(c.redeliverAt % (steps.length + 1), 0, () => deliverMessage(c.redeliver === 'same-id' ? 'm1' : 'm2'));
  for (const s of steps) await s();
  await t.session.handoverSync.idle();
  await t.jobs.idle();

  const violations: string[] = [];
  const after = await loadInviteLinks(GROUP, A);
  const mine = after.filter((l) => l.nonce === MNONCE);
  if (mine.length !== 1) violations.push(`message applied ${mine.length} times in the store`);
  else if (mine[0].ownerPubkey !== A || mine[0].makerPubkey !== X) violations.push('applied record has the wrong owner or maker');
  if (added.filter((n) => n === MNONCE).length !== 1) violations.push(`link added ${added.filter((n) => n === MNONCE).length} times`);
  if ((await t.session.parkingStore.listForGroup(GROUP)).length !== 0) violations.push('parking store not empty after both promotions');
  if (after.some((l) => l.nonce !== MNONCE)) violations.push('a flood message was applied');
  // A second application leaves the store unchanged: a further admin-list change re-evaluates parking again.
  t.roster.admins = [...t.roster.admins, 'd4'.repeat(32)];
  await sync();
  t.roster.admins = t.roster.admins.slice(0, -1);
  await sync();
  if (JSON.stringify(await loadInviteLinks(GROUP, A)) !== JSON.stringify(after)) violations.push('a later admin-list change altered the store');
  if (added.length !== 1) violations.push(`onLinksChanged fired ${added.length} times in total`);
  void delivered;
  await t.session.dispose();
  t.jobs.dispose();
  return violations;
}

const caseArb: fc.Arbitrary<Case> = fc.record({
  perm: fc.array(fc.nat(), { minLength: 4, maxLength: 4 }),
  floodAuthors: fc.constantFrom(0, 3, 14),
  floodEach: fc.constantFrom(1, 22),
  redeliver: fc.constantFrom('none', 'same-id', 'new-id' as const),
  redeliverAt: fc.nat(),
  kind: fc.constantFrom('link-created', 'link-handover' as const),
});

describe('AC-XINV-2: a message that fails the admin check, then passes it, is applied exactly once and never evicted by non-member flood', () => {
  it('property over generated arrival orders (permutation of the four events, redelivery, flood size, message kind)', async () => {
    await fc.assert(fc.asyncProperty(caseArb, async (c) => { expect(await run(c)).toEqual([]); }), { numRuns: 24, seed: 0x5132, endOnFailure: true });
  }, 90_000);

  it('a flood larger than the parking account cap, from non-members, still cannot evict (the cap is reachable only by parkable authors)', async () => {
    const authors = Math.ceil(MAX_PARKED_ADMIN_MESSAGES / 20) + 2;
    expect(await run({ perm: [0, 1, 2, 3], floodAuthors: authors, floodEach: 22, redeliver: 'none', redeliverAt: 0, kind: 'link-created' })).toEqual([]);
    expect(await run({ perm: [1, 0, 3, 2], floodAuthors: authors, floodEach: 22, redeliver: 'none', redeliverAt: 0, kind: 'link-created' })).toEqual([]);
  }, 90_000);

  it('the property is not vacuous: the message really is parked (alone) while flood arrives, and is applied only by the admin-list change', async () => {
    const t = setup({ own: A, roster: { admins: [Y], listed: [Y, Z], members: [A, X, Y] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.deliver(X, { type: 'link-created', groupId: GROUP, link: wire(MNONCE, X) }, 'm1');
    for (let i = 0; i < 260; i++) await t.deliver((0x40 + (i % 13)).toString(16).repeat(32), { type: 'link-created', groupId: GROUP, link: wire((i + 1).toString(16).padStart(32, '0'), X) }, `fl-${i}`);
    await t.jobs.idle();
    expect((await t.session.parkingStore.listForGroup(GROUP)).map((r) => r.author)).toEqual([X]);
    expect(await loadInviteLinks(GROUP, A)).toEqual([]);
    t.roster.admins = [Y, X, A];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    expect((await loadInviteLinks(GROUP, A)).map((l) => l.nonce)).toEqual([MNONCE]);
    await t.session.dispose();
    t.jobs.dispose();
  }, 30_000);

  it('fails on a deliberate violation: if the author is never promoted the property reports the unapplied message', async () => {
    const result = await fc.check(fc.asyncProperty(caseArb, async (c) => { expect(await run(c, true)).toEqual([]); }), { numRuns: 6, seed: 0x5132 });
    expect(result.failed).toBe(true);
  }, 60_000);
});
