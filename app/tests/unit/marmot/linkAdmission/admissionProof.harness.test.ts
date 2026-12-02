// @vitest-environment node
/**
 * Library harness for S7 (AC-JOIN-1 .. AC-JOIN-4, seam AdmissionProof): REAL @941design/marmot clients over
 * createMemoryStorage() and a FakeRelay, bootstrapped by the app's own bootstrapAccountClient. Nothing about the proof is
 * mocked: Alice (the co-admin who approves) signs it with the link private key through the real issuer, the real sender
 * gift-wraps it to Bob through the library inbox, Bob's real inbox handler verifies and persists it into the REAL
 * outbound IndexedDB record (fake-indexeddb), and Bob's real auto-accept reads that record inside the claim transaction.
 *
 * Bob's outbound record names DAVE as the URL's `admin=` (a pubkey that never acts) and a link public key, so a Welcome
 * sponsored by ALICE is exactly the "co-admin approved" case: it auto-accepts iff a valid proof exists.
 *
 *  AC-JOIN-1   approving a keyed-link request sends exactly one gift-wrapped proof to Bob; its signature verifies against
 *              the link public key and binds (nonce, Bob, Alice, group); the relay shows no cleartext proof field.
 *  AC-JOIN-2   a Welcome from Alice auto-joins Bob once, with the proof, and consumes the outbound record.
 *  AC-JOIN-3   proof first (before the Welcome) and Welcome first (stays pending, joins when the proof arrives).
 *  AC-JOIN-4   no proof, a proof by another key, a proof for another group and an expired link all leave the Welcome a
 *              manual invitation with zero accept calls; a Welcome from `admin=` joins with no proof at all.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { bootstrapAccountClient, createClientTransport, type AccountClient } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createGroupOpQueue } from '@/src/lib/marmot/send';
import { createAutoAccept } from '@/src/lib/marmot/invitations/autoAccept';
import {
  createDenyLayer,
  createInvitationActions,
  createKeyPackageInviter,
  createKeyPackageLookup,
  createPendingInvitationView,
  createTrustedSponsorPredicate,
  type InviteGroup,
  type PendingInvitationView,
} from '@/src/lib/marmot/invitations';
import { createJoinRequestApproval } from '@/src/lib/marmot/joinRequestApproval';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import {
  addAdmissionProofToOutboundJoinRequest,
  claimOutboundJoinRequest,
  associateOutboundJoinRequestGroup,
  clearAllOutboundJoinRequests,
  consumeOutboundJoinRequestClaim,
  loadBoundOutboundJoinRequests,
  loadOutboundJoinRequest,
  loadUnexpiredLinkedOutboundJoinRequests,
  loadUnexpiredOutboundJoinRequestsForAdmin,
  releaseOutboundJoinRequestClaim,
  saveOutboundJoinRequest,
} from '@/src/lib/marmot/outboundJoinRequests';
import { createAdmissionProofInbound } from '@/src/lib/marmot/linkAdmission/admissionProofInbound';
import { createAdmissionProofIssuer } from '@/src/lib/marmot/linkAdmission/admissionProofIssuer';
import { buildAdmissionProofContent, signAdmissionProof, verifyAdmissionProof, parseAdmissionProofContent } from '@/src/lib/marmot/linkAdmission/admissionProof';
import { createAdmissionProofSender } from '@/src/lib/marmot/admissionProofSender';
import { DAY_MS, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { noPurge } from '../invitations/noPurge';

const SECRETS = { a: 'a1'.repeat(32), b: 'b2'.repeat(32) };
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const pub = (hex: string) => getPublicKey(bytes(hex));
const DAVE = 'd4'.repeat(32); // the URL's admin=: a pubkey that never acts
const NONCE = '0123456789abcdef0123456789abcdef';
const GROUP_NAME = 'Proof Club';
const WRAP_KIND = 1059;

const linkSecret = generateSecretKey();
const LINK_PRIVATE = bytesToHex(linkSecret);
const LINK_PUBLIC = getPublicKey(linkSecret);
const otherSecret = generateSecretKey();

interface Peer {
  account: AccountClient;
  pubkey: string;
  errors: unknown[];
  inviter: ReturnType<typeof createKeyPackageInviter>;
  view: PendingInvitationView;
  auto: ReturnType<typeof createAutoAccept>;
  acceptCalls: string[];
  drops: string[];
  stored: number;
  links: Map<string, InviteLink>;
  /** The approver's issuer, over the real inbox sender. */
  issuer: ReturnType<typeof createAdmissionProofIssuer>;
  approvals: PendingJoinRequest[];
  approval: ReturnType<typeof createJoinRequestApproval>;
  /** When set, the approval's proof step waits for it (Welcome-first ordering). */
  gate: { hold?: Promise<void> };
  issued: Array<Awaited<ReturnType<ReturnType<typeof createAdmissionProofIssuer>['issue']>>>;
}

