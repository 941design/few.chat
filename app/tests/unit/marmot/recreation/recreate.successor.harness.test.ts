// @vitest-environment node
/**
 * AC-REC-6/7/8 and AC-INV-3 (legacyGroupId side) over REAL clients and sessions (FakeRelay): Alice recreates a deprecated
 * group whose former member is Bob (who holds the deprecated group on his device) and later invites Carol, who was
 * never a member of it.
 *
 *  - Bob's pending invitation is linked (`successor` on his deprecated row) BEFORE he accepts, only because Alice is an
 *    eligible recreator of his deprecated copy; the invitation stays a normal pending invitation;
 *  - every event on the relay is captured and every gift wrap decrypted: `legacyGroupId` appears only inside Bob's
 *    kind-21064 rumor; Carol's context has none; no 445, no Welcome, no other event contains the id;
 *  - AC-REC-8: a non-eligible inviter, a live group of that id, and no such group on the device each leave the
 *    invitation normal and the device rows unlinked.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { unwrap } from '@941design/nostr-events/gift-wrap';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import type { NostrEvent, Rumor } from '@941design/nostr-events/event';
import { getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient, type ClientTransport } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { deleteGroup, loadGroup, saveGroup, updateRecreationFields } from '@/src/lib/marmot/groupStorage';
import { deprecatedGroupView } from '@/src/components/groups/deprecatedGroupView';
import { installLocalStorage } from '../handlers/realApp';
import { resetOverlay } from './recreateHelpers';

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const SECRET = { alice: 'a1'.repeat(32), bob: 'b2'.repeat(32), carol: 'c3'.repeat(32) };
const pub = (hex: string) => getPublicKey(bytes(hex));
const ALICE = pub(SECRET.alice);
const BOB = pub(SECRET.bob);
const CAROL = pub(SECRET.carol);
const SOURCE = 'deadbeef'.repeat(8);

const relays: FakeRelay[] = [];
const peers: Peer[] = [];
const sessions: Array<{ dispose: () => Promise<void> }> = [];
const queues: Array<{ dispose: () => void }> = [];

interface Peer { account: AccountClient; pubkey: string; transport: ClientTransport; late: { session?: ReturnType<typeof createGroupSessionMembership> } }

async function startPeer(secretHex: string, defaults: string[]): Promise<Peer> {
  const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
  let transport: ClientTransport | undefined;
  const late: Peer['late'] = {};
  const result = await bootstrapAccountClient({
    eventSigner: createPrivateKeySigner(secretHex), signerKind: 'local', relays: defaults,
    history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: { groupRemoved: () => undefined, inboxDisposition: (event) => late.session?.onInboxDisposition(event), welcomeDeclined: () => undefined, intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined },
    inboxHandlers: {
      joinRequest: () => undefined,
      inviteContext: (event, meta) => late.session?.inboxHandlers.inviteContext(event, meta),
      adminChannel: () => undefined, admissionProof: () => undefined,
    },
    onGroupNotification: () => undefined, inboxRelayList: { ensure: async () => undefined }, clientOptions: { historyTimeoutMs: 2000 },
    seams: { isSecureContext: () => true, openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }), createTransport: (rs) => (transport = createClientTransport({ relays: rs })) },
  });
  if (result.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(result)}`);
  const peer = { account: result.account, pubkey: pub(secretHex), transport: transport!, late };
  peers.push(peer);
  return peer;
}

function sessionOf(peer: Peer, relayUrl: string, onInvitationsChanged: GroupSessionMembershipDeps['onInvitationsChanged'] = () => undefined) {
  const jobs = createJobQueue();
  queues.push(jobs);
  const session = createGroupSessionMembership({
    handle: { ...peer.account.handle, enqueue: jobs.enqueue }, transport: peer.transport.transport, defaultRelays: [relayUrl],
    history: { purge: async () => undefined }, sender: { sendGroupRumor: async () => undefined, forgetGroup: () => undefined } as never,
    attachGroup: (group) => peer.account.attachGroup(group), onGroupsChanged: () => undefined, onInvitationsChanged,
    onJoinRequestsChanged: () => undefined, onLeaveFailed: () => undefined, onLastAdminBlocked: () => undefined, onError: (e) => { throw e; },
  });
  sessions.push(session);
  peer.late.session = session;
  return session;
}

beforeEach(async () => { installLocalStorage(); await resetOverlay(); });
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose().catch(() => undefined);
  for (const q of queues.splice(0)) q.dispose();
  for (const p of peers.splice(0)) await p.account.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
  vi.unstubAllGlobals();
});

type BobRow = 'deprecated-alice-admin' | 'deprecated-bob-admin' | 'live' | 'none';

async function seedBob(kind: BobRow) {
  if (kind === 'none') return;
  const base = { id: SOURCE, name: 'Old club', createdAt: 1, relays: [], accountPubkey: BOB, memberPubkeys: [ALICE, BOB] };
  if (kind === 'live') await saveGroup({ ...base, adminPubkeys: [ALICE] });
  else await saveGroup({ ...base, adminPubkeys: [kind === 'deprecated-alice-admin' ? ALICE : BOB], deprecated: { reason: 'legacy', at: 1 } });
}

/** Alice recreates; Bob (his device state per `bobRow`) receives the pending invitation. */
async function scenario(bobRow: BobRow) {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  const alice = await startPeer(SECRET.alice, [url]);
  const bob = await startPeer(SECRET.bob, [url]);
  const carol = await startPeer(SECRET.carol, [url]);
  await saveGroup({ id: SOURCE, name: 'Old club', createdAt: 1, relays: [], accountPubkey: ALICE, deprecated: { reason: 'legacy', at: 1 }, memberPubkeys: [ALICE, BOB], adminPubkeys: [ALICE] });
  await seedBob(bobRow);

  let bobPending = 0;
  const bobSession = sessionOf(bob, url, (list) => { bobPending = list.length; });
  await bobSession.start();
  const aliceSession = sessionOf(alice, url);
  const result = await aliceSession.recreate(SOURCE);
  expect(result.invited).toEqual([BOB]);
  await expect.poll(() => bobPending, { timeout: 20_000 }).toBe(1);
  // The context is held and matched on Bob's device; wait for the linker to settle (no fixed sleep): everything it was
  // asked to do so far has run when this resolves, so a negative assertion afterwards is about a finished run.
  await expect.poll(() => bobSession.contexts.snapshot().some((c) => c.matched && c.groupId === result.groupId), { timeout: 20_000 }).toBe(true);
  await bobSession.runLinker();
  return { relay, alice, bob, carol, aliceSession, bobSession, result };
}

