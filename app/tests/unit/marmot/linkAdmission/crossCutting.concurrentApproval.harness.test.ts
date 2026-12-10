// @vitest-environment node
/**
 * S13, AC-ADM-9 (concurrent approval) over REAL clients and the REAL composition root (`helpers/realAdmissionWorld.ts`): two
 * admins approve the same request, through `session.approveJoinRequest` (inviter chain, MLS Add commit, admission proof,
 * `request-resolved`), under generated interleavings of the two approvals' commit publication and ingestion. The same-epoch
 * fork is staged with the hold transport: an admin's inbound kind-445 events published by the other admin are held until
 * released (learnings `stage-deterministic-same-epoch-fork-rewind`, `marmot-same-epoch-fork-winner-equal`; which branch wins
 * is not predictable, so every assertion is symmetric).
 *
 * End state asserted for EVERY interleaving: R holds exactly one leaf; A, B and R are on one epoch; a message R sends is
 * received by both admins and a message from each admin is received by R; no error surfaced in either session; no pending
 * row (stored or visible) on either admin; and the two approvals ended as one `invited` winner whose Add survived and a loser
 * that is either `invited` (its Add lost the fork) or `already-member`.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { putPendingJoinRequest, loadPendingJoinRequests, type PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { saveOutboundJoinRequest } from '@/src/lib/marmot/outboundJoinRequests';
import { getInviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { DAVE, NONCE, buildWorld, npubOf, sleep, until, type World } from './helpers/realAdmissionWorld';
import type { RealPeer } from './helpers/realSessionPeer';

let world: World | undefined;
afterEach(async () => { await world?.stop(); world = undefined; });

interface Interleaving {
  /** A holds B's commits / B holds A's commits (inbound) until both approvals have been published. */
  aHoldsB: boolean;
  bHoldsA: boolean;
  /** Who starts first; `both` starts them in the same tick. */
  start: 'a' | 'b' | 'both';
  /** Which admin's held events are released first. */
  releaseFirst: 'a' | 'b';
}

