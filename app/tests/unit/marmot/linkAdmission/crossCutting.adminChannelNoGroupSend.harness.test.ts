// @vitest-environment node
/**
 * S13, AC-CHAN-3 (co-owned with S2) over the REAL assembled composition: every admin-channel flow (create, delete, resolve
 * (approve and deny), handover, sync, forward) runs through three real sessions over real library clients and one `FakeRelay`
 * (`helpers/realAdmissionWorld.ts`). Evidence per flow:
 *   1. the real group handles are wrapped with `groupSendSpy.wrap`: zero `group.send` calls on every peer, for the whole run;
 *   2. the admin-channel messages were DELIVERED (the library's per-recipient status) and RECEIVED (the recipient's inbox handler)
 *      and took effect on the recipient where observable (tombstones, link deletion);
 *   3. relay-level kind-445 counts, which `groupSendSpy` alone cannot give (it proxies handles it wrapped and misses freshly
 *      fetched ones): a flow that is no MLS commit adds ZERO kind-445 events to the relay; the two commit flows (approval's
 *      Add, promotion) add exactly one, the commit itself; and the admin messages travelled as gift wraps (kind 1059).
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadPendingJoinRequests, putPendingJoinRequest, type PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { NONCE, buildWorld, npubOf, until, type World } from './helpers/realAdmissionWorld';
import type { RealPeer } from './helpers/realSessionPeer';

let w: World;
beforeAll(async () => { w = await buildWorld(); }, 120_000);
afterAll(async () => { await w?.stop(); });

const kinds = (kind: number) => w.relay.storedEvents.filter((e) => e.kind === kind).length;
type Mark = { k445: number; k1059: number; deliveries: Map<RealPeer, number>; received: Map<RealPeer, number> };
const mark = (): Mark => ({
  k445: kinds(445), k1059: kinds(1059),
  deliveries: new Map([w.a, w.b, w.r].map((p) => [p, p.adminDeliveries.length])),
  received: new Map([w.a, w.b, w.r].map((p) => [p, p.adminReceived.length])),
});
const sentSince = (m: Mark, p: RealPeer) => p.adminDeliveries.slice(m.deliveries.get(p)!);
const gotSince = (m: Mark, p: RealPeer) => p.adminReceived.slice(m.received.get(p)!);

/** What every flow must satisfy: delivered, received, no group send, and the kind-445 delta of the flow. */
async function expectFlow(m: Mark, opts: { sender: RealPeer; type: string; to: RealPeer[]; commits: number }) {
  // The sender's record is written when its send resolves, which can be a tick after the recipient's handler ran.
  await until(() => sentSince(m, opts.sender).filter((d) => d.type === opts.type).length >= opts.to.length, `${opts.type} send outcomes recorded`);
  const sent = sentSince(m, opts.sender).filter((d) => d.type === opts.type);
  await until(() => opts.to.every((p) => gotSince(m, p).some((x) => x.type === opts.type && x.from === opts.sender.pubkey)), `${opts.type} received by every recipient`);
  expect(sent.length).toBeGreaterThanOrEqual(opts.to.length);
  for (const d of sent) expect(d.status).toBe('delivered');
  expect(new Set(sent.map((d) => d.to))).toEqual(new Set(opts.to.map((p) => p.pubkey)));
  expect(kinds(445) - m.k445).toBe(opts.commits);
  expect(kinds(1059)).toBeGreaterThan(m.k1059);
  for (const p of [w.a, w.b, w.r]) expect(p.sendSpy.calls).toEqual([]);
}