describe('AC-REC-7: Bob holds the deprecated group, Alice is an eligible recreator of it', () => {
  it('links the pending invitation before it is accepted, and the invitation stays a normal pending invitation', async () => {
    const { bob, bobSession, result } = await scenario('deprecated-alice-admin');
    await expect.poll(async () => (await loadGroup(SOURCE, BOB))?.successor, { timeout: 20_000 }).toBeDefined();
    const row = (await loadGroup(SOURCE, BOB))!;
    expect(row.successor).toEqual({ groupId: result.groupId, inviter: ALICE });
    expect(row.deprecated).toEqual({ reason: 'legacy', at: 1 });
    // Not accepted: the invitation is still pending and the group is not joined.
    expect(bobSession.pendingView.pending()).toHaveLength(1);
    expect((await bob.account.handle.client.groups.list()).length).toBe(0);
    // The group is not on Bob's device yet, so the view links to the PENDING INVITATION; Bob is not an eligible
    // recreator of his copy, so there is no Recreate affordance.
    const pending = bobSession.pendingView.pending().map((invitation) => ({ id: invitation.id, groupId: invitation.groupId }));
    expect(deprecatedGroupView(row, BOB, true, { groupIds: [], pendingInvitations: pending })).toMatchObject({ link: { kind: 'invitation', groupId: result.groupId, invitationId: pending[0].id }, recreate: undefined });
  }, 120_000);

  it('a link never removes "Recreate group": an eligible recreator with a successor sees "Recreate anyway"', async () => {
    const { result, bobSession } = await scenario('deprecated-alice-admin');
    await expect.poll(async () => (await loadGroup(SOURCE, BOB))?.successor, { timeout: 20_000 }).toBeDefined();
    const eligibleRow = { ...(await loadGroup(SOURCE, BOB))!, adminPubkeys: [BOB] };
    const pending = bobSession.pendingView.pending().map((invitation) => ({ id: invitation.id, groupId: invitation.groupId }));
    expect(deprecatedGroupView(eligibleRow, BOB, true, { groupIds: [], pendingInvitations: pending })).toMatchObject({ link: { kind: 'invitation', groupId: result.groupId }, recreate: 'anyway' });
  }, 120_000);
});

describe('AC-REC-8: ignored for linking, the invitation stays normal', () => {
  it.each([
    ['the inviter is not an eligible recreator of the device\'s copy', 'deprecated-bob-admin' as BobRow],
    ['the id names a group that is LIVE on the device', 'live' as BobRow],
    ['the id names no group on the device', 'none' as BobRow],
  ])('%s', async (_label, bobRow) => {
    const { bobSession } = await scenario(bobRow);
    const row = await loadGroup(SOURCE, BOB);
    expect(row?.successor).toBeUndefined();
    if (bobRow === 'live') expect(row?.deprecated).toBeUndefined();
    if (bobRow === 'none') expect(row).toBeUndefined();
    expect(bobSession.pendingView.pending()).toHaveLength(1);
  }, 120_000);
});