async function run(c: Interleaving, opts: { heal?: boolean; patience?: number } = {}): Promise<void> {
  const heal = opts.heal ?? true;
  const patience = (ms: number) => opts.patience ?? ms;
  const w = (world = await buildWorld());
  const { a, b, r } = w;
  const created = await a.session.createLink({ groupId: w.groupId, groupName: 'Club', nonce: NONCE, adminNpub: npubOf(a) });
  await created.replication;
  const linkPubkey = getPublicKey(Uint8Array.from(Buffer.from(created.link.privateKey as string, 'hex')));
  await saveOutboundJoinRequest({ nonce: NONCE, accountPubkey: r.pubkey, adminPubkeyHex: DAVE, groupName: 'Club', sentAt: Date.now() - 1000, linkPubkey });
  const request: PendingJoinRequest = { pubkeyHex: r.pubkey, nonce: NONCE, groupId: w.groupId, receivedAt: Date.now(), nickname: 'Rae', eventId: 'req-adm9' };
  await putPendingJoinRequest(a.pubkey, request);
  await putPendingJoinRequest(b.pubkey, request);

  const fromB = (e: { id: string }) => b.hold.published.some((p) => p.id === e.id);
  const fromA = (e: { id: string }) => a.hold.published.some((p) => p.id === e.id);
  if (c.aHoldsB) a.hold.holdOnly((e) => e.kind === 445 && fromB(e));
  if (c.bHoldsA) b.hold.holdOnly((e) => e.kind === 445 && fromA(e));

  const approve = (p: RealPeer) => p.session.approveJoinRequest(request);
  let pa: ReturnType<typeof approve>;
  let pb: ReturnType<typeof approve>;
  if (c.start === 'both') { pa = approve(a); pb = approve(b); }
  else if (c.start === 'a') { pa = approve(a); await sleep(150); pb = approve(b); }
  else { pb = approve(b); await sleep(150); pa = approve(a); }
  const [outA, outB] = await Promise.all([pa, pb]);

  // Both Add commits are published; only now does either side ingest the other's.
  if (!heal) { /* injected violation: the two admins never ingest each other's commit */ }
  else if (c.releaseFirst === 'a') { a.hold.holdOnly(null); await sleep(100); b.hold.holdOnly(null); } else { b.hold.holdOnly(null); await sleep(100); a.hold.holdOnly(null); }

  const groupA = await w.groupOf(a);
  const groupB = await w.groupOf(b);
  await until(async () => {
    const rGroups = await r.account.handle.client.groups.list();
    return rGroups.length === 1 && groupA.leaves(r.pubkey).length === 1 && groupB.leaves(r.pubkey).length === 1;
  }, 'R joined and both admins see one leaf for R', 60_000);
  const groupR = await w.groupOf(r);
  await until(() => groupA.epoch === groupB.epoch && groupB.epoch === groupR.epoch, 'one epoch for A, B and R', patience(40_000));
  await Promise.all([groupA.synced(), groupB.synced(), groupR.synced()]);

  // R holds a Welcome per approving admin. Once R has no invitation left to decide, the library kept or rebased its branch; the
  // admins' messages are then the proof R is on THEIR branch (an epoch number alone cannot tell two same-epoch branches apart).
  await until(async () => (await r.account.handle.client.invitations.pending()).length === 0, 'R decided every Welcome it received', patience(40_000));
  const fromAdminA = await a.sendMessage(w.groupId, 'hello from A');
  const fromAdminB = await b.sendMessage(w.groupId, 'hello from B');
  const heard = (p: RealPeer, ...ids: string[]) => () => { const got = new Set(p.history.retained(w.groupId).map((e) => e.rumor.id)); return ids.every((id) => got.has(id)); };
  await until(heard(r, fromAdminA, fromAdminB), 'R received A and B (R is on the admins\' branch)', patience(40_000));
  await until(heard(b, fromAdminA), 'B received A', patience(40_000));
  await until(heard(a, fromAdminB), 'A received B', patience(40_000));
  const fromR = await r.sendMessage(w.groupId, 'hello from R');
  await until(heard(a, fromR, fromAdminB), 'A received R and B', patience(40_000));
  await until(heard(b, fromR, fromAdminA), 'B received R and A', patience(40_000));

  // Exactly once, one epoch.
  for (const g of [groupA, groupB, groupR]) expect([...g.members()].filter((m) => m === r.pubkey)).toHaveLength(1);
  expect(groupA.epoch).toBe(groupB.epoch);
  expect(groupB.epoch).toBe(groupR.epoch);
  expect(groupA.leaves(r.pubkey)).toHaveLength(1);

  // No lingering rows on either admin, no surfaced error, outcomes are the two legal ones.
  await until(async () => (await a.session.visiblePendingRequests(w.groupId)).length === 0 && (await b.session.visiblePendingRequests(w.groupId)).length === 0
    && (await loadPendingJoinRequests(w.a.pubkey, w.groupId)).length === 0
    && (await loadPendingJoinRequests(w.b.pubkey, w.groupId)).length === 0, 'no pending row on either admin', 30_000);
  for (const p of [a, b, r]) expect(p.errors).toEqual([]);
  for (const out of [outA, outB]) expect(out).toMatchObject({ ok: true });
  const kinds = [(outA as { kind?: string }).kind, (outB as { kind?: string }).kind];
  expect(kinds.filter((k) => k === 'invited').length).toBeGreaterThanOrEqual(1);
  for (const k of kinds) expect(['invited', 'already-member']).toContain(k);
}

/** The whole interleaving space (2 x 2 x 3 x 2 = 24), enumerated rather than sampled. */
const ALL: Interleaving[] = [true, false].flatMap((aHoldsB) => [true, false].flatMap((bHoldsA) =>
  (['a', 'b', 'both'] as const).flatMap((start) => (['a', 'b'] as const).map((releaseFirst) => ({ aHoldsB, bHoldsA, start, releaseFirst })))));

