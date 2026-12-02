// @vitest-environment node
/**
 * AC-CHAN-1 / AC-CHAN-3 / AC-CHAN-7 against a REAL relay path: real @941design/marmot clients (a sender and two
 * recipient admins) over one FakeRelay, bootstrapped by the app's own `bootstrapAccountClient`. The sender's v1
 * transport hands rumors to the real `extensions.sendInboxRumor`; each recipient's `inboxHandlers.adminChannel` slot
 * (the new app inbox kind 21065) receives exactly its own message. The sender also owns a real group whose `send` is
 * spied, and the relay is checked for MLS group events (kind 445), so "never an MLS application message" is observed
 * both at the group API and on the wire.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import { getPublicKey } from 'nostr-tools/pure';
import type { Rumor } from '@941design/nostr-events/event';
import { bootstrapAccountClient, createClientTransport, type AccountClient } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { ADMIN_MESSAGE_TYPES, MAX_ADMIN_MESSAGE_BYTES, adminMessageByteLength, type AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { createAdminChannelTransportV1 } from '@/src/lib/marmot/linkAdmission/adminChannelTransportV1';
import { createGroupSendSpy } from './helpers/groupSendSpy';
import { SAMPLE_LINK_PRIVATE_KEY, sampleMessages } from './helpers/adminMessages';

const WRAP_KIND = 1059;
const GROUP_EVENT_KIND = 445;
const secret = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const pub = (s: string) => getPublicKey(Uint8Array.from(Buffer.from(s, 'hex')));

const relays: FakeRelay[] = [];
const accounts: AccountClient[] = [];

afterEach(async () => {
  for (const a of accounts.splice(0)) await a.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
});

async function account(url: string, secretHex: string, adminChannel: (rumor: Rumor) => void | Promise<void>) {
  const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
  const result = await bootstrapAccountClient({
    eventSigner: createPrivateKeySigner(secretHex),
    signerKind: 'local',
    relays: [url],
    history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: {
      groupRemoved: () => undefined, inboxDisposition: () => undefined, welcomeDeclined: () => undefined,
      intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined,
    },
    inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: (rumor) => adminChannel(rumor), admissionProof: () => undefined },
    onGroupNotification: () => undefined,
    inboxRelayList: { ensure: async () => undefined },
    clientOptions: { historyTimeoutMs: 2000 },
    seams: {
      isSecureContext: () => true,
      openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }),
      createTransport: (rs) => createClientTransport({ relays: rs }),
    },
  });
  if (result.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(result)}`);
  accounts.push(result.account);
  return result.account;
}

async function start() {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  const [sa, sb, sc] = [secret(0xa1), secret(0xb2), secret(0xc3)];
  const [A, B, C] = [pub(sa), pub(sb), pub(sc)];
  const receivedB: Rumor[] = [];
  const receivedC: Rumor[] = [];
  const alice = await account(url, sa, () => undefined);
  await account(url, sb, (r) => void receivedB.push(r));
  await account(url, sc, (r) => void receivedC.push(r));
  return { relay, alice, A, B, C, receivedB, receivedC };
}

const wrapPTags = (relay: FakeRelay) => relay.storedEvents.filter((e) => e.kind === WRAP_KIND).flatMap((e) => e.tags.filter(([n]) => n === 'p').map(([, v]) => v));

describe('v1 transport over real clients and a FakeRelay', () => {
  it('send reaches each other current admin through the app inbox kind and nobody else; no MLS group traffic', async () => {
    const { relay, alice, A, B, C, receivedB, receivedC } = await start();
    const spy = createGroupSendSpy();
    const group = spy.wrap(await alice.handle.client.groups.create('Admins'));
    const groupEventsAfterCreate = relay.storedEvents.filter((e) => e.kind === GROUP_EVENT_KIND).length;
    const wrapsBefore = wrapPTags(relay).length;

    const channel = createAdminChannelTransportV1({
      inbox: alice.handle.client.extensions,
      ownPubkey: A,
      now: () => Date.now(),
      adminsOf: async () => [A, B, C], // the live source in production is group.admins; the group stays the spied one
    });
    const message = sampleMessages(group.id)['link-created'];
    const result = await channel.send(group.id, message);

    expect(result.outcomes.map((o) => o.status)).toEqual(['delivered', 'delivered']);
    // exactly one gift wrap per recipient admin, none to the sender
    expect(wrapPTags(relay).slice(wrapsBefore).sort()).toEqual([B, C].sort());
    // each recipient's app-inbox handler got its own rumor of the new kind, intact, authored by the sender
    await expectPoll(() => receivedB.length === 1 && receivedC.length === 1);
    for (const rumor of [receivedB[0], receivedC[0]]) {
      expect(rumor.kind).toBe(APP_INBOX_KINDS.adminChannel);
      expect(rumor.pubkey).toBe(A);
      expect(JSON.parse(rumor.content) as AdminMessage).toEqual(message);
    }
    // never an MLS application message: no group.send, no new kind-445 event, no key in cleartext on the relay
    spy.expectNoSends();
    expect(relay.storedEvents.filter((e) => e.kind === GROUP_EVENT_KIND).length).toBe(groupEventsAfterCreate);
    expect(JSON.stringify(relay.storedEvents)).not.toContain(SAMPLE_LINK_PRIVATE_KEY);
    expect(relay.storedEvents.filter((e) => e.kind === 0)).toEqual([]);
  }, 60_000);

  it('sendTo delivers one wrap to one admin and refuses a non-admin without publishing anything', async () => {
    const { relay, alice, A, B, C, receivedB, receivedC } = await start();
    const channel = createAdminChannelTransportV1({ inbox: alice.handle.client.extensions, ownPubkey: A, now: () => Date.now(), adminsOf: async () => [A, B] });
    const wrapsBefore = wrapPTags(relay).length;
    const message = sampleMessages('g-1')['link-handover'];

    expect(await channel.sendTo('g-1', B, message)).toMatchObject({ status: 'sent', outcome: { recipient: B, status: 'delivered' } });
    expect(await channel.sendTo('g-1', C, message)).toEqual({ status: 'refused', reason: 'not-admin' });

    expect(wrapPTags(relay).slice(wrapsBefore)).toEqual([B]);
    await expectPoll(() => receivedB.length === 1);
    expect(JSON.parse(receivedB[0].content)).toEqual(message);
    expect(receivedC).toEqual([]);
  }, 60_000);

  it.each(ADMIN_MESSAGE_TYPES)('a %s message survives the real wrap and unwrap', async (type) => {
    const { alice, A, B, receivedB } = await start();
    const channel = createAdminChannelTransportV1({ inbox: alice.handle.client.extensions, ownPubkey: A, now: () => Date.now(), adminsOf: async () => [A, B] });
    const message = sampleMessages('g-2')[type];
    await channel.sendTo('g-2', B, message);
    await expectPoll(() => receivedB.length === 1);
    expect(JSON.parse(receivedB[0].content)).toEqual(message);
  }, 60_000);
});

describe('MAX_ADMIN_MESSAGE_BYTES is safe through the real double gift wrap', () => {
  const base = { type: 'link-deleted', groupId: 'g-3', nonce: '' } as const;

  it.each([
    ['a plain ASCII message at the bound', () => 'x'.repeat(MAX_ADMIN_MESSAGE_BYTES - adminMessageByteLength(base))],
    // every character is a quote: escaped in the message JSON and again in the rumor content, the worst expansion (2x)
    ['an all-quote message at the bound (worst-case escaping)', () => '"'.repeat(Math.floor((MAX_ADMIN_MESSAGE_BYTES - adminMessageByteLength(base)) / 2))],
  ])('%s is wrapped, relayed and unwrapped intact', async (_name, nonceOf) => {
    const { relay, alice, A, B, receivedB } = await start();
    const channel = createAdminChannelTransportV1({ inbox: alice.handle.client.extensions, ownPubkey: A, now: () => Date.now(), adminsOf: async () => [A, B] });
    const message: AdminMessage = { ...base, nonce: nonceOf() };
    expect(adminMessageByteLength(message)).toBeLessThanOrEqual(MAX_ADMIN_MESSAGE_BYTES);
    expect(adminMessageByteLength(message)).toBeGreaterThan(MAX_ADMIN_MESSAGE_BYTES - 4);

    const result = await channel.sendTo('g-3', B, message);
    expect(result).toEqual({ status: 'sent', outcome: { recipient: B, status: 'delivered' } });
    await expectPoll(() => receivedB.length === 1);
    expect(JSON.parse(receivedB[0].content)).toEqual(message);
    const wraps = relay.storedEvents.filter((e) => e.kind === WRAP_KIND);
    expect(wraps.length).toBeGreaterThan(0);
    // the published wrap fits a 64 KiB relay event, the bound the constant is derived from
    for (const wrap of wraps) expect(new TextEncoder().encode(JSON.stringify(wrap)).length).toBeLessThan(65_536);
  }, 60_000);

  it('a message past the bound is refused by the transport and nothing reaches the relay', async () => {
    const { relay, alice, A, B, receivedB } = await start();
    const channel = createAdminChannelTransportV1({ inbox: alice.handle.client.extensions, ownPubkey: A, now: () => Date.now(), adminsOf: async () => [A, B] });
    const wrapsBefore = wrapPTags(relay).length;
    const message: AdminMessage = { ...base, groupId: 'g-4', nonce: 'x'.repeat(MAX_ADMIN_MESSAGE_BYTES) };
    expect(await channel.sendTo('g-4', B, message)).toEqual({ status: 'sent', outcome: { recipient: B, status: 'failed', reason: 'message-too-large' } });
    expect(wrapPTags(relay).length).toBe(wrapsBefore);
    expect(receivedB).toEqual([]);
  }, 60_000);
});

describe('the library frame, against the real library (the model the in-memory double mirrors)', () => {
  it('a send made inside the recipient\'s adminChannel handler is failed/reentrant; one from a timer after the handler settles is delivered', async () => {
    const relay = new FakeRelay();
    const url = await relay.start();
    relays.push(relay);
    const [sa, sb, sc] = [secret(0xa1), secret(0xb2), secret(0xc3)];
    const [A, B, C] = [pub(sa), pub(sb), pub(sc)];
    const message = sampleMessages('g-frame')['link-sync-request'];
    const receivedC: Rumor[] = [];
    let channelB: ReturnType<typeof createAdminChannelTransportV1> | undefined;
    let insideResult: unknown;
    let detached: Promise<unknown> | undefined;

    const alice = await account(url, sa, () => undefined);
    // B's handler (a) awaits a send to C inside the library frame, and (b) schedules a send from a timer that fires after it settles.
    await account(url, sb, async () => {
      insideResult = await channelB!.sendTo('g-frame', C, message);
      setTimeout(() => {
        detached = channelB!.sendTo('g-frame', C, message);
      }, 0);
    });
    await account(url, sc, (r) => void receivedC.push(r));
    const bAccount = accounts[1];
    channelB = createAdminChannelTransportV1({ inbox: bAccount.handle.client.extensions, ownPubkey: B, now: () => Date.now(), adminsOf: async () => [A, B, C] });
    const channelA = createAdminChannelTransportV1({ inbox: alice.handle.client.extensions, ownPubkey: A, now: () => Date.now(), adminsOf: async () => [A, B, C] });

    expect(await channelA.sendTo('g-frame', B, message)).toMatchObject({ status: 'sent', outcome: { recipient: B, status: 'delivered' } });
    await expectPoll(() => insideResult !== undefined && detached !== undefined);

    // (a) inside the frame: the real library rejects `reentrant`, the transport reports it, nothing reaches C
    expect(insideResult).toEqual({ status: 'sent', outcome: { recipient: C, status: 'failed', reason: 'reentrant' } });
    // (b) detached from the frame: delivered (the timer ran after the handler's frame ended)
    expect(await detached).toEqual({ status: 'sent', outcome: { recipient: C, status: 'delivered' } });
    await expectPoll(() => receivedC.length === 1);
  }, 60_000);
});

async function expectPoll(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  await expect.poll(check, { timeout: timeoutMs }).toBe(true);
}