describe('AC-REC-6 / AC-INV-3: where legacyGroupId travels', () => {
  it('appears only inside the former member\'s gift wrap; a new member and every other event never carry it', async () => {
    const { relay, alice, carol, aliceSession, result } = await scenario('deprecated-alice-admin');
    // Carol was never in the deprecated group: Alice invites her explicitly later.
    const invited = await aliceSession.invite(result.groupId, CAROL);
    expect(invited).toMatchObject({ outcome: { status: 'delivered' } });
    await expect.poll(async () => (await carol.account.handle.client.invitations.pending()).length, { timeout: 20_000 }).toBe(1);
    // The context rumors go out asynchronously after the invite: wait until both were published.
    const contextsOf = async () => {
      const found: Array<{ to: string; rumor: Rumor }> = [];
      for (const wrapEvent of relay.storedEvents.filter((e) => e.kind === 1059)) {
        for (const [name, secret] of Object.entries(SECRET)) {
          try {
            const { rumor } = await unwrap({ wrap: wrapEvent, recipientSigner: createPrivateKeySigner(secret) as never });
            found.push({ to: name, rumor });
          } catch { /* not addressed to this key */ }
        }
      }
      return found;
    };
    await expect.poll(async () => (await contextsOf()).filter((entry) => entry.rumor.kind === 21064).length, { timeout: 20_000 }).toBe(2);
    const rumors = await contextsOf();
    const contexts = rumors.filter((entry) => entry.rumor.kind === 21064);
    const bobs = contexts.find((entry) => entry.to === 'bob')!;
    const carols = contexts.find((entry) => entry.to === 'carol')!;
    expect(JSON.parse(bobs.rumor.content)).toEqual({ groupId: result.groupId, name: 'Old club', legacyGroupId: SOURCE });
    expect(JSON.parse(carols.rumor.content)).toEqual({ groupId: result.groupId, name: 'Old club' });
    // The id is in exactly one decrypted rumor (Bob's context); no Welcome or other rumor carries it.
    expect(rumors.filter((entry) => JSON.stringify(entry.rumor).includes(SOURCE)).map((entry) => `${entry.to}:${entry.rumor.kind}`)).toEqual(['bob:21064']);
    // And nothing on the relay shows it in the clear: no 445, no gift wrap envelope, no other event.
    const onRelay = relay.storedEvents.filter((event: NostrEvent) => JSON.stringify(event).toLowerCase().includes(SOURCE) || JSON.stringify(event).includes('legacyGroupId'));
    expect(onRelay).toEqual([]);
    // Exact allow-list of everything published: group commits (445), gift wraps (1059), and the key packages (30443) and
    // relay lists (10050/10002) the accounts publish themselves. No kind 0 (profile), and no unwrapped 21064.
    const kinds = new Set(relay.storedEvents.map((event) => event.kind));
    expect([...kinds].filter((kind) => ![445, 1059, 30443, 10050, 10002].includes(kind))).toEqual([]);
    expect(kinds.has(0)).toBe(false);
    expect(kinds.has(21064)).toBe(false);
    expect(kinds.has(445) && kinds.has(1059)).toBe(true);
    // Key packages are published by the accounts themselves, never by the recreation's group traffic.
    expect(relay.storedEvents.filter((event) => event.kind === 30443).every((event) => [ALICE, BOB, CAROL].includes(event.pubkey))).toBe(true);
    expect(alice.pubkey).toBe(ALICE);
  }, 180_000);
});