describe('AC-ADM-9: simultaneous approval by two admins converges on one membership of R, one epoch, delivered messages, no rows, no errors', () => {
  it.each(['a', 'b'] as const)('either admin sharing one device can approve a real link request (%s)', async (approver) => {
    const w = (world = await buildWorld());
    const { a, b, r, groupId } = w;
    const created = await a.session.createLink({ groupId, groupName: 'Club', nonce: NONCE, adminNpub: npubOf(a) });
    await created.replication;
    await vi.waitFor(async () => {
      expect(await getInviteLink(NONCE, a.pubkey)).toMatchObject({ ownerPubkey: a.pubkey, makerPubkey: a.pubkey });
      expect(await getInviteLink(NONCE, b.pubkey)).toMatchObject({ ownerPubkey: b.pubkey, makerPubkey: a.pubkey });
    }, { timeout: 3000 });
    const url = new URL(created.url);
    await r.session.sendJoinRequest({
      adminPubkeyHex: a.pubkey, nonce: NONCE, groupName: 'Club', requesterName: 'Rae',
      linkKey: url.searchParams.get('key')!, relayHint: url.searchParams.get('relay')!,
    });
    await until(async () => (await a.session.visiblePendingRequests(groupId)).length === 1 &&
      (await b.session.visiblePendingRequests(groupId)).length === 1, 'both admins have their own pending row');
    const [row] = await w[approver].session.visiblePendingRequests(groupId);
    expect(await w[approver].session.approveJoinRequest(row)).toMatchObject({ ok: true, kind: 'invited' });
    await until(async () => {
      const groups = await r.account.handle.client.groups.list();
      return groups.length === 1 && groups[0].id === groupId && groups[0].leaves(r.pubkey).length === 1;
    }, 'the requester joins once');
    await until(async () => (await a.session.visiblePendingRequests(groupId)).length === 0 &&
      (await b.session.visiblePendingRequests(groupId)).length === 0, 'both pending lists converge');
  }, 30_000);

  it('the staged race: both admins hold each other\'s commit, both approve in the same tick, then release', async () => {
    await run({ aHoldsB: true, bHoldsA: true, start: 'both', releaseFirst: 'a' });
  }, 240_000);

  it('sequential: once A\'s approval is ingested, B\'s approval of the same request ends already-member and sends no second Welcome', async () => {
    const w2 = (world = await buildWorld());
    const { a, b, r } = w2;
    const created = await a.session.createLink({ groupId: w2.groupId, groupName: 'Club', nonce: NONCE, adminNpub: npubOf(a) });
    await created.replication;
    await saveOutboundJoinRequest({ nonce: NONCE, accountPubkey: r.pubkey, adminPubkeyHex: DAVE, groupName: 'Club', sentAt: Date.now() - 1000, linkPubkey: getPublicKey(Uint8Array.from(Buffer.from(created.link.privateKey as string, 'hex'))) });
    const request: PendingJoinRequest = { pubkeyHex: r.pubkey, nonce: NONCE, groupId: w2.groupId, receivedAt: Date.now(), nickname: 'Rae', eventId: 'req-seq' };
    await putPendingJoinRequest(a.pubkey, request);
    await putPendingJoinRequest(b.pubkey, request);
    expect(await a.session.approveJoinRequest(request)).toMatchObject({ ok: true, kind: 'invited' });
    const groupB = await w2.groupOf(b);
    await until(() => groupB.leaves(r.pubkey).length === 1, 'B ingested A\'s Add');
    const wraps = w2.relay.storedEvents.filter((e) => e.kind === 1059).length;
    expect(await b.session.approveJoinRequest(request)).toMatchObject({ ok: true, kind: 'already-member' });
    await sleep(300);
    expect(w2.relay.storedEvents.filter((e) => e.kind === 1059).length - wraps).toBeLessThanOrEqual(2); // announcements only, never a second Welcome
    for (const p of [a, b, r]) expect(p.errors).toEqual([]);
  }, 120_000);

  it('fails on a deliberate violation: two admins that never ingest each other\'s commit are reported as unconverged', async () => {
    await expect(run({ aHoldsB: true, bHoldsA: true, start: 'both', releaseFirst: 'a' }, { heal: false, patience: 4000 })).rejects.toThrow(/timed out|expected/);
  }, 120_000);

  it('every one of the 24 interleavings of the two approvals\' commit publication and ingestion (hold A<-B, hold B<-A, start order, release order)', async () => {
    expect(ALL).toHaveLength(24);
    for (const c of ALL) await run(c).catch((e) => { throw new Error(`interleaving ${JSON.stringify(c)}: ${String(e)}`); });
  }, 300_000);
});
