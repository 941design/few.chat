// @vitest-environment node
/**
 * link-key-receive against a REAL relay path (S3; AC-RECV-1..4, AC-PRIV-1): FakeRelay servers (NIP-01 replay newest first
 * honouring `limit`, optional NIP-42 enforcement), the real per-key transport (`createLinkKeyTransport`: a SimplePool per
 * key through `createSimplePoolNetwork` with the link-key AUTH signer), the real unwrap and the REAL acceptance core.
 * One test drives a real requester client (`createJoinRequestSender` over a bootstrapped library client) end to end.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import type { NostrEvent } from '@941design/nostr-events/event';
import { getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createJoinRequestSender } from '@/src/lib/marmot/joinRequestSender';
import { createDenyLayer } from '@/src/lib/marmot/invitations';
import { DAY_MS, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { createJoinRequestAcceptance } from '@/src/lib/marmot/joinRequestHandler';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { generateLinkKeyPair, publishLinkKeyRelayList } from '@/src/lib/marmot/linkAdmission/linkKey';
import { createLinkKeyReceive } from '@/src/lib/marmot/linkAdmission/linkKeyReceive';
import { clearAllLinkKeySeen, createLinkKeySeenStore } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { createLinkKeyTransport } from '@/src/lib/marmot/linkAdmission/linkKeyTransport';
import type { OutboundJoinRequestRecord } from '@/src/lib/marmot/outboundJoinRequests';
import { createMemoryTombstoneStore } from './helpers/memoryTombstonePort';
import { buildWrap, wrapAround } from './helpers/linkKeyWraps';

const OWN = 'ab'.repeat(32);
const GROUP = 'group-1';
const BOB_SECRET = 'b2'.repeat(32);
const ADMIN_HINT = getPublicKey(Uint8Array.from(Buffer.from('a1'.repeat(32), 'hex')));

const relays: FakeRelay[] = [];
const accounts: AccountClient[] = [];
const receivers: Array<{ stopAll(): Promise<void> }> = [];

async function relay(options: ConstructorParameters<typeof FakeRelay>[0] = {}) {
  const r = new FakeRelay(options);
  const url = await r.start();
  relays.push(r);
  return { r, url };
}

beforeEach(async () => { await clearAllLinkKeySeen(); });
afterEach(async () => {
  for (const r of receivers.splice(0)) await r.stopAll().catch(() => undefined);
  for (const a of accounts.splice(0)) await a.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
});

function newLink(n: number, linkRelays: string[]) {
  const pair = generateLinkKeyPair();
  const link: InviteLink = {
    nonce: n.toString(16).padStart(32, '0'), groupId: GROUP, ownerPubkey: OWN, createdAt: Date.now() - 1000, expiresAt: Date.now() + DAY_MS,
    usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: pair.privateKey, relays: linkRelays, makerPubkey: OWN,
  };
  return { link, pair };
}

/** The admin: the real acceptance core over in-memory ports, the real per-key transport, the persisted seen-set. */
function admin(links: InviteLink[], over: { seen?: ReturnType<typeof createLinkKeySeenStore> } = {}) {
  const store = new Map(links.map((l) => [l.nonce, l]));
  const rows: PendingJoinRequest[] = [];
  const bells: PendingJoinRequest[] = [];
  const seenRumors = new Set<string>();
  const decisions: Array<{ wrapId: string; decision: string }> = [];
  const errors: unknown[] = [];
  let hand = 0;
  const core = createJoinRequestAcceptance({
    denyLayer: createDenyLayer({ loadBlockedPeers: () => new Set<string>() }),
    inviteLinks: { get: async (nonce) => store.get(nonce) },
    memberPubkeys: () => [],
    requests: { loadAll: async () => [...rows], save: async (r) => void rows.push(r), remove: async (id) => void rows.splice(0, rows.length, ...rows.filter((r) => r.eventId !== id)) },
    tombstones: createMemoryTombstoneStore(),
    seen: { has: async (id) => seenRumors.has(id), add: async (id) => void seenRumors.add(id) },
    now: Date.now,
    onReceived: (r) => void bells.push(r),
    ownPubkey: OWN,
    onError: (e) => void errors.push(e),
  });
  const receive = createLinkKeyReceive({
    ownerPubkey: OWN,
    acceptance: { acceptViaLinkKey: (input, key) => { hand += 1; return core.acceptViaLinkKey(input, key); } },
    links: { get: async (n) => store.get(n), loadAll: async () => [...store.values()] },
    seen: over.seen ?? createLinkKeySeenStore(OWN),
    isActiveAdmin: () => true,
    allowed: () => true,
    createTransport: ({ authSigner, relays: rs }) => createLinkKeyTransport({ authSigner, relays: rs }),
    now: Date.now,
    onError: (e) => void errors.push(e),
    onDecision: (d) => void decisions.push({ wrapId: d.wrapId, decision: d.decision }),
    backfillTimeoutMs: 10_000,
  });
  receivers.push(receive);
  return { receive, rows, bells, decisions, errors, handOffs: () => hand };
}

