// @vitest-environment node
/**
 * link-key-receive wired through the REAL composition root (S3, S12 service hooks): connections follow the link store
 * (local creation, inbound `link-created`, deletion), the session start, the active-admin gate, the account scope and the
 * lease; the receive path hands a request to the REAL acceptance core of the session (pending row, bell, redelivery).
 * Only the per-key relay transport is doubled (`helpers/linkKeyWraps.ts`).
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarmotGroup } from '@941design/marmot';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { clearAllInviteLinks, DAY_MS, saveInviteLink, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, loadAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { clearAllLinkAdmissionState } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { clearAllLinkKeySeen } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { A, B, GROUP, setup } from './helpers/sessionHarness';
import { buildWrap } from './helpers/linkKeyWraps';

const nonce = (n: number) => n.toString(16).padStart(32, '0');
const LINK_ONLY_RELAY = 'wss://link-only.example';

function keyedLink(n: number, over: Partial<InviteLink> = {}): { link: InviteLink; pubkey: string } {
  const secret = generateSecretKey();
  const now = Date.now();
  return {
    pubkey: getPublicKey(secret),
    link: { nonce: nonce(n), groupId: GROUP, ownerPubkey: A, createdAt: now - 1000, expiresAt: now + DAY_MS, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: bytesToHex(secret), relays: [LINK_ONLY_RELAY], makerPubkey: B, ...over },
  };
}

beforeEach(async () => {
  for (const account of [A, B]) await deleteGroup(GROUP, account);
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllLinkAdmissionState();
  await clearAllLinkKeySeen();
});
afterEach(() => vi.restoreAllMocks());

async function ready(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup({ own: A, ...opts });
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  return t;
}
const finish = async (t: Awaited<ReturnType<typeof ready>>) => { await t.session.dispose(); t.jobs.dispose(); };

describe('connections follow the link store (AC-RECV-1)', () => {
  it('creating a link opens ONE connection on the link relay set (the session\'s configured relays) as that link key', async () => {
    const t = await ready();
    const { link, replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(1), adminNpub: 'npub1x' });
    await replication;
    await vi.waitFor(() => expect(t.linkKeyNets.nets).toHaveLength(1));
    const net = t.linkKeyNets.nets[0];
    expect(net.relays).toEqual(t.deps.defaultRelays);
    expect(await net.authSigner.getPublicKey()).toBe(getPublicKey(Uint8Array.from(Buffer.from(link.privateKey as string, 'hex'))));
    expect(net.subscriptions[0].filters[0]).toMatchObject({ kinds: [1059] });
    await finish(t);
  });

  it('a replicated link whose relay set is DISJOINT from the account\'s own relays is read on its own relay set only', async () => {
    const t = await ready();
    const { link } = keyedLink(2, { relays: [LINK_ONLY_RELAY], makerPubkey: B });
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: { nonce: link.nonce, createdAt: link.createdAt, expiresAt: link.expiresAt, makerPubkey: B, privateKey: link.privateKey as string, relays: [LINK_ONLY_RELAY] } }, 'created-2');
    await vi.waitFor(() => expect(t.linkKeyNets.nets).toHaveLength(1));
    expect(t.linkKeyNets.nets[0].relays).toEqual([LINK_ONLY_RELAY]);
    expect(t.linkKeyNets.nets[0].subscriptions[0].relays).toEqual([LINK_ONLY_RELAY]);
    expect(t.deps.defaultRelays).not.toContain(LINK_ONLY_RELAY);
    expect(t.linkKeyNets.nets[0].requests.every((r) => r.every((f) => f['#p']?.length === 1))).toBe(true);
    await finish(t);
  });

  it('deleting the link closes its connection and a removed link\'s seen-set is gone', async () => {
    const t = await ready();
    const { link, replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(3), adminNpub: 'npub1x' });
    await replication;
    await vi.waitFor(() => expect(t.linkKeyNets.nets).toHaveLength(1));
    const removed = await t.session.deleteLink({ nonce: link.nonce });
    await removed.replication;
    await vi.waitFor(() => expect(t.linkKeyNets.nets[0].closed).toBe(true));
    expect(t.session.linkKeyReceive.activeNonces()).toEqual([]);
    await finish(t);
  });

  it('session start opens every live keyed link of THIS account that it is an active admin for, and nothing else', async () => {
    const t = setup({ own: A });
    const live = keyedLink(4);
    await saveInviteLink(live.link);
    await saveInviteLink(keyedLink(5, { ownerPubkey: B }).link);
    await saveInviteLink(keyedLink(6, { expiresAt: Date.now() - 1, createdAt: Date.now() - 2 * DAY_MS }).link);
    await saveInviteLink({ ...keyedLink(7).link, privateKey: undefined, relays: undefined });
    await saveInviteLink(keyedLink(8, { groupId: 'group-not-held' }).link);
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.session.start();
    await vi.waitFor(() => expect(t.session.linkKeyReceive.activeNonces()).toEqual([live.link.nonce]));
    expect(t.linkKeyNets.nets).toHaveLength(1);
    await finish(t);
  });

  it('an account that is not an ACTIVE admin of the group opens nothing, and a promotion starts what it already holds', async () => {
    const t = setup({ own: A, roster: { admins: [B], members: [A, B] } });
    await saveInviteLink(keyedLink(9).link);
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    // (no session start here: a non-admin holding a keyed record is dropped by the AC-HAND-4 start reconciliation, S5)
    expect(t.linkKeyNets.nets).toHaveLength(0);
    t.roster.admins = [A, B];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await vi.waitFor(() => expect(t.session.linkKeyReceive.activeNonces()).toEqual([nonce(9)]));
    // and the demotion closes it again
    t.roster.admins = [B];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await vi.waitFor(() => expect(t.session.linkKeyReceive.activeNonces()).toEqual([]));
    await finish(t);
  });

  it('dispose closes every connection; a session without the lease opens none', async () => {
    const t = await ready();
    for (const n of [10, 11]) await saveInviteLink(keyedLink(n).link);
    await t.session.linkKeyReceive.startAll();
    expect(t.linkKeyNets.nets).toHaveLength(2);
    await t.session.dispose();
    expect(t.linkKeyNets.nets.every((net) => net.closed)).toBe(true);
    expect(t.session.linkKeyReceive.activeNonces()).toEqual([]);
    t.jobs.dispose();

    await clearAllInviteLinks();
    const lost = await ready();
    await saveInviteLink(keyedLink(12).link);
    lost.loseLease();
    expect(await lost.session.linkKeyReceive.start({ nonce: nonce(12) })).toBe('refused');
    expect(lost.linkKeyNets.nets).toHaveLength(0);
    lost.jobs.dispose();
  });
});

describe('a request reaches the session\'s acceptance core (AC-RECV-1, AC-RECV-4, AC-RECV-7)', () => {
  it('one pending row and one change notification; a redelivery adds neither; an unrelated key\'s nonce is rejected', async () => {
    const t = await ready();
    const { link, replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(20), adminNpub: 'npub1x' });
    await replication;
    const other = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(21), adminNpub: 'npub1x' });
    await other.replication;
    await vi.waitFor(() => expect(t.linkKeyNets.nets).toHaveLength(2));
    const [netA, netB] = t.linkKeyNets.nets;
    const keyA = await netA.authSigner.getPublicKey();
    const keyB = await netB.authSigner.getPublicKey();
    const changed = t.deps.onJoinRequestsChanged as unknown as ReturnType<typeof vi.fn>;
    changed.mockClear();

    const request = buildWrap({ linkPubkey: keyA, nonce: link.nonce, requesterName: 'Rae' });
    netA.emit(request.wrap);
    await vi.waitFor(async () => expect((await loadAllPendingJoinRequests(A)).filter((r) => r.groupId === GROUP)).toHaveLength(1));
    const [row] = await loadAllPendingJoinRequests(A);
    expect(row).toMatchObject({ nonce: link.nonce, pubkeyHex: request.requester, nickname: 'Rae', eventId: request.rumorId });
    const notifications = changed.mock.calls.length;
    expect(notifications).toBeGreaterThan(0);

    netA.emit(request.wrap);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
    expect(changed.mock.calls.length).toBe(notifications);

    // a wrap decrypted by B's key that names A's nonce (AC-SEC-7)
    netB.emit(buildWrap({ linkPubkey: keyB, nonce: link.nonce, requesterName: 'Mallory' }).wrap);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
    await finish(t);
  });
});

describe('wiring', () => {
  it('a seen-set document is written for the processed wrap and removed together with the link', async () => {
    const t = await ready();
    const { link, replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(30), adminNpub: 'npub1x' });
    await replication;
    await vi.waitFor(() => expect(t.linkKeyNets.nets).toHaveLength(1));
    const key = await t.linkKeyNets.nets[0].authSigner.getPublicKey();
    const request = buildWrap({ linkPubkey: key, nonce: link.nonce });
    t.linkKeyNets.nets[0].emit(request.wrap);
    const { createLinkKeySeenStore } = await import('@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort');
    await vi.waitFor(async () => expect(await createLinkKeySeenStore(A).load(GROUP, link.nonce)).toEqual([request.wrap.id]));
    const removed = await t.session.deleteLink({ nonce: link.nonce });
    await removed.replication;
    await vi.waitFor(async () => expect(await createLinkKeySeenStore(A).load(GROUP, link.nonce)).toEqual([]));
    await finish(t);
    void saveGroup;
  });
});
