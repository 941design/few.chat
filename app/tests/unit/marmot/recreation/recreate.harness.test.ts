// @vitest-environment node
/**
 * AC-REC-2..5 and AC-INV-3/6 end to end over REAL @941design/marmot clients (FakeRelays) and the REAL group session:
 * Alice recreates a deprecated group whose former members are Bob (current key package), Carol (key package not yet
 * on Alice's relays), the legacy account (only the kind-30443 event of the S2 fixture, published by 9eef568), Dan
 * (no key package at all), a blocked peer and herself.
 *
 *  - the new group has the deprecated name, Alice is its admin, the blocked peer and Alice are not pre-selected;
 *  - the link (`recreatedTo` / `recreatedFrom` + waiting list) is durable when the library's first invite call starts;
 *  - only Bob is invited (a normal pending invitation, not auto-accepted); the legacy event never reaches
 *    `group.invite`; Carol, the legacy account and Dan are "waiting for update" and stay so with no retry;
 *  - an explicit invite of Carol after her key package appears re-checks the lookup, invites her and settles her;
 *  - everything the recreation published is kind 445 or 1059.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend, type MarmotGroup } from '@941design/marmot';
import type { NostrEvent } from '@941design/nostr-events/event';
import { getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient, type ClientTransport } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createGroupSessionMembership } from '@/src/lib/marmot/groupSessionMembership';
import { loadGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { createRecreationJournal } from '@/src/lib/marmot/membership/recreationJournal';
import { archiveContact, rememberContact } from '@/src/lib/contacts';
import { installLocalStorage } from '../handlers/realApp';
import { deprecatedGroupView, waitingMembersOf } from '@/src/components/groups/deprecatedGroupView';
import { hexKey, LEGACY_KEY_PACKAGE, resetOverlay } from './recreateHelpers';

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const SECRET = { alice: 'a1'.repeat(32), bob: 'b2'.repeat(32), carol: 'c3'.repeat(32) };
const pub = (hex: string) => getPublicKey(bytes(hex));
const ALICE = pub(SECRET.alice);
const BOB = pub(SECRET.bob);
const CAROL = pub(SECRET.carol);
const LEGACY = LEGACY_KEY_PACKAGE.pubkey;
const DAN = hexKey(0xd4);
const BLOCKED = hexKey(0xb1);
const SOURCE = 'deadbeef'.repeat(8);

const relays: FakeRelay[] = [];
const peers: Peer[] = [];

interface Peer { account: AccountClient; pubkey: string; transport: ClientTransport }

async function startRelay() {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  return { relay, url };
}

async function startPeer(secretHex: string, defaults: string[], backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 })): Promise<Peer> {
  let transport: ClientTransport | undefined;
  const result = await bootstrapAccountClient({
    eventSigner: createPrivateKeySigner(secretHex), signerKind: 'local', relays: defaults,
    history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: { groupRemoved: () => undefined, inboxDisposition: () => undefined, welcomeDeclined: () => undefined, intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined },
    inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof: () => undefined },
    onGroupNotification: () => undefined, inboxRelayList: { ensure: async () => undefined }, clientOptions: { historyTimeoutMs: 2000 },
    seams: { isSecureContext: () => true, openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }), createTransport: (rs) => (transport = createClientTransport({ relays: rs })) },
  });
  if (result.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(result)}`);
  const peer = { account: result.account, pubkey: pub(secretHex), transport: transport! };
  peers.push(peer);
  return peer;
}

beforeEach(async () => {
  installLocalStorage();
  await resetOverlay();
});
afterEach(async () => {
  for (const p of peers.splice(0)) await p.account.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
  vi.unstubAllGlobals();
});

/** The library's invite calls, each with the durable link state at the moment the call starts. */
function spyOnInvites(client: AccountClient['handle']['client'], observed: { events: NostrEvent[]; linked: boolean }[]) {
  const wrap = (group: MarmotGroup | null | undefined) => group && new Proxy(group, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'invite') {
        return async (events: NostrEvent[], ...rest: unknown[]) => {
          const [source, fresh] = [await loadGroup(SOURCE, ALICE), await loadGroup(target.id, ALICE)];
          observed.push({ events: [...events], linked: source?.recreatedTo === target.id && fresh?.recreatedFrom === SOURCE && Array.isArray(fresh?.waitingMemberPubkeys) });
          return (value as (...a: unknown[]) => unknown).call(target, events, ...rest);
        };
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  const groups = new Proxy(client.groups, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'get') return async (id: string) => wrap(await target.get(id));
      if (prop === 'create') return async (...args: Parameters<typeof target.create>) => wrap(await target.create(...args));
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'groups') return groups;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

describe('recreating a deprecated group over real clients', () => {
  it.each(['restart', 'retry'] as const)('resumes the successor from durable library create when the first overlay write is interrupted (%s)', async (mode) => {
    const relay = await startRelay();
    const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
    const alice = await startPeer(SECRET.alice, [relay.url], backend);
    await saveGroup({
      id: SOURCE, name: 'Old club', createdAt: 1, relays: [], accountPubkey: ALICE,
      deprecated: { reason: 'legacy', at: 1 }, memberPubkeys: [ALICE], adminPubkeys: [ALICE],
    });
    const unrelated = await alice.account.handle.client.groups.create('Old club');
    const client = alice.account.handle.client;
    let committed!: (group: MarmotGroup) => void;
    let release!: () => void;
    const durable = new Promise<MarmotGroup>((resolve) => { committed = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    let pause = true;
    const groups = new Proxy(client.groups, {
      get(target, prop, receiver) {
        if (prop !== 'create') return Reflect.get(target, prop, receiver);
        return async (...args: Parameters<typeof target.create>) => {
          const created = await target.create(...args);
          if (pause) {
            pause = false;
            committed(created);
            await held;
            if (mode === 'retry') throw new Error('library stopped after committing creation');
          }
          return created;
        };
      },
    });
    const interruptedClient = new Proxy(client, {
      get(target, prop, receiver) { return prop === 'groups' ? groups : Reflect.get(target, prop, receiver); },
    });
    const sessionFor = (peer: Peer, library = peer.account.handle.client) => createGroupSessionMembership({
      handle: { ...peer.account.handle, client: library }, transport: peer.transport.transport, defaultRelays: [relay.url],
      recreationJournal: createRecreationJournal(peer.account.stores.groupFactory),
      history: { purge: async () => undefined }, sender: { sendGroupRumor: async () => undefined, forgetGroup: () => undefined } as never,
      attachGroup: peer.account.attachGroup, onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(),
      onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
    });
    const stopped = sessionFor(alice, interruptedClient);
    const creating = stopped.recreate(SOURCE).catch((error: unknown) => error);
    const successor = await durable;
    const successorId = successor.id;
    const unrelatedId = unrelated.id;
    expect(await loadGroup(successorId, ALICE)).toBeUndefined();
    if (mode === 'restart') {
      await stopped.dispose();
      await alice.account.teardown();
    }
    release();
    expect(await creating).toBeInstanceOf(Error);

    const reopened = mode === 'restart' ? await startPeer(SECRET.alice, [relay.url], backend) : alice;
    const recovered = mode === 'restart' ? sessionFor(reopened) : stopped;
    try {
      if (mode === 'restart') await recovered.syncListed(reopened.account.groups);
      if (mode === 'retry') await expect(recovered.recreate(SOURCE)).resolves.toMatchObject({ groupId: successorId, resumed: true });
      expect(await loadGroup(successorId, ALICE)).toMatchObject({ name: 'Old club', recreatedFrom: SOURCE });
      expect((await loadGroup(unrelatedId, ALICE))?.recreatedFrom).toBeUndefined();
      if (mode === 'restart') await expect(recovered.recreate(SOURCE)).resolves.toMatchObject({ groupId: successorId, resumed: true });
      expect(await loadGroup(SOURCE, ALICE)).toMatchObject({ recreatedTo: successorId });
      expect((await reopened.account.handle.client.groups.list()).map(({ id }) => id).sort()).toEqual([successorId, unrelatedId].sort());
    } finally {
      await recovered.dispose();
    }
  }, 20_000);

  it('invites the one member with a current key package, parks the others as waiting, and re-checks on an explicit invite', async () => {
    const r1 = await startRelay();
    const r2 = await startRelay();
    const alice = await startPeer(SECRET.alice, [r1.url]);
    const bob = await startPeer(SECRET.bob, [r1.url]);
    const carol = await startPeer(SECRET.carol, [r2.url]); // her key package lives on relay 2 only: Alice cannot see it yet
    // The legacy account's only key package is the one the deployed legacy build published.
    r1.relay.publish(LEGACY_KEY_PACKAGE);
    expect(r1.relay.storedEvents.some((e) => e.id === LEGACY_KEY_PACKAGE.id)).toBe(true);

    rememberContact(BLOCKED, '2021-01-01T00:00:00.000Z');
    archiveContact(BLOCKED);
    await saveGroup({
      id: SOURCE, name: 'Old club', createdAt: 1, relays: [], accountPubkey: ALICE, deprecated: { reason: 'legacy', at: 1 },
      memberPubkeys: [ALICE, BOB, CAROL, LEGACY, DAN, BLOCKED], adminPubkeys: [ALICE],
    });

    const observed: { events: NostrEvent[]; linked: boolean }[] = [];
    const jobs = createJobQueue();
    const onGroupsChanged = vi.fn();
    const handle = { ...alice.account.handle, client: spyOnInvites(alice.account.handle.client, observed), enqueue: jobs.enqueue };
    const session = createGroupSessionMembership({
      handle, transport: alice.transport.transport, defaultRelays: [r1.url], history: { purge: async () => undefined },
      recreationJournal: createRecreationJournal(alice.account.stores.groupFactory),
      sender: { sendGroupRumor: async () => undefined, forgetGroup: () => undefined } as never,
      attachGroup: (group) => alice.account.attachGroup(group), onGroupsChanged, onInvitationsChanged: () => undefined,
      onJoinRequestsChanged: () => undefined, onLeaveFailed: () => undefined, onLastAdminBlocked: () => undefined, onError: (e) => { throw e; },
    });

    const before = r1.relay.storedEvents.length;
    const result = await session.recreate(SOURCE);
    const successor = await alice.account.handle.client.groups.get(result.groupId);
    expect(successor?.protocolProfile).toBe('current');
    expect(successor?.requiresAccountDevices).toBe(true);

    // AC-REC-2: name, admin, pre-selection.
    const fresh = (await loadGroup(result.groupId, ALICE))!;
    expect(fresh.name).toBe('Old club');
    expect(fresh.adminPubkeys).toEqual([ALICE]);
    expect(result.invited).toEqual([BOB]);
    expect(result.waiting.map((entry) => entry.pubkey).sort()).toEqual([CAROL, LEGACY, DAN].sort());
    expect(result.waiting.find((entry) => entry.pubkey === LEGACY)?.reason).toBe('unsupported-format');
    expect(result.waiting.find((entry) => entry.pubkey === DAN)?.reason).toBe('none-found');
    expect([...result.waiting.map((entry) => entry.pubkey), ...result.invited]).not.toContain(BLOCKED);

    // AC-REC-3: both links durable, and durable when the library's first invite call started.
    expect(observed).toHaveLength(1);
    expect(observed[0].linked).toBe(true);
    expect(await loadGroup(SOURCE, ALICE)).toMatchObject({ recreatedTo: result.groupId, deprecated: { reason: 'legacy', at: 1 } });
    expect(fresh.recreatedFrom).toBe(SOURCE);
    expect(deprecatedGroupView((await loadGroup(SOURCE, ALICE))!, ALICE, true, { groupIds: [result.groupId], pendingInvitations: [] })).toMatchObject({ recreate: 'anyway', link: { kind: 'group', groupId: result.groupId } });

    // AC-REC-4/5: one library invite call, with Bob's current key package only; the legacy event never reached it.
    expect(observed[0].events.map((event) => event.pubkey)).toEqual([BOB]);
    expect(observed.flatMap((call) => call.events).some((event) => event.id === LEGACY_KEY_PACKAGE.id)).toBe(false);
    expect([...(await loadGroup(result.groupId, ALICE))!.waitingMemberPubkeys!].sort()).toEqual([CAROL, LEGACY, DAN].sort());
    expect(waitingMembersOf((await loadGroup(result.groupId, ALICE))!).sort()).toEqual([CAROL, LEGACY, DAN].sort());

    // A normal pending invitation for Bob, sponsored by Alice, NOT auto-accepted.
    await expect.poll(async () => (await bob.account.handle.client.invitations.pending()).length, { timeout: 20_000 }).toBe(1);
    const pending = await bob.account.handle.client.invitations.pending();
    expect(pending[0]).toMatchObject({ sponsorAccount: ALICE, groupId: result.groupId });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await bob.account.handle.client.groups.list()).length).toBe(0);

    // AC-INV-3 (publish side): everything published by the recreation is a group commit or a gift wrap.
    // (Bob's own client rotates his key package after joining a Welcome: that is his event, not the recreation's.)
    const published = r1.relay.storedEvents.slice(before).filter((event) => !(event.kind === 30443 && event.pubkey === BOB));
    expect([...new Set(published.map((event) => event.kind))].sort((a, b) => a - b)).toEqual([445, 1059]);
    // The legacy group id (and any recreation field) appears in no unwrapped published event.
    expect(JSON.stringify(published)).not.toContain(SOURCE);

    // No retry: nothing else is invited later. Carol's key package appears on Alice's relay: only an EXPLICIT invite uses it.
    r1.relay.publish(r2.relay.storedEvents.find((event) => event.kind === 30443 && event.pubkey === CAROL)!);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(observed).toHaveLength(1);

    const explicit = await session.invite(result.groupId, CAROL);
    expect(explicit).toMatchObject({ outcome: { status: 'delivered' } });
    expect(observed).toHaveLength(2);
    expect(observed[1].events.map((event) => event.pubkey)).toEqual([CAROL]);
    expect([...(await loadGroup(result.groupId, ALICE))!.waitingMemberPubkeys!].sort()).toEqual([LEGACY, DAN].sort());

    // An explicit invite of the legacy account is re-checked too: still no usable key package, still waiting, still no library call.
    expect(await session.invite(result.groupId, LEGACY)).toMatchObject({ error: 'no usable key package', reason: 'unsupported-format' });
    expect(observed).toHaveLength(2);
    expect([...(await loadGroup(result.groupId, ALICE))!.waitingMemberPubkeys!].sort()).toEqual([LEGACY, DAN].sort());

    // The deprecated group stays deprecated with its history link (AC-REC-9).
    expect((await loadGroup(SOURCE, ALICE))?.deprecated).toEqual({ reason: 'legacy', at: 1 });
    expect(carol.pubkey).toBe(CAROL);
    await session.dispose();
    jobs.dispose();
  }, 180_000);
});