const relays: FakeRelay[] = [];
const peers: Peer[] = [];

async function startRelay() {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  return { relay, url };
}

async function startPeer(secretHex: string, defaults: string[]): Promise<Peer> {
  const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
  const pubkey = pub(secretHex);
  let transport: ReturnType<typeof createClientTransport> | undefined;
  const errors: unknown[] = [];
  const acceptCalls: string[] = [];
  const drops: string[] = [];
  const links = new Map<string, InviteLink>();
  const gate: Peer['gate'] = {};
  const issued: Peer['issued'] = [];
  let forward: (d: { kind: string }) => void = () => undefined;
  let stored = 0;
  const denyLayer = createDenyLayer({ loadBlockedPeers: () => new Set<string>() });
  // Late-bound: the auto-accept exists only after the client does, and the proof handler must be registered with the client.
  const late: { auto?: ReturnType<typeof createAutoAccept> } = {};

  const admissionProof = createAdmissionProofInbound({
    ownPubkey: pubkey,
    isBlockedSponsor: (p) => denyLayer.isBlocked(p),
    outbound: { load: loadOutboundJoinRequest, add: addAdmissionProofToOutboundJoinRequest },
    onStored: () => { stored += 1; late.auto?.evaluate(); },
    onDrop: (reason) => void drops.push(reason),
    onError: (e) => void errors.push(e),
  });

  const result = await bootstrapAccountClient({
    eventSigner: createPrivateKeySigner(secretHex),
    signerKind: 'local',
    relays: defaults,
    history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: {
      groupRemoved: () => undefined,
      inboxDisposition: (d) => forward(d),
      welcomeDeclined: () => undefined,
      intentFailed: () => undefined,
      storeIncompatible: () => undefined,
      groupBranchSwitched: () => undefined,
    },
    inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof },
    onGroupNotification: () => undefined,
    inboxRelayList: { ensure: async () => undefined },
    clientOptions: { historyTimeoutMs: 2000 },
    seams: {
      isSecureContext: () => true,
      openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }),
      createTransport: (rs) => (transport = createClientTransport({ relays: rs })),
    },
  });
  if (result.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(result)}`);
  const account = result.account;
  const client = account.handle.client;
  const lookup = createKeyPackageLookup({ transport: transport!.transport, defaultRelays: defaults, timeoutMs: 4000, allowLocalAdvertised: true });
  const inviter = createKeyPackageInviter({ lookup, queue: createGroupOpQueue({ syncTimeoutMs: 20_000 }) });

  const sender = createAdmissionProofSender({ inbox: client.extensions, ownPubkey: pubkey, now: () => Date.now() });
  const issuer = createAdmissionProofIssuer({
    ownPubkey: pubkey,
    links: { get: async (nonce) => links.get(nonce) },
    deliver: (to, content) => sender.send(to, content),
    now: () => Date.now(),
    onError: (info) => void errors.push(info),
  });
  const approvals: PendingJoinRequest[] = [];
  const approval = createJoinRequestApproval({
    inviter,
    getGroup: async (groupId) => ((await client.groups.get(groupId)) as unknown as InviteGroup | undefined) ?? undefined,
    enqueue: account.handle.enqueue,
    consumeRequest: async (r) => void approvals.push(r),
    issueProof: async (request) => {
      if (gate.hold) await gate.hold;
      issued.push(await issuer.issue(request));
    },
    onApproved: () => undefined,
    onError: (e) => void errors.push(e),
  });

  const real = client.invitations;
  const invitations = {
    pending: () => real.pending(),
    outcome: (id: string) => real.outcome(id),
    decline: (id: string, o?: { readonly declineRumor?: boolean }) => real.decline(id, o),
    accept: (id: string) => (acceptCalls.push(id), real.accept(id)),
  };
  const view = createPendingInvitationView({
    invitations,
    denyLayer,
    enqueue: account.handle.enqueue,
    isTrustedSponsor: createTrustedSponsorPredicate(pubkey, () => false),
    now: () => Date.now(),
    onError: (e) => void errors.push(e),
  });
  const actions = createInvitationActions({ invitations, view, attachGroup: (g) => account.attachGroup(g), purge: noPurge, onError: (e) => void errors.push(e) });
  const auto = createAutoAccept({
    accountPubkey: pubkey,
    assertLease: () => { if (!account.handle.leaseHeld()) throw new Error('Account lease lost'); },
    view,
    actions: {
      ...actions,
      resume: (id, groupId, beforeJoin) => noPurge.withGroupLock(groupId, async () => {
        if (await beforeJoin()) account.attachGroup(await invitations.accept(id));
      }),
      attachJoined: async (groupId) => {
        const group = await client.groups.get(groupId);
        if (group) account.attachGroup(group);
      },
    },
    invitations,
    isBlockedSponsor: (sponsor) => denyLayer.isBlocked(sponsor),
    purge: noPurge,
    enqueue: account.handle.enqueue,
    // The REAL outbound store (fake-indexeddb): the matcher runs inside its claim transaction.
    outbound: {
      loadBound: loadBoundOutboundJoinRequests,
      loadUnexpiredForAdmin: loadUnexpiredOutboundJoinRequestsForAdmin,
      loadUnexpiredLinked: loadUnexpiredLinkedOutboundJoinRequests,
      claim: claimOutboundJoinRequest,
      associateGroup: associateOutboundJoinRequestGroup,
      releaseClaim: releaseOutboundJoinRequestClaim,
      consume: consumeOutboundJoinRequestClaim,
    },
    // The sponsor-claimed invite context: the approver (Alice) names the group the way her invite context does.
    groupNameOf: () => GROUP_NAME,
    onError: (e) => void errors.push(e),
  });
  late.auto = auto;
  forward = (d) => {
    view.onInboxDisposition(d);
    auto.onInboxDisposition(d);
  };
  await view.seed();
  const peer: Peer = {
    account, pubkey, errors, inviter, view, auto, acceptCalls, drops, get stored() { return stored; }, links, issuer, approvals, approval, gate, issued,
  };
  peers.push(peer);
  return peer;
}

beforeEach(async () => {
  peers.length = 0;
  await clearAllOutboundJoinRequests();
});
afterEach(async () => {
  for (const p of peers.splice(0)) {
    p.view.dispose();
    p.auto.dispose();
    await p.account.teardown().catch(() => undefined);
    expect(p.errors).toEqual([]);
  }
  for (const r of relays.splice(0)) await r.stop();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Alice creates a group and holds a live keyed link for it. */
async function aliceWithKeyedLink(alice: Peer, over: Partial<InviteLink> = {}) {
  const group = await alice.account.handle.client.groups.create(GROUP_NAME);
  alice.account.attachGroup(group);
  const now = Date.now();
  alice.links.set(NONCE, {
    nonce: NONCE, groupId: group.id, createdAt: now, expiresAt: now + DAY_MS, usageCount: 0, expiryNotified: false, expiryAcknowledged: false,
    muted: false, privateKey: LINK_PRIVATE, relays: ['wss://link.example'], makerPubkey: alice.pubkey, ...over,
  });
  return group;
}

/** Bob's outbound record: the URL named DAVE as admin= and carried the link public key. */
async function bobRequested(bob: Peer, over: { adminPubkeyHex?: string; linkPubkey?: string | undefined } = {}) {
  const saved = await saveOutboundJoinRequest({
    nonce: NONCE, accountPubkey: bob.pubkey, adminPubkeyHex: over.adminPubkeyHex ?? DAVE, groupName: GROUP_NAME, sentAt: Date.now() - 1000,
    ...('linkPubkey' in over ? { linkPubkey: over.linkPubkey } : { linkPubkey: LINK_PUBLIC }),
  });
  expect(saved).toBe(true);
}

const requestOf = (alice: Peer, bob: Peer, groupId: string): PendingJoinRequest =>
  ({ pubkeyHex: bob.pubkey, nonce: NONCE, groupId, receivedAt: Date.now(), nickname: 'Bobby', eventId: `req-${Math.random()}` });

const wrapCount = (relay: FakeRelay) => relay.storedEvents.filter((e) => e.kind === WRAP_KIND).length;
const bobGroups = (bob: Peer) => bob.account.handle.client.groups.list().then((l) => l.map((g) => g.id));

describe('AC-JOIN-1 / AC-JOIN-2: a co-admin approval on a keyed link auto-joins the requester', () => {
  it('Alice (not the URL admin=) approves; Bob receives ONE proof, verifies it against the link key, and auto-joins once', async () => {
    const { relay, url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice);
    await bobRequested(bob);

    const wrapsBefore = wrapCount(relay);
    const approved = await alice.approval.approve(requestOf(alice, bob, group.id));
    expect(approved).toMatchObject({ ok: true, kind: 'invited' });
    expect(alice.issued).toEqual([{ status: 'sent' }]);

    await expect.poll(() => bobGroups(bob), { timeout: 40_000 }).toEqual([group.id]);
    expect(bob.acceptCalls).toHaveLength(1);
    expect(bob.stored).toBe(1);
    expect(bob.drops).toEqual([]);
    // the outbound record is consumed once the join completed
    await expect.poll(async () => (await loadBoundOutboundJoinRequests(bob.pubkey)).length, { timeout: 10_000 }).toBe(0);
    expect(await loadOutboundJoinRequest(bob.pubkey, NONCE)).toBeUndefined();
    expect(await bob.account.handle.client.invitations.pending()).toHaveLength(0);
    await expect.poll(() => [...group.members()].sort(), { timeout: 20_000 }).toEqual([alice.pubkey, bob.pubkey].sort());
    // privacy: the proof travelled as gift wraps only (the Welcome, its context, the proof), never as a top-level app kind
    expect(wrapCount(relay)).toBeGreaterThan(wrapsBefore);
    expect(relay.storedEvents.filter((e) => e.kind === 21066 || e.kind === 0)).toEqual([]);
    expect(JSON.stringify(relay.storedEvents)).not.toContain(NONCE);
    expect(JSON.stringify(relay.storedEvents)).not.toContain(LINK_PRIVATE);
  }, 120_000);

  it('the proof Bob stored binds (nonce, Bob, Alice, group) and verifies against the link PUBLIC key only', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice);
    await bobRequested(bob);
    // No Welcome is sent here, only the proof, so the stored record can be inspected before any join consumes it.
    expect(await alice.issuer.issue(requestOf(alice, bob, group.id))).toEqual({ status: 'sent' });
    await expect.poll(async () => (await loadOutboundJoinRequest(bob.pubkey, NONCE))?.admissionProofs?.length ?? 0, { timeout: 30_000 }).toBe(1);
    const record = (await loadOutboundJoinRequest(bob.pubkey, NONCE))!;
    const [proof] = record.admissionProofs!;
    expect(proof).toMatchObject({ nonce: NONCE, requester: bob.pubkey, approver: alice.pubkey, groupId: group.id });
    expect(verifyAdmissionProof(proof, LINK_PUBLIC)).toBe(true);
    // the requester side never holds the link private key: not in the record, not in the proof
    expect(JSON.stringify(record)).not.toContain(LINK_PRIVATE);
    expect(record.linkPubkey).toBe(LINK_PUBLIC);
  }, 90_000);
});

describe('AC-JOIN-3: either arrival order', () => {
  it('proof first: the proof is stored before any Welcome exists, then the Welcome auto-accepts', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice);
    await bobRequested(bob);

    expect(await alice.issuer.issue(requestOf(alice, bob, group.id))).toEqual({ status: 'sent' });
    await expect.poll(async () => (await loadOutboundJoinRequest(bob.pubkey, NONCE))?.admissionProofs?.length ?? 0, { timeout: 30_000 }).toBe(1);
    expect(await bob.account.handle.client.invitations.pending()).toHaveLength(0);

    // now the Welcome (the approval also issues a second, duplicate proof: stored once)
    expect(await alice.approval.approve(requestOf(alice, bob, group.id))).toMatchObject({ ok: true, kind: 'invited' });
    await expect.poll(() => bobGroups(bob), { timeout: 40_000 }).toEqual([group.id]);
    expect(bob.acceptCalls).toHaveLength(1);
  }, 120_000);

  it('Welcome first: the invitation stays pending with zero accepts until the proof arrives, then auto-accepts', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice);
    await bobRequested(bob);

    let release: () => void = () => undefined;
    alice.gate.hold = new Promise<void>((resolve) => { release = resolve; });
    const approving = alice.approval.approve(requestOf(alice, bob, group.id));

    await expect.poll(() => bob.view.pending().length, { timeout: 30_000 }).toBe(1);
    expect(bob.view.pending()[0].sponsorAccount).toBe(alice.pubkey);
    await sleep(1500); // an accept, if one were going to happen without the proof, has happened by now
    expect(bob.acceptCalls).toEqual([]);
    expect(await bobGroups(bob)).toEqual([]);
    expect((await loadBoundOutboundJoinRequests(bob.pubkey))).toEqual([]);

    release();
    expect(await approving).toMatchObject({ ok: true, kind: 'invited' });
    await expect.poll(() => bobGroups(bob), { timeout: 40_000 }).toEqual([group.id]);
    expect(bob.acceptCalls).toHaveLength(1);
    expect(bob.stored).toBe(1);
  }, 120_000);
});

describe('AC-JOIN-4: without a valid proof a co-admin Welcome stays a manual invitation', () => {
  async function approveAndExpectManual(alice: Peer, bob: Peer, groupId: string) {
    expect(await alice.approval.approve(requestOf(alice, bob, groupId))).toMatchObject({ ok: true, kind: 'invited' });
    await expect.poll(() => bob.view.pending().length, { timeout: 30_000 }).toBe(1);
    await sleep(1500);
    expect(bob.acceptCalls).toEqual([]);
    expect(await bobGroups(bob)).toEqual([]);
    expect(bob.view.pending()[0].sponsorAccount).toBe(alice.pubkey);
    // the request is untouched: not claimed, not consumed
    expect(await loadBoundOutboundJoinRequests(bob.pubkey)).toEqual([]);
    expect(await loadOutboundJoinRequest(bob.pubkey, NONCE)).toBeDefined();
  }

  it('no proof at all (a legacy keyless link: nothing to sign with)', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice, { privateKey: undefined });
    await bobRequested(bob, { linkPubkey: undefined });
    await approveAndExpectManual(alice, bob, group.id);
    expect(alice.issued).toEqual([{ status: 'skipped', reason: 'no-key' }]);
    expect(bob.stored).toBe(0);
  }, 120_000);

  it('expired link: the approver no longer may sign, so no proof and the Welcome is manual (S4 expired-link decision)', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice, { createdAt: Date.now() - 2 * DAY_MS, expiresAt: Date.now() - DAY_MS });
    await bobRequested(bob);
    await approveAndExpectManual(alice, bob, group.id);
    expect(alice.issued).toEqual([{ status: 'skipped', reason: 'expired' }]);
    expect(bob.stored).toBe(0);
  }, 120_000);

  it('a proof signed by ANOTHER key is dropped on receipt and the Welcome stays manual', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    // Alice holds a link whose key is not the one Bob's URL carried (a forged / mismatched link)
    const group = await aliceWithKeyedLink(alice, { privateKey: bytesToHex(otherSecret) });
    await bobRequested(bob);
    await approveAndExpectManual(alice, bob, group.id);
    expect(alice.issued).toEqual([{ status: 'sent' }]);
    await expect.poll(() => bob.drops, { timeout: 20_000 }).toEqual(['bad-signature']);
    expect(bob.stored).toBe(0);
    expect((await loadOutboundJoinRequest(bob.pubkey, NONCE))?.admissionProofs).toBeUndefined();
  }, 120_000);

  it('a genuine proof for ANOTHER group is stored but does not admit this Welcome', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice);
    await bobRequested(bob);
    // Alice (holding the link key) is asked to sign for a DIFFERENT group id: a valid signature, but for another group
    const other = signAdmissionProof({ privateKey: LINK_PRIVATE, nonce: NONCE, requester: bob.pubkey, approver: alice.pubkey, groupId: 'ee'.repeat(32) });
    const sender = createAdmissionProofSender({ inbox: alice.account.handle.client.extensions, ownPubkey: alice.pubkey, now: () => Date.now() });
    await sender.send(bob.pubkey, buildAdmissionProofContent(other));
    await expect.poll(async () => (await loadOutboundJoinRequest(bob.pubkey, NONCE))?.admissionProofs?.length ?? 0, { timeout: 30_000 }).toBe(1);
    // the real Welcome for the REAL group, without a proof of its own (the approval's proof step is held)
    alice.gate.hold = new Promise<void>(() => undefined);
    void alice.approval.approve(requestOf(alice, bob, group.id));
    await expect.poll(() => bob.view.pending().length, { timeout: 30_000 }).toBe(1);
    await sleep(1500);
    expect(bob.acceptCalls).toEqual([]);
    expect(await bobGroups(bob)).toEqual([]);
    expect(parseAdmissionProofContent(buildAdmissionProofContent(other))?.groupId).not.toBe(group.id);
  }, 120_000);

  it('a Welcome sponsored by admin= keeps today\'s behaviour: it auto-accepts with NO proof, even when the request names a link key', async () => {
    const { url } = await startRelay();
    const alice = await startPeer(SECRETS.a, [url]);
    const bob = await startPeer(SECRETS.b, [url]);
    const group = await aliceWithKeyedLink(alice);
    // Alice IS the URL's admin= here, and the record also carries a link key
    await bobRequested(bob, { adminPubkeyHex: alice.pubkey });
    // the approval's proof step is held forever: the join must not need it
    alice.gate.hold = new Promise<void>(() => undefined);
    void alice.approval.approve(requestOf(alice, bob, group.id));
    await expect.poll(() => bobGroups(bob), { timeout: 40_000 }).toEqual([group.id]);
    expect(bob.acceptCalls).toHaveLength(1);
    expect(bob.stored).toBe(0);
  }, 120_000);
});
