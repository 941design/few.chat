// @vitest-environment node
/**
 * S5 own-demotion drop through the REAL composition root (AC-HAND-4): on ingesting its own demotion an account drops the group's
 * link keys and records, closes the link-key subscriptions, removes its pending rows and their badge, and keeps tombstones
 * and stubs; another local account's records and rows are untouched; a re-promotion re-obtains everything through a handover
 * (a request published meanwhile shows again); authority is the ACTIVE admin list; subsequent sends exclude the demoted admin.
 * Only the library client and the relay transport are doubled.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, buildExpiredStub, clearAllInviteLinks, getInviteLink, loadInviteLinks, saveInviteLink, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, hasSeenJoinRequestRumor, loadAllPendingJoinRequests, putPendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import type { AdminMessage, LinkHandoverMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { clearAllLinkKeySeen, createLinkKeySeenStore } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { incrementJoinRequest, useUnreadCounts } from '@/src/lib/unreadStore';
import { A, B, GROUP, setup } from './helpers/sessionHarness';
import { buildWrap } from './helpers/linkKeyWraps';

// `useUnreadCounts` reads the unread store through React's external-store hook; outside a component the snapshot is read directly.
vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }));

const C = 'c3'.repeat(32);
const OTHER_ACCOUNT = '99'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const startedAt = Date.now();

function keyedLink(n: number, over: Partial<InviteLink> = {}): { link: InviteLink; pubkey: string } {
  const secret = generateSecretKey();
  return {
    pubkey: getPublicKey(secret),
    link: { nonce: nonce(n), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 1000, expiresAt: startedAt - 1000 + DAY_MS, usageCount: 2, expiryNotified: false, expiryAcknowledged: false, muted: false, label: 'mine', privateKey: bytesToHex(secret), relays: ['wss://link-only.example'], makerPubkey: A, ...over },
  };
}
const wireOf = (link: InviteLink) => ({ nonce: link.nonce, createdAt: link.createdAt, expiresAt: link.expiresAt, makerPubkey: link.makerPubkey as string, privateKey: link.privateKey as string, relays: link.relays as string[] });
const handoverOf = (links: InviteLink[]): LinkHandoverMessage => ({ type: 'link-handover', groupId: GROUP, links: links.map(wireOf), stubs: [], tombstones: [] });

beforeEach(async () => {
  for (const account of [A, B, C, OTHER_ACCOUNT]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllLinkKeySeen();
});

type Harness = ReturnType<typeof setup>;
async function ready(opts: Parameters<typeof setup>[0]) {
  const t = setup(opts);
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  return t;
}
const finish = async (t: Harness) => { await t.session.dispose(); t.jobs.dispose(); };
const settle = async (t: Harness) => { await t.jobs.idle(); await t.session.handoverSync.idle(); await t.jobs.idle(); };
const sync = async (t: Harness) => { await t.session.syncOverlay(t.group as unknown as MarmotGroup); await settle(t); };
const badge = () => useUnreadCounts().joinRequests[GROUP] ?? 0;

/** An admin holding two own links (one made here, one replicated), a stub, a tombstone, a request on the first link, and a foreign account's link and row. */
async function adminWithState() {
  const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
  const one = keyedLink(1);
  const two = keyedLink(2, { makerPubkey: B });
  await saveInviteLink(one.link);
  await saveInviteLink(two.link);
  await saveInviteLink(buildExpiredStub({ nonce: nonce(3), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 3 * DAY_MS, expiresAt: startedAt - 2 * DAY_MS + 3_600_000, makerPubkey: B }));
  const foreign = keyedLink(4, { ownerPubkey: OTHER_ACCOUNT });
  await saveInviteLink(foreign.link);
  await putPendingJoinRequest(OTHER_ACCOUNT, { pubkeyHex: 'f1'.repeat(32), nonce: nonce(4), groupId: GROUP, receivedAt: Date.now(), eventId: 'foreign-row' });
  await t.session.tombstoneStore.add({ kind: 'denied', groupId: GROUP, nonce: nonce(1), requester: 'd4'.repeat(32), expiresAt: startedAt + DAY_MS - 5000 });
  await t.session.linkKeyReceive.startAll();
  await vi.waitFor(() => expect(t.session.linkKeyReceive.activeNonces().sort()).toEqual([nonce(1), nonce(2)]));
  const request = buildWrap({ linkPubkey: one.pubkey, nonce: nonce(1), requesterName: 'Rae' });
  const net = t.linkKeyNets.nets.find((n) => n.relays.includes('wss://link-only.example'))!;
  void net;
  t.linkKeyNets.nets[0].emit(request.wrap);
  t.linkKeyNets.nets[1].emit(request.wrap);
  await vi.waitFor(async () => expect((await loadAllPendingJoinRequests(A)).filter((r) => r.eventId === request.rumorId)).toHaveLength(1));
  return { t, one, two, foreign, request };
}