const clientFrames = (r: FakeRelay) => r.rawMessages.filter((m) => m.startsWith('["EVENT"'));
const reqFrames = (r: FakeRelay) => r.rawMessages.filter((m) => m.startsWith('["REQ"'));

describe('AC-RECV-1: exactly the link relay set, with a real requester (disjoint from the admin\'s own relays)', () => {
  it('the admin subscribes on the link relay set only, and a request sent by a real client through the link-key 10050 becomes a pending row', async () => {
    const { r: linkRelay, url: linkUrl } = await relay();
    const { r: ownRelay } = await relay();
    // Bob (the requester) knows only the link relay set, as a requester who scanned the link does.
    const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
    let transport: ReturnType<typeof createClientTransport> | undefined;
    const boot = await bootstrapAccountClient({
      eventSigner: createPrivateKeySigner(BOB_SECRET), signerKind: 'local', relays: [linkUrl],
      history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
      clientEvents: { groupRemoved: () => undefined, inboxDisposition: () => undefined, welcomeDeclined: () => undefined, intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined },
      inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof: () => undefined },
      onGroupNotification: () => undefined,
      inboxRelayList: { ensure: async () => undefined },
      clientOptions: { historyTimeoutMs: 2000 },
      seams: { isSecureContext: () => true, openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }), createTransport: (rs) => (transport = createClientTransport({ relays: rs })) },
    });
    if (boot.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(boot)}`);
    accounts.push(boot.account);
    const saved: OutboundJoinRequestRecord[] = [];
    const sender = createJoinRequestSender({ inbox: boot.account.handle.client.extensions, ownPubkey: getPublicKey(Uint8Array.from(Buffer.from(BOB_SECRET, 'hex'))), configuredRelays: [linkUrl], now: Date.now, saveOutbound: async (rec) => void saved.push(rec) });

    const { link, pair } = newLink(1, [linkUrl]);
    await publishLinkKeyRelayList({ privateKey: pair.privateKey, relays: [linkUrl], publish: (rs, e) => transport!.transport.publish(rs, e) });
    const a = admin([link]);
    const subscribed: Array<{ relay: string; kinds?: number[]; p?: string[] }> = [];
    for (const [name, fake] of [['link', linkRelay], ['own', ownRelay]] as const) fake.on('subscribed', (_c, _id, filters) => { for (const f of filters) subscribed.push({ relay: name, kinds: f.kinds, p: f['#p'] }); });

    expect(await a.receive.start({ nonce: link.nonce })).toBe('started');
    await sender.send({ adminPubkeyHex: ADMIN_HINT, nonce: link.nonce, groupName: 'Club', requesterName: 'Bobby', linkKey: pair.npub });

    await expect.poll(() => a.rows.length, { timeout: 30_000 }).toBe(1);
    expect(a.rows[0]).toMatchObject({ nonce: link.nonce, groupId: GROUP, nickname: 'Bobby' });
    expect(a.bells).toHaveLength(1);
    expect(subscribed.filter((s) => s.relay === 'own')).toEqual([]);
    expect(subscribed.filter((s) => s.relay === 'link' && s.kinds?.[0] === 1059 && s.p?.[0] === pair.publicKey).length).toBeGreaterThanOrEqual(2); // live + backfill
    expect(reqFrames(ownRelay)).toEqual([]);
    // nothing of the admin's was published: the only client EVENT frames are Bob's (10050 and the wrap)
    for (const frame of clientFrames(linkRelay)) expect(frame).not.toContain(pair.privateKey);
    expect(linkRelay.storedEvents.filter((e) => e.kind === 0)).toEqual([]);
  }, 90_000);
});

describe('AC-RECV-2: a dedicated NIP-42 connection per link key', () => {
  it('on a relay that requires AUTH for reads, each key authenticates as ITSELF on its own socket; two keys never share one', async () => {
    const { r, url } = await relay({ requireAuth: true });
    const one = newLink(1, [url]);
    const two = newLink(2, [url]);
    const authed = new Map<unknown, string>();
    const reqs: Array<{ conn: unknown; p: string }> = [];
    r.on('authenticated', (conn, evt: NostrEvent) => authed.set(conn, evt.pubkey));
    r.on('subscribed', (conn, _id, filters) => { for (const f of filters) reqs.push({ conn, p: f['#p']![0] }); });
    const w1 = buildWrap({ linkPubkey: one.pair.publicKey, nonce: one.link.nonce, requesterName: 'One' });
    const w2 = buildWrap({ linkPubkey: two.pair.publicKey, nonce: two.link.nonce, requesterName: 'Two' });
    r.publish(w1.wrap);
    r.publish(w2.wrap);

    const a = admin([one.link, two.link]);
    await a.receive.start({ nonce: one.link.nonce });
    await a.receive.start({ nonce: two.link.nonce });
    await expect.poll(() => a.rows.map((x) => x.nickname).sort(), { timeout: 30_000 }).toEqual(['One', 'Two']);

    expect(new Set(r.receivedAuthEvents.map((e) => e.pubkey))).toEqual(new Set([one.pair.publicKey, two.pair.publicKey]));
    expect(r.receivedAuthEvents.every((e) => e.kind === 22242)).toBe(true);
    // every REQ for key K was served on a socket that authenticated as K, and the two keys used different sockets
    expect(reqs.length).toBeGreaterThanOrEqual(4);
    for (const q of reqs) expect(authed.get(q.conn)).toBe(q.p);
    expect(new Set(reqs.map((q) => q.conn)).size).toBeGreaterThanOrEqual(2);
    expect(new Set([...authed.values()]).size).toBe(authed.size);
    // read-only: no client EVENT frame at all (AC-PRIV-1)
    expect(clientFrames(r)).toEqual([]);
  }, 60_000);
});

describe('AC-RECV-3: backfill past a relay that caps a query at 500', () => {
  const junk = (pubkey: string, createdAt: number): NostrEvent => {
    const sealLike = { id: '', pubkey: 'aa'.repeat(32), created_at: 0, kind: 13, tags: [], content: 'x', sig: '' } as NostrEvent;
    return wrapAround(sealLike, pubkey, createdAt);
  };

  it('with 520 matching wraps, newest first and 500 per query, the OLDEST request still produces its pending row', async () => {
    const { r, url } = await relay();
    const { link, pair } = newLink(1, [url]);
    const base = Math.floor(Date.now() / 1000) - 3600;
    const oldest = buildWrap({ linkPubkey: pair.publicKey, nonce: link.nonce, requesterName: 'Oldest', createdAt: base - 600 });
    r.publish(oldest.wrap);
    for (let i = 1; i < 520; i += 1) r.publish(junk(pair.publicKey, base - 600 + i));
    expect(r.storedEvents.filter((e) => e.kind === 1059)).toHaveLength(520);

    const a = admin([link]);
    await a.receive.start({ nonce: link.nonce });
    await expect.poll(() => a.rows.map((x) => x.nickname), { timeout: 60_000 }).toEqual(['Oldest']);
    // the first REQ of each kind returned only the newest 500; reaching the oldest took at least one more page
    expect(reqFrames(r).length).toBeGreaterThanOrEqual(3);
    expect(a.handOffs()).toBe(1);
    expect(clientFrames(r)).toEqual([]);
  }, 90_000);
});

describe('AC-RECV-4: the persisted seen-set', () => {
  it('a wrap redelivered after a reload yields no second row and no second bell; without the persisted seen-set it would', async () => {
    const { r, url } = await relay();
    const { link, pair } = newLink(1, [url]);
    const built = buildWrap({ linkPubkey: pair.publicKey, nonce: link.nonce, requesterName: 'Once' });
    r.publish(built.wrap);

    const first = admin([link]);
    await first.receive.start({ nonce: link.nonce });
    await expect.poll(() => first.rows.length, { timeout: 30_000 }).toBe(1);
    await expect.poll(async () => (await createLinkKeySeenStore(OWN).load(GROUP, link.nonce)).length).toBe(1);
    await first.receive.stopAll();

    // "reload": new receive path over the same persisted seen-set; the acceptance core is also new and EMPTY, so only
    // the persisted seen-set can keep this wrap from producing a row.
    const reloaded = admin([link]);
    await reloaded.receive.start({ nonce: link.nonce });
    await expect.poll(() => reloaded.decisions.map((d) => d.decision), { timeout: 30_000 }).toContain('seen');
    expect(reloaded.rows).toEqual([]);
    expect(reloaded.bells).toEqual([]);
    expect(reloaded.handOffs()).toBe(0);
    await reloaded.receive.stopAll();

    // control: the same redelivery with no persisted seen-set reaches the core and makes a row
    await clearAllLinkKeySeen();
    const forgetful = admin([link]);
    await forgetful.receive.start({ nonce: link.nonce });
    await expect.poll(() => forgetful.rows.length, { timeout: 30_000 }).toBe(1);
  }, 90_000);

  it('the same wrap arriving by live delivery AND by backfill makes one row and one bell', async () => {
    const { r, url } = await relay();
    const { link, pair } = newLink(1, [url]);
    const a = admin([link]);
    await a.receive.start({ nonce: link.nonce });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const built = buildWrap({ linkPubkey: pair.publicKey, nonce: link.nonce, requesterName: 'Dup' });
    r.publish(built.wrap);
    await expect.poll(() => a.rows.length, { timeout: 30_000 }).toBe(1);
    // a second delivery of the identical event (a relay replay)
    r.publish(built.wrap);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(a.rows).toHaveLength(1);
    expect(a.bells).toHaveLength(1);
  }, 60_000);
});

describe('AC-PRIV-1: the receive path publishes nothing', () => {
  it('after reading, authenticating and processing, no client EVENT frame came from the admin side and no kind-0 exists', async () => {
    const { r, url } = await relay({ requireAuth: true });
    const { link, pair } = newLink(1, [url]);
    r.publish(buildWrap({ linkPubkey: pair.publicKey, nonce: link.nonce, requesterName: 'Quiet' }).wrap);
    const a = admin([link]);
    await a.receive.start({ nonce: link.nonce });
    await expect.poll(() => a.rows.length, { timeout: 30_000 }).toBe(1);
    expect(clientFrames(r)).toEqual([]);
    expect(r.storedEvents.some((e) => e.kind === 0 || e.kind === 22242)).toBe(false);
  }, 60_000);
});