describe('AC-REC-6: the former members survive the deprecated row', () => {
  it('a waiting former member invited explicitly after the deprecated group was deleted still gets legacyGroupId; a new member does not', async () => {
    const r1 = new FakeRelay();
    const r2 = new FakeRelay();
    const url1 = await r1.start();
    const url2 = await r2.start();
    relays.push(r1, r2);
    const alice = await startPeer(SECRET.alice, [url1]);
    const carol = await startPeer(SECRET.carol, [url2]); // her key package is not on Alice's relay yet: she waits
    const dan = pub('d4'.repeat(32));
    await saveGroup({ id: SOURCE, name: 'Old club', createdAt: 1, relays: [], accountPubkey: ALICE, deprecated: { reason: 'legacy', at: 1 }, memberPubkeys: [ALICE, CAROL], adminPubkeys: [ALICE] });
    const aliceSession = sessionOf(alice, url1);
    const result = await aliceSession.recreate(SOURCE);
    expect(result.waiting.map((entry) => entry.pubkey)).toEqual([CAROL]);
    expect([...(await loadGroup(result.groupId, ALICE))!.recreatedFromMembers!].sort()).toEqual([ALICE, CAROL].sort());

    // The user deletes the deprecated group; Carol's key package then appears on Alice's relay.
    await deleteGroup(SOURCE, ALICE);
    r1.publish(r2.storedEvents.find((event) => event.kind === 30443 && event.pubkey === CAROL)!);
    expect(await aliceSession.invite(result.groupId, CAROL)).toMatchObject({ outcome: { status: 'delivered' } });
    // Carol listens on relay 2 only (that is why she was waiting): hand her the wraps addressed to her, as her inbox relay would.
    const forward = () => { for (const wrapEvent of r1.storedEvents.filter((event) => event.kind === 1059 && !r2.storedEvents.some((known) => known.id === event.id))) r2.publish(wrapEvent); };
    await expect.poll(async () => { forward(); return (await carol.account.handle.client.invitations.pending()).length; }, { timeout: 20_000 }).toBe(1);

    const rumorsTo = async (name: string) => {
      const found: Rumor[] = [];
      for (const wrapEvent of r1.storedEvents.filter((e) => e.kind === 1059)) {
        try { found.push((await unwrap({ wrap: wrapEvent, recipientSigner: createPrivateKeySigner(SECRET[name as keyof typeof SECRET]) as never })).rumor); } catch { /* not for her */ }
      }
      return found;
    };
    await expect.poll(async () => (await rumorsTo('carol')).filter((rumor) => rumor.kind === 21064).length, { timeout: 20_000 }).toBe(1);
    expect(JSON.parse((await rumorsTo('carol')).find((rumor) => rumor.kind === 21064)!.content)).toEqual({ groupId: result.groupId, name: 'Old club', legacyGroupId: SOURCE });
    // A member who was never in the deprecated group is not in the recorded set: nobody outside it can be told.
    expect((await loadGroup(result.groupId, ALICE))?.recreatedFromMembers).not.toContain(dan);
  }, 120_000);
});

describe('AC-REC-6: a recreated row without recreatedFromMembers still filters by the deprecated row\'s members', () => {
  it('the fallback tells a former member, never a new member', async () => {
    const relay = new FakeRelay();
    const url = await relay.start();
    relays.push(relay);
    const alice = await startPeer(SECRET.alice, [url]);
    const bob = await startPeer(SECRET.bob, [url]);
    const carol = await startPeer(SECRET.carol, [url]);
    await saveGroup({ id: SOURCE, name: 'Old club', createdAt: 1, relays: [], accountPubkey: ALICE, deprecated: { reason: 'legacy', at: 1 }, memberPubkeys: [ALICE, BOB], adminPubkeys: [ALICE] });
    const aliceSession = sessionOf(alice, url);
    const group = await aliceSession.create('Old club');
    // A row from before the former-member set existed: linked to its source, no recreatedFromMembers.
    await updateRecreationFields(group.id, ALICE, () => ({ recreatedFrom: SOURCE }));
    expect((await loadGroup(group.id, ALICE))?.recreatedFromMembers).toBeUndefined();

    expect(await aliceSession.invite(group.id, BOB)).toMatchObject({ outcome: { status: 'delivered' } });
    expect(await aliceSession.invite(group.id, CAROL)).toMatchObject({ outcome: { status: 'delivered' } });
    await expect.poll(async () => (await bob.account.handle.client.invitations.pending()).length + (await carol.account.handle.client.invitations.pending()).length, { timeout: 20_000 }).toBe(2);
    const contextTo = async (name: keyof typeof SECRET) => {
      for (const wrapEvent of relay.storedEvents.filter((e) => e.kind === 1059)) {
        try {
          const { rumor } = await unwrap({ wrap: wrapEvent, recipientSigner: createPrivateKeySigner(SECRET[name]) as never });
          if (rumor.kind === 21064) return JSON.parse(rumor.content) as Record<string, unknown>;
        } catch { /* not for her */ }
      }
      return undefined;
    };
    await expect.poll(async () => !!(await contextTo('bob')) && !!(await contextTo('carol')), { timeout: 20_000 }).toBe(true);
    expect(await contextTo('bob')).toEqual({ groupId: group.id, name: 'Old club', legacyGroupId: SOURCE });
    expect(await contextTo('carol')).toEqual({ groupId: group.id, name: 'Old club' });
  }, 120_000);
});
