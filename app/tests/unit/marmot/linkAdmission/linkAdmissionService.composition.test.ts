// @vitest-environment node
/**
 * S12 composition (AC-CHAN-4, AC-HAND-3): the link-admission service as `createGroupSessionMembership` assembles it, with
 * only the library client and relay transport doubled. Pins that the production stores carry a session-bound `allowed()`,
 * that a parked admin message is applied once the admin list changes (AC-HAND-3), that a link created in one session
 * reaches another session's link store through the real v1 transport and the real inbound handler (AC-CHAN-4), and that
 * the session-start hooks wait for the held groups to attach.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import type { Rumor } from '@941design/nostr-events/event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, clearAllInviteLinks, getInviteLink, loadInviteLinks, markInviteLinkExpiryAcknowledged } from '@/src/lib/marmot/inviteLinkStorage';
import { runInviteExpirySweep } from '@/src/lib/marmot/inviteExpirySweep';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import type { AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { adminInboundLinkPort } from '@/src/lib/marmot/linkAdmission/adminChannelInbound';
import { A, B, GROUP, setup } from './helpers/sessionHarness';

const nonce = (n: number) => n.toString(16).padStart(32, '0');
const now = Date.now();

const wireLink = (n: number, maker = B) => ({ nonce: nonce(n), createdAt: now - 1000, expiresAt: now - 1000 + DAY_MS, makerPubkey: maker, privateKey: '77'.repeat(32), relays: ['wss://relay.example'] });

beforeEach(async () => {
  for (const account of [A, B]) for (const id of [GROUP, 'group-2']) { await deleteGroup(id, account); await clearLinkAdmissionStateForGroup(account, id); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

describe('the production stores are built with a session-bound allowed() (TombstoneStore seam obligation)', () => {
  it('the tombstone store stores while the session is writable and refuses once the lease is lost', async () => {
    const t = setup();
    const tombstone = { kind: 'deleted' as const, groupId: GROUP, nonce: nonce(1), expiresAt: now + DAY_MS };
    expect(await t.session.tombstoneStore.add(tombstone)).toMatchObject({ outcome: 'added' });
    t.loseLease();
    expect(await t.session.tombstoneStore.add({ ...tombstone, nonce: nonce(2) })).toEqual({ outcome: 'rejected', reason: 'not-allowed' });
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(2))).toBe(false);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('the parking store parks while writable and refuses once the lease is lost', async () => {
    const t = setup();
    const input = { author: B, groupId: GROUP, message: { type: 'link-sync-request', groupId: GROUP } as AdminMessage, sourceId: 'p1' };
    expect(await t.session.parkingStore.park(input)).toMatchObject({ outcome: 'parked' });
    t.loseLease();
    expect(await t.session.parkingStore.park({ ...input, sourceId: 'p2' })).toMatchObject({ outcome: 'rejected', reason: 'not-allowed' });
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a disposed session refuses both stores as well (not only a lost lease)', async () => {
    const t = setup();
    await t.session.dispose();
    expect(await t.session.tombstoneStore.add({ kind: 'deleted', groupId: GROUP, nonce: nonce(1), expiresAt: now + DAY_MS })).toEqual({ outcome: 'rejected', reason: 'not-allowed' });
    t.jobs.dispose();
  });

  it('the service and the inbound handler share those very instances (one session, one store view)', async () => {
    const t = setup();
    expect(t.session.adminInbound.handler).toBe(t.session.inboxHandlers.adminChannel);
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('AC-HAND-3: parked messages are re-evaluated on every admin-list change', () => {
  it('a handover that arrives before the receiver ingested its own promotion is parked, then applied once, when the admin list changes', async () => {
    const t = setup({ roster: { admins: [B], members: [A, B] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle(); // drain the first sync's roster jobs BEFORE the promotion, or they would re-evaluate against the promoted roster
    const handover = { type: 'link-handover', groupId: GROUP, links: [wireLink(1)], stubs: [], tombstones: [] };

    await t.deliver(B, handover, 'h1');
    expect(await getInviteLink(nonce(1))).toBeUndefined();
    expect(await t.session.parkingStore.listForGroup(GROUP)).toHaveLength(1);
    await t.jobs.idle();
    expect(await getInviteLink(nonce(1))).toBeUndefined(); // still parked: nothing but an admin-list change releases it

    t.roster.admins = [A, B]; // the promotion is ingested
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await vi.waitFor(async () => expect(await getInviteLink(nonce(1))).toMatchObject({ groupId: GROUP, ownerPubkey: A, makerPubkey: B }));
    await vi.waitFor(async () => expect(await t.session.parkingStore.listForGroup(GROUP)).toHaveLength(0));

    // Exactly once: later syncs (admin change again, roster change) apply nothing a second time.
    const stored = await getInviteLink(nonce(1));
    t.roster.members = [A, B, 'c3'.repeat(32)];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    t.roster.admins = [B];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    expect(await loadInviteLinks(GROUP)).toEqual([stored]);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a message from an author who becomes an admin later is applied after the change', async () => {
    const t = setup({ roster: { admins: [A], members: [A, B] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(2) }, 'c1');
    await t.jobs.idle();
    expect(await getInviteLink(nonce(2))).toBeUndefined();
    expect(await t.session.parkingStore.listForGroup(GROUP)).toHaveLength(1);

    t.roster.admins = [A, B];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await vi.waitFor(async () => expect(await getInviteLink(nonce(2))).toBeDefined());
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('without an admin-list change nothing is applied: a still-unauthorized author stays parked', async () => {
    const t = setup({ roster: { admins: [A], members: [A, B] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(3) }, 'c3');
    t.roster.members = [A, B, 'c3'.repeat(32)];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await getInviteLink(nonce(3))).toBeUndefined();
    expect(await t.session.parkingStore.listForGroup(GROUP)).toHaveLength(1);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('the admin and roster changes reach the registered hooks with previous and current lists', async () => {
    const t = setup({ roster: { admins: [A, B], members: [A, B] } });
    const onAdminsChanged = vi.fn();
    const onMembersChanged = vi.fn();
    const onOwnDemotion = vi.fn();
    t.session.linkAdmission.registerHooks({ onAdminsChanged, onMembersChanged, onOwnDemotion });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await vi.waitFor(() => expect(onAdminsChanged).toHaveBeenCalledWith({ groupId: GROUP, previous: undefined, current: [A, B].sort() }));
    t.roster.admins = [B];
    t.roster.members = [A, B, 'c3'.repeat(32)];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await vi.waitFor(() => expect(onOwnDemotion).toHaveBeenCalledWith(GROUP));
    await vi.waitFor(() => expect(onAdminsChanged).toHaveBeenLastCalledWith({ groupId: GROUP, previous: [A, B].sort(), current: [B] }));
    await vi.waitFor(() => expect(onMembersChanged).toHaveBeenLastCalledWith({ groupId: GROUP, previous: [A, B].sort(), current: [A, B, 'c3'.repeat(32)].sort() }));
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('AC-CHAN-4: createLink in one session reaches another session through the real transport and inbound handler', () => {
  it('sends link-created (full record incl. the private key) to the other admin; the receiver stores it, local fields are not replicated, and expiry notifications stay with the maker', async () => {
    const maker = setup({ own: A });
    await maker.session.syncOverlay(maker.group as unknown as MarmotGroup);
    const { link, url, replication } = await maker.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(9), adminNpub: 'npub1maker', isStillWanted: () => true });
    await replication;

    // Wire: exactly one wrap, addressed to the other admin only, carrying the whole record.
    expect(maker.wraps.map((w) => w.to)).toEqual([B]);
    const sent = JSON.parse(maker.wraps[0].rumor.content) as { type: string; groupId: string; link: Record<string, unknown> };
    expect(sent).toMatchObject({ type: 'link-created', groupId: GROUP, link: { nonce: nonce(9), makerPubkey: A, privateKey: link.privateKey, relays: ['wss://relay.example'] } });
    for (const local of ['usageCount', 'label', 'muted', 'expiryNotified', 'expiryAcknowledged', 'ownerPubkey']) expect(sent.link).not.toHaveProperty(local);
    expect(url).not.toContain(link.privateKey as string);
    expect(maker.published.map((p) => p.kind)).toEqual([10050]);

    // The maker keeps its own notification state.
    const makerRecord = await getInviteLink(nonce(9));
    expect(makerRecord).toMatchObject({ expiryNotified: false, expiryAcknowledged: false, usageCount: 0 });
    await maker.session.dispose();
    maker.jobs.dispose();

    // Receiver B (same IndexedDB: the maker's copy is cleared first, as it lives on another device).
    await clearAllInviteLinks();
    const receiver = setup({ own: B, roster: { admins: [A, B], members: [A, B] } });
    await receiver.session.syncOverlay(receiver.group as unknown as MarmotGroup);
    await receiver.deliver(A, JSON.parse(maker.wraps[0].rumor.content) as AdminMessage, maker.wraps[0].rumor.id);

    // It appears in the co-admin's link management view (loadInviteLinks is what the manage dialog lists)...
    const shown = (await loadInviteLinks(GROUP)).map((l) => l.nonce);
    expect(shown).toEqual([nonce(9)]);
    const stored = (await getInviteLink(nonce(9)))!;
    expect(stored).toMatchObject({ ownerPubkey: B, makerPubkey: A, privateKey: link.privateKey, usageCount: 0, muted: false });
    expect(stored.label).toBeUndefined();
    // ...but expiry notifications fire only on the maker: the replicated record is pre-stamped notified AND acknowledged,
    // so a sweep past its expiry neither stamps nor badges it.
    expect(stored).toMatchObject({ expiryNotified: true, expiryAcknowledged: true });
    await runInviteExpirySweep(stored.expiresAt + 1000);
    expect(await getInviteLink(nonce(9))).toEqual(stored);
    await markInviteLinkExpiryAcknowledged(nonce(9));
    await receiver.session.dispose();
    receiver.jobs.dispose();
  });
});

describe('the v1 channel is built with an adminsOf that rejects for a group that is not held', () => {
  it('sending for an unknown group is REFUSED with admin-list-unavailable, never a silent send to nobody', async () => {
    const t = setup();
    const result = await t.session.linkAdmission.channel.send('unknown-group', { type: 'link-deleted', groupId: 'unknown-group', nonce: nonce(1) });
    expect(result).toEqual({ outcomes: [], refused: 'admin-list-unavailable' });
    expect(t.wraps).toEqual([]);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a held group sends to its other admins only', async () => {
    const t = setup();
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    const result = await t.session.linkAdmission.channel.send(GROUP, { type: 'link-deleted', groupId: GROUP, nonce: nonce(1) });
    expect(result.outcomes).toEqual([{ recipient: B, status: 'delivered' }]);
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('deleteLink through the session', () => {
  it('removes the record behind a deletion tombstone, tells the other admins, and a later link-created cannot revive it', async () => {
    const t = setup();
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    const { replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(7), adminNpub: 'npub1x' });
    await replication;
    t.wraps.length = 0;
    const onRemoved = vi.fn();

    const removed = await t.session.deleteLink({ nonce: nonce(7), onRemoved });
    await removed.replication;

    expect(onRemoved).toHaveBeenCalledTimes(1);
    expect(await getInviteLink(nonce(7))).toBeUndefined();
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(7))).toBe(true);
    expect(t.wraps.map((w) => JSON.parse(w.rumor.content))).toEqual([{ type: 'link-deleted', groupId: GROUP, nonce: nonce(7) }]);

    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(7) }, 'late');
    expect(await getInviteLink(nonce(7))).toBeUndefined();
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('runs on the inbound serial chain: a delete issued while a real link-created delivery is in flight waits for it, then tombstones and removes the record', async () => {
    // Hold the REAL inbound delivery of nonce N inside the link store write (the production port `insertLive`). The session
    // copies the port object at construction, so the patch is in place before `setup()` and undone right after it.
    const realInsert = adminInboundLinkPort.insertLive;
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    adminInboundLinkPort.insertLive = async (link, allowed) => {
      reached.resolve();
      await release.promise;
      return realInsert(link, allowed);
    };
    let t: ReturnType<typeof setup>;
    try {
      t = setup({ own: A, roster: { admins: [A, B], members: [A, B] } });
    } finally {
      adminInboundLinkPort.insertLive = realInsert;
    }
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);

    const delivery = t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(21) }, 'inflight');
    await reached.promise; // the delivery holds the serial chain, mid-write
    expect(await getInviteLink(nonce(21))).toBeUndefined();

    let settled = false;
    const deleting = t.session.deleteLink({ nonce: nonce(21) }).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    // Without the chain the removal would already have run against the not-yet-written record: it is queued instead.
    expect(settled).toBe(false);
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(21))).toBe(false);

    release.resolve();
    await delivery;
    await deleting;
    // The delivery's insert landed first; the deletion then saw the record, tombstoned it and removed it.
    expect(await getInviteLink(nonce(21))).toBeUndefined();
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(21))).toBe(true);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('createLink and deleteLink refuse once the lease is lost', async () => {
    const t = setup();
    t.loseLease();
    await expect(t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(8), adminNpub: 'npub1x' })).rejects.toMatchObject({ code: 'disposed' });
    await expect(t.session.deleteLink({ nonce: nonce(8) })).rejects.toMatchObject({ code: 'disposed' });
    expect(t.published).toEqual([]);
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('onLinksChanged reaches registered hooks from every origin (S3 dependency)', () => {
  it('createLink reports added, an inbound link-created / handover reports added, an inbound link-deleted and deleteLink report removed', async () => {
    const t = setup({ own: A });
    const onLinksChanged = vi.fn();
    t.session.linkAdmission.registerHooks({ onLinksChanged });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();

    // (a) local creation
    const { replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(31), adminNpub: 'npub1x' });
    await replication;
    await t.jobs.idle();
    expect(onLinksChanged).toHaveBeenCalledWith({ groupId: GROUP, nonce: nonce(31), change: 'added' });

    // (b) inbound link-created, inbound handover, inbound link-deleted (through the membership forwarding)
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(32) }, 'in-created');
    await t.jobs.idle();
    expect(onLinksChanged).toHaveBeenCalledWith({ groupId: GROUP, nonce: nonce(32), change: 'added' });
    await t.deliver(B, { type: 'link-handover', groupId: GROUP, links: [wireLink(33)], stubs: [], tombstones: [] }, 'in-handover');
    await t.jobs.idle();
    expect(onLinksChanged).toHaveBeenCalledWith({ groupId: GROUP, nonce: nonce(33), change: 'added' });
    await t.deliver(B, { type: 'link-deleted', groupId: GROUP, nonce: nonce(32) }, 'in-deleted');
    await t.jobs.idle();
    expect(onLinksChanged).toHaveBeenCalledWith({ groupId: GROUP, nonce: nonce(32), change: 'removed' });

    // (c) local deletion
    onLinksChanged.mockClear();
    const removed = await t.session.deleteLink({ nonce: nonce(31) });
    await removed.replication;
    await t.jobs.idle();
    expect(onLinksChanged).toHaveBeenCalledWith({ groupId: GROUP, nonce: nonce(31), change: 'removed' });
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('session start (hook for S5): fires only after the held groups attached', () => {
  it('start() queues onSessionStart; it waits for a held-but-unattached group and fires when that group attaches', async () => {
    const t = setup();
    await saveGroup({ id: 'group-2', accountPubkey: A, name: 'Held', memberPubkeys: [A, B], relays: [], createdAt: 1 });
    const onSessionStart = vi.fn();
    t.session.linkAdmission.registerHooks({ onSessionStart });

    await t.session.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onSessionStart).not.toHaveBeenCalled();

    const second = { ...t.group, id: 'group-2' };
    await t.session.syncOverlay(second as unknown as MarmotGroup);
    await vi.waitFor(() => expect(onSessionStart).toHaveBeenCalledTimes(1));
    expect(onSessionStart.mock.calls[0][0].groupIds).toContain('group-2');
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('with no held-but-unattached group the hook fires right after start()', async () => {
    const t = setup();
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    const onSessionStart = vi.fn();
    t.session.linkAdmission.registerHooks({ onSessionStart });
    await t.session.start();
    await vi.waitFor(() => expect(onSessionStart).toHaveBeenCalledTimes(1));
    expect(onSessionStart).toHaveBeenCalledWith({ groupIds: [GROUP] });
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('a listed admin who holds no leaf is no admin (privacy: link private keys; AC-SEC-1)', () => {
  // `listed` is the raw group.admins; `admins` the active ones. B is listed but holds no leaf (removed without demotion).
  const leafless = (over: { admins?: string[]; members?: string[] } = {}) => setup({ roster: { admins: [A], members: [A], listed: [A, B], ...over } });

  it('a link-created from the listed-but-leafless author is dropped: never applied, never parked', async () => {
    const t = leafless();
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(11) }, 'leafless-1');
    expect(await getInviteLink(nonce(11))).toBeUndefined();
    expect(await t.session.parkingStore.listForGroup(GROUP)).toHaveLength(0);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('the same message from an ACTIVE admin is applied (the gate is not simply closed)', async () => {
    const t = leafless({ admins: [A, B], members: [A, B] });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(12) }, 'active-1');
    expect(await getInviteLink(nonce(12))).toMatchObject({ groupId: GROUP, makerPubkey: B });
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a link-handover from the leafless author is dropped and nothing of it is applied', async () => {
    const t = leafless();
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.deliver(B, { type: 'link-handover', groupId: GROUP, links: [wireLink(13)], stubs: [], tombstones: [] }, 'leafless-2');
    expect(await getInviteLink(nonce(13))).toBeUndefined();
    expect(await t.session.parkingStore.listForGroup(GROUP)).toHaveLength(0);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a leaf-holding member who is not an admin is still PARKED, never applied (parking uses leaf holders)', async () => {
    const t = leafless({ members: [A, B] }); // B holds a leaf (member) but is not an active admin
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(14) }, 'member-1');
    expect(await getInviteLink(nonce(14))).toBeUndefined();
    expect(await t.session.parkingStore.listForGroup(GROUP)).toHaveLength(1);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a listed-but-leafless RECEIVER applies nothing: the receiver gate is the active list too', async () => {
    const t = setup({ roster: { admins: [B], members: [B], listed: [A, B] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wireLink(15) }, 'receiver-1');
    expect(await getInviteLink(nonce(15))).toBeUndefined();
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('createLink replicates to the active admins only: the listed-but-leafless admin gets no wrap', async () => {
    const t = setup({ own: A, roster: { admins: [A, 'c3'.repeat(32)], members: [A, 'c3'.repeat(32)], listed: [A, B, 'c3'.repeat(32)] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    const { replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(16), adminNpub: 'npub1maker', isStillWanted: () => true });
    await replication;
    expect(t.wraps.map((w) => w.to)).toEqual(['c3'.repeat(32)]);
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('roster-change work runs outside the library frame', () => {
  it('a send made from onAdminsChanged / onMembersChanged after a sync inside a library frame is delivered, not reentrant', async () => {
    const frame = { live: false };
    const t = setup({ roster: { admins: [A, B], members: [A, B] }, frame });
    const message = { type: 'link-sync-request', groupId: GROUP } as AdminMessage;
    const outcomes: unknown[] = [];
    t.session.linkAdmission.registerHooks({
      onAdminsChanged: async () => { outcomes.push(await t.session.linkAdmission.channel.send(GROUP, message)); },
      onMembersChanged: async () => { outcomes.push(await t.session.linkAdmission.channel.send(GROUP, message)); },
    });
    frame.live = true; // a group listener: the overlay sync runs inside the library frame
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the frame stays open well past the sync
    expect(outcomes).toEqual([]); // nothing ran inside the frame
    frame.live = false;
    await vi.waitFor(() => expect(outcomes).toHaveLength(2));
    for (const outcome of outcomes as Array<{ outcomes: Array<{ status: string; reason?: string }> }>) {
      expect(outcome.outcomes).toEqual([expect.objectContaining({ recipient: B, status: 'delivered' })]);
    }
    expect(t.wraps.map((w) => w.to)).toEqual([B, B]);
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('session-start hooks run outside the library frame, also after a late attach', () => {
  it('a group that attaches inside a library frame releases onSessionStart only once the frame closed, and its send is delivered (not reentrant)', async () => {
    const frame = { live: false };
    const t = setup({ roster: { admins: [A, B], members: [A, B] }, frame });
    await saveGroup({ id: 'group-2', accountPubkey: A, name: 'Held', memberPubkeys: [A, B], relays: [], createdAt: 1 });
    const outcomes: Array<{ outcomes: Array<{ recipient: string; status: string }> }> = [];
    let started = 0;
    t.session.linkAdmission.registerHooks({
      onSessionStart: async () => {
        started++;
        outcomes.push(await t.session.linkAdmission.channel.send('group-2', { type: 'link-sync-request', groupId: 'group-2' } as AdminMessage) as never);
      },
    });
    await t.session.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(started).toBe(0); // group-2 is held but not attached: the gate waits

    frame.live = true; // the late attach is reported from a group listener, inside the library frame
    await t.session.syncOverlay({ ...t.group, id: 'group-2' } as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the frame stays open well past the attach
    expect(started).toBe(0); // nothing ran inside the frame
    expect(t.wraps).toEqual([]);

    frame.live = false;
    await vi.waitFor(() => expect(started).toBe(1));
    await vi.waitFor(() => expect(outcomes).toHaveLength(1));
    expect(outcomes[0].outcomes).toEqual([expect.objectContaining({ recipient: B, status: 'delivered' })]);
    // this hook's send plus S5's own session-start sync request for group-2, both to B and both delivered (not reentrant)
    expect(t.wraps.filter((w) => (JSON.parse(w.rumor.content) as { groupId: string }).groupId === 'group-2').map((w) => w.to)).toEqual([B, B]);
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('own demotion survives a session boundary (AC-HAND-4)', () => {
  it('a demotion ingested while no session ran fires onOwnDemotion exactly once on the next session\'s first sync', async () => {
    const first = setup({ roster: { admins: [A, B], members: [A, B] } });
    await first.session.syncOverlay(first.group as unknown as MarmotGroup); // the overlay row stores [A, B]
    await first.session.dispose();
    first.jobs.dispose();

    // The library state now has A demoted (ingested before / between sessions); the old row still names A.
    const second = setup({ roster: { admins: [B], members: [A, B] } });
    const onOwnDemotion = vi.fn();
    const onAdminsChanged = vi.fn();
    second.session.linkAdmission.registerHooks({ onOwnDemotion, onAdminsChanged });
    await second.session.syncOverlay(second.group as unknown as MarmotGroup);
    await vi.waitFor(() => expect(onOwnDemotion).toHaveBeenCalledWith(GROUP));
    expect(onAdminsChanged).toHaveBeenCalledWith({ groupId: GROUP, previous: [A, B].sort(), current: [B] });

    // Later syncs of the same session never repeat it.
    await second.session.syncOverlay(second.group as unknown as MarmotGroup);
    second.roster.members = [A, B, 'c3'.repeat(32)];
    await second.session.syncOverlay(second.group as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onOwnDemotion).toHaveBeenCalledTimes(1);
    await second.session.dispose();
    second.jobs.dispose();

    // And a third session, now that the row names [B] only, has nothing to report.
    const third = setup({ roster: { admins: [B], members: [A, B] } });
    const again = vi.fn();
    third.session.linkAdmission.registerHooks({ onOwnDemotion: again });
    await third.session.syncOverlay(third.group as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(again).not.toHaveBeenCalled();
    await third.session.dispose();
    third.jobs.dispose();
  });

  it('a fresh install (no overlay row) does not misfire, whether or not the account is an admin, and reports previous as undefined', async () => {
    for (const admins of [[B], [A, B]]) {
      const t = setup({ roster: { admins, members: [A, B] } });
      const onOwnDemotion = vi.fn();
      const onAdminsChanged = vi.fn();
      t.session.linkAdmission.registerHooks({ onOwnDemotion, onAdminsChanged });
      await t.session.syncOverlay(t.group as unknown as MarmotGroup);
      await vi.waitFor(() => expect(onAdminsChanged).toHaveBeenCalledWith({ groupId: GROUP, previous: undefined, current: [...admins].sort() }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onOwnDemotion).not.toHaveBeenCalled();
      await t.session.dispose();
      t.jobs.dispose();
      await deleteGroup(GROUP, A);
    }
  });

  it('a stale snapshot of a DEPRECATED row is not a baseline (the group was not held by the library then)', async () => {
    await saveGroup({ id: GROUP, accountPubkey: A, name: 'Old', memberPubkeys: [A, B], relays: [], createdAt: 1, adminPubkeys: [A, B], deprecated: { at: 1, reason: 'unloadable' } } as never);
    const t = setup({ roster: { admins: [B], members: [A, B] } });
    const onOwnDemotion = vi.fn();
    t.session.linkAdmission.registerHooks({ onOwnDemotion });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onOwnDemotion).not.toHaveBeenCalled();
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('own demotion is detected on the ACTIVE list (AC-HAND-4)', () => {
  it('fires onOwnDemotion when this account loses its leaf while its listing remains, and not before', async () => {
    const t = setup({ roster: { admins: [A, B], members: [A, B], listed: [A, B] } });
    const onOwnDemotion = vi.fn();
    t.session.linkAdmission.registerHooks({ onOwnDemotion });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onOwnDemotion).not.toHaveBeenCalled();

    // The own leaf is removed: A drops out of activeAdmins() and members(), yet group.admins still lists A.
    t.roster.admins = [B];
    t.roster.members = [B];
    expect(t.group.admins).toContain(A);
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await vi.waitFor(() => expect(onOwnDemotion).toHaveBeenCalledWith(GROUP));
    expect(onOwnDemotion).toHaveBeenCalledTimes(1);
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('own demotion reconciliation at session start (AC-HAND-4, stateless backstop)', () => {
  const keyedLink = { nonce: nonce(9), createdAt: now - 1000, expiresAt: now - 1000 + DAY_MS, makerPubkey: A, privateKey: '77'.repeat(32), relays: ['wss://relay.example'] };
  const seedKeyedLink = async (privateKey: string | null = keyedLink.privateKey) => {
    const { saveInviteLink } = await import('@/src/lib/marmot/inviteLinkStorage');
    await saveInviteLink({ ...keyedLink, groupId: GROUP, ownerPubkey: A, ...(privateKey === null ? { privateKey: undefined } : { privateKey }) } as never);
  };

  it('(a) demotion synced, session disposed before the queued onAdminsChanged job ran: the next session fires once', async () => {
    const first = setup({ roster: { admins: [A, B], members: [A, B] } });
    await first.session.syncOverlay(first.group as unknown as MarmotGroup);
    await seedKeyedLink();
    await first.session.dispose(); // the baseline is overwritten below, by a session that never drains its queue
    first.jobs.dispose();

    const lost = setup({ roster: { admins: [B], members: [A, B] } });
    lost.jobs.enqueue(() => new Promise<void>(() => undefined)); // wedge the queue: onAdminsChanged never runs
    await lost.session.syncOverlay(lost.group as unknown as MarmotGroup); // overwrites adminPubkeys with [B]
    await lost.session.dispose();
    lost.jobs.dispose();

    const next = setup({ roster: { admins: [B], members: [A, B] } });
    const onOwnDemotion = vi.fn();
    next.session.linkAdmission.registerHooks({ onOwnDemotion });
    await next.session.syncOverlay(next.group as unknown as MarmotGroup); // no baseline difference: no transition
    await next.session.start();
    await vi.waitFor(() => expect(onOwnDemotion).toHaveBeenCalledWith(GROUP));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onOwnDemotion).toHaveBeenCalledTimes(1);
    await next.session.dispose();
    next.jobs.dispose();
  });

  it('(b) still an active admin with keyed records: never fires', async () => {
    await seedKeyedLink();
    const t = setup({ roster: { admins: [A, B], members: [A, B] } });
    const onOwnDemotion = vi.fn();
    t.session.linkAdmission.registerHooks({ onOwnDemotion });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.session.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onOwnDemotion).not.toHaveBeenCalled();
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('(c) not an admin and no keyed record (none, or only a keyless stub): never fires', async () => {
    for (const seed of [false, true]) {
      await clearAllInviteLinks();
      if (seed) await seedKeyedLink(null);
      const t = setup({ roster: { admins: [B], members: [A, B] } });
      const onOwnDemotion = vi.fn();
      t.session.linkAdmission.registerHooks({ onOwnDemotion });
      await t.session.syncOverlay(t.group as unknown as MarmotGroup);
      await t.session.start();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(onOwnDemotion).not.toHaveBeenCalled();
      await t.session.dispose();
      t.jobs.dispose();
      await deleteGroup(GROUP, A);
    }
  });

  it('(c2) keyed records owned by ANOTHER local account never demote this non-admin account (the link store is shared)', async () => {
    const { saveInviteLink } = await import('@/src/lib/marmot/inviteLinkStorage');
    await saveInviteLink({ ...keyedLink, groupId: GROUP, ownerPubkey: B } as never); // keyed records of account B, in the shared store
    const t = setup({ roster: { admins: [B], members: [A, B] } }); // session account A is a plain member
    const onOwnDemotion = vi.fn();
    t.session.linkAdmission.registerHooks({ onOwnDemotion });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.session.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onOwnDemotion).not.toHaveBeenCalled();
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('(c3) an empty active-admin list is unknown, not a demotion: the reconciliation skips the group', async () => {
    await seedKeyedLink();
    const t = setup({ roster: { admins: [], members: [A, B] } });
    const onOwnDemotion = vi.fn();
    t.session.linkAdmission.registerHooks({ onOwnDemotion });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.session.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onOwnDemotion).not.toHaveBeenCalled();
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('(d) no double fire when the first-sync seed already fired the demotion', async () => {
    const first = setup({ roster: { admins: [A, B], members: [A, B] } });
    await first.session.syncOverlay(first.group as unknown as MarmotGroup);
    await seedKeyedLink();
    await first.session.dispose();
    first.jobs.dispose();

    const second = setup({ roster: { admins: [B], members: [A, B] } });
    const onOwnDemotion = vi.fn();
    second.session.linkAdmission.registerHooks({ onOwnDemotion });
    await second.session.syncOverlay(second.group as unknown as MarmotGroup); // seed transition [A,B] -> [B]
    await vi.waitFor(() => expect(onOwnDemotion).toHaveBeenCalledTimes(1));
    await second.session.start(); // the gate fires; the keyed record is still there (the test hook drops nothing)
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onOwnDemotion).toHaveBeenCalledTimes(1);
    await second.session.dispose();
    second.jobs.dispose();
  });
});