describe('on its own demotion the account drops what lets it read requests (AC-HAND-4)', () => {
  it('drops the keys and records, closes the subscriptions, removes the own rows and their badge, and keeps stubs, tombstones and every other account\'s state', async () => {
    const { t, one, two, request } = await adminWithState();
    const badgeBefore = badge();
    expect(badgeBefore).toBeGreaterThan(0);
    const changed = t.deps.onJoinRequestsChanged as unknown as ReturnType<typeof vi.fn>;
    changed.mockClear();

    t.roster.admins = [B];
    await sync(t);

    // keys, records, subscriptions
    const stored = await loadInviteLinks(GROUP, A);
    expect(stored.filter((r) => r.ownerPubkey === A && !r.expiredStub)).toEqual([]);
    // no record of A keeps a key (the stub that remains never had one), and neither key is anywhere in the store
    expect(stored.filter((r) => r.ownerPubkey === A).every((r) => r.privateKey === undefined && r.relays === undefined)).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(one.link.privateKey as string);
    expect(JSON.stringify(stored)).not.toContain(two.link.privateKey as string);
    expect(t.session.linkKeyReceive.activeNonces()).toEqual([]);
    expect(t.linkKeyNets.nets.every((n) => n.closed)).toBe(true);
    // rows and badge
    const rows = await loadAllPendingJoinRequests(A);
    expect(rows).toEqual([]);
    expect((await loadAllPendingJoinRequests(OTHER_ACCOUNT)).map(r => r.eventId)).toEqual(['foreign-row']);
    expect(badge()).toBe(badgeBefore - 1);
    expect(changed).toHaveBeenCalledWith(GROUP);
    // the receive path forgot the wrap and the core forgot the rumor: a re-promotion shows the request again
    expect(await createLinkKeySeenStore(A).load(GROUP, nonce(1))).toEqual([]);
    expect(await hasSeenJoinRequestRumor(A, request.rumorId)).toBe(false);
    // kept: the stub, the tombstone, and the other local account's record and row
    expect(stored.filter((r) => r.expiredStub).map((r) => r.nonce)).toEqual([nonce(3)]);
    expect(await t.session.tombstoneStore.isDenied(GROUP, nonce(1), 'd4'.repeat(32))).toBe(true);
    expect(await getInviteLink(nonce(4), OTHER_ACCOUNT)).toMatchObject({ ownerPubkey: OTHER_ACCOUNT });
    expect((await getInviteLink(nonce(4), OTHER_ACCOUNT))?.privateKey).toBeDefined();
    // a demotion sends nothing
    expect(t.wraps).toEqual([]);
    await finish(t);
  });

  it('TWO ACCOUNTS: A is demoted while B (another local account) still administers the group: B\'s orphan row (its link record is gone) survives and B\'s badge is intact', async () => {
    const { t } = await adminWithState();
    // B's pending row on a link whose record was pruned: unattributable, kept up to the pending-request TTL; B's bell rang for it
    await putPendingJoinRequest(B, { pubkeyHex: 'f2'.repeat(32), nonce: nonce(77), groupId: GROUP, receivedAt: Date.now(), eventId: 'b-orphan-row' });
    incrementJoinRequest(GROUP);
    const badgeBefore = badge();
    t.roster.admins = [B];
    await sync(t);
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect((await loadAllPendingJoinRequests(B)).map(r => r.eventId)).toEqual(['b-orphan-row']);
    expect((await loadAllPendingJoinRequests(OTHER_ACCOUNT)).map(r => r.eventId)).toEqual(['foreign-row']);
    // only A's own counted row left the badge
    expect(badge()).toBe(badgeBefore - 1);
    await finish(t);
  });

  it('a re-promotion re-obtains the links by handover and the request published meanwhile shows again, with its bell', async () => {
    const { t, one, two, request } = await adminWithState();
    t.linkKeyNets.store.push(request.wrap);
    t.roster.admins = [B];
    await sync(t);
    expect(await getInviteLink(nonce(1), A)).toBeUndefined();
    const badgeDemoted = badge();

    t.roster.admins = [A, B];
    await sync(t);
    await t.deliver(B, handoverOf([one.link, two.link]), 'handover-after-repromotion');
    await settle(t);
    expect((await getInviteLink(nonce(1), A))?.privateKey).toBe(one.link.privateKey);
    await vi.waitFor(async () => expect((await t.session.visiblePendingRequests(GROUP)).map((r) => r.eventId)).toContain(request.rumorId));
    expect(badge()).toBe(badgeDemoted + 1);
    await finish(t);
  });

  it('authority is the ACTIVE admin list: an account that is still LISTED but holds no leaf drops at session start, on the reconciliation (raw admins would have kept the keys)', async () => {
    const t = setup({ own: A, roster: { admins: [B], members: [B], listed: [A, B] } });
    await saveInviteLink(keyedLink(1).link);
    await saveInviteLink(buildExpiredStub({ nonce: nonce(3), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 3 * DAY_MS, expiresAt: startedAt - 2 * DAY_MS + 3_600_000 }));
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.session.start();
    await settle(t);
    await vi.waitFor(async () => expect((await loadInviteLinks(GROUP, A)).filter((r) => !r.expiredStub)).toEqual([]));
    expect((await getInviteLink(nonce(3), A))?.expiredStub).toBe(true);
    await finish(t);
  });

  it('an account that is an active admin again keeps its keys and records: a stale demotion edge drops nothing (the receive path\'s own stop is S3\'s)', async () => {
    const { t } = await adminWithState();
    await t.session.linkAdmission.onOwnDemotion(GROUP);
    expect((await loadInviteLinks(GROUP, A)).filter((r) => r.ownerPubkey === A && !r.expiredStub)).toHaveLength(2);
    await finish(t);
  });

  it('sends after another admin\'s demotion exclude it (AC-HAND-4, recipients from the current active list)', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B, C], members: [A, B, C] } });
    await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(8), adminNpub: 'npub1x' }).then((r) => r.replication);
    expect(t.wraps.map((w) => w.to).sort()).toEqual([B, C].sort());
    t.roster.admins = [A, B];
    await sync(t);
    const before = t.wraps.length;
    await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(9), adminNpub: 'npub1x' }).then((r) => r.replication);
    expect(t.wraps.slice(before).map((w) => w.to)).toEqual([B]);
    await finish(t);
  });

  it('a record that leaves with the demotion is announced to nobody: no link-deleted, no tombstone for the links that still live for the other admins', async () => {
    const { t } = await adminWithState();
    t.roster.admins = [B];
    await sync(t);
    expect(t.wraps.filter((w) => w.rumor.kind === APP_INBOX_KINDS.adminChannel && (JSON.parse(w.rumor.content) as AdminMessage).type === 'link-deleted')).toEqual([]);
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(1))).toBe(false);
    await finish(t);
  });
});