describe('AC-CHAN-3: no admin-channel flow sends an MLS application message to the main group', () => {
  it('create: link-created reaches the co-admin; no group send, no kind-445', async () => {
    const m = mark();
    const created = await w.a.session.createLink({ groupId: w.groupId, groupName: 'Club', nonce: NONCE, adminNpub: npubOf(w.a) });
    await created.replication;
    await expectFlow(m, { sender: w.a, type: 'link-created', to: [w.b], commits: 0 });
  }, 90_000);

  it('forward: a legacy (admin=) request reaches the maker and is forwarded as request-forwarded', async () => {
    const m = mark();
    await w.r.session.sendJoinRequest({ adminPubkeyHex: w.a.pubkey, nonce: NONCE, groupName: 'Club', requesterName: 'Rae' });
    await until(async () => (await loadPendingJoinRequests(w.a.pubkey, w.groupId)).some((x) => x.pubkeyHex === w.r.pubkey), 'the maker holds the legacy request');
    await expectFlow(m, { sender: w.a, type: 'request-forwarded', to: [w.b], commits: 0 });
  }, 90_000);

  it('resolve (deny): request-resolved denied reaches the other admin and is applied there as a denial tombstone', async () => {
    const stranger = 'e9'.repeat(32);
    const row: PendingJoinRequest = { pubkeyHex: stranger, nonce: NONCE, groupId: w.groupId, receivedAt: Date.now(), nickname: 'Stranger', eventId: 'req-deny-1' };
    await putPendingJoinRequest(w.a.pubkey, row);
    const m = mark();
    await w.b.session.denyJoinRequest(row);
    await expectFlow(m, { sender: w.b, type: 'request-resolved', to: [w.a], commits: 0 });
    await until(() => w.a.session.tombstoneStore.isDenied(w.groupId, NONCE, stranger), 'the denial tombstone on the receiving admin');
  }, 90_000);

  it('resolve (approve): the Add is the ONE kind-445 commit; the approval announcement is an admin-channel message, not a group send', async () => {
    const row = (await loadPendingJoinRequests(w.a.pubkey, w.groupId)).find((x) => x.pubkeyHex === w.r.pubkey)!;
    const m = mark();
    const outcome = await w.a.session.approveJoinRequest(row);
    expect(outcome).toMatchObject({ ok: true, kind: 'invited' });
    await until(async () => (await w.r.account.handle.client.groups.list()).length === 1, 'R joined', 60_000);
    await expectFlow(m, { sender: w.a, type: 'request-resolved', to: [w.b], commits: 1 });
    await until(() => w.b.session.tombstoneStore.isApproved(w.groupId, NONCE, w.r.pubkey), 'the approval tombstone on the receiving admin');
  }, 120_000);

  it('handover: promoting R makes both observing admins hand R the state by sendTo; the promotion commit is the one kind-445', async () => {
    const m = mark();
    await w.a.session.grantAdmin(w.groupId, w.r.pubkey);
    await until(() => w.r.adminReceived.filter((x) => x.type === 'link-handover').length >= 2, 'R received a handover from each admin', 60_000);
    await expectFlow(m, { sender: w.a, type: 'link-handover', to: [w.r], commits: 1 });
    expect(sentSince(m, w.b).some((d) => d.type === 'link-handover' && d.to === w.r.pubkey && d.status === 'delivered')).toBe(true);
  }, 120_000);

  it('sync: the promoted admin asks its co-admins, and each answers with a link-handover', async () => {
    const m = mark();
    w.r.session.linkAdmission.onRelayReconnect(); // trigger (c): a public relay recovered (the session start already ran for R before it held the group)
    await until(() => sentSince(m, w.r).some((d) => d.type === 'link-sync-request'), `R sent link-sync-request (decisions: ${JSON.stringify(w.r.handoverDecisions)})`, 20_000);
    await expectFlow(m, { sender: w.r, type: 'link-sync-request', to: [w.a, w.b], commits: 0 });
    await until(() => gotSince(m, w.r).filter((x) => x.type === 'link-handover').length >= 2, 'both co-admins answered R with a handover', 60_000);
    for (const p of [w.a, w.b]) expect(sentSince(m, p).some((d) => d.type === 'link-handover' && d.to === w.r.pubkey && d.status === 'delivered')).toBe(true);
  }, 120_000);

  it('delete: link-deleted reaches the other admins and is applied as a deletion tombstone', async () => {
    const m = mark();
    const removed = await w.a.session.deleteLink({ nonce: NONCE });
    await removed.replication;
    await expectFlow(m, { sender: w.a, type: 'link-deleted', to: [w.b, w.r], commits: 0 });
    await until(() => w.b.session.tombstoneStore.isDeleted(w.groupId, NONCE), 'the deletion tombstone on a receiving admin');
  }, 90_000);

  it('over the whole run: every real group handle recorded zero group sends and no session surfaced an error', () => {
    for (const p of [w.a, w.b, w.r]) { p.sendSpy.expectNoSends(); expect(p.errors).toEqual([]); }
  });

  it('fails on a deliberate violation: an admin-channel message sent through group.send is counted by the spy', async () => {
    const group = await w.a.group(w.groupId);
    const unsigned = { pubkey: w.a.pubkey, created_at: Math.floor(Date.now() / 1000), kind: 9, tags: [] as string[][], content: 'not an admin message' };
    const before = w.a.sendSpy.calls.length;
    const k = kinds(445);
    await group.send({ type: 'application', rumor: { ...unsigned, id: 'f'.repeat(64) } } as never).catch(() => undefined);
    expect(w.a.sendSpy.calls.length).toBe(before + 1);
    expect(kinds(445)).toBeGreaterThanOrEqual(k);
  }, 60_000);
});
