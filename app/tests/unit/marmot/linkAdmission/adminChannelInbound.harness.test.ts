// @vitest-environment node
/**
 * S10 against a REAL relay path: real @941design/marmot clients over one FakeRelay, bootstrapped by the app's own
 * `bootstrapAccountClient`. Admin B (and a plain member C, and a stranger D) send admin-channel messages through the
 * app's v1 transport and the real `extensions.sendInboxRumor` (one NIP-59 gift wrap per message); the receiver A's
 * library inbox dispatches them, inside a library frame, to `inboxHandlers.adminChannel`, the REAL inbound handler over
 * the production link, tombstone and parking stores (fake-indexeddb). Only A's roster (its live group state) is an
 * in-memory port. The author the handler authenticates is the rumor author the library delivered after unwrapping.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import { getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { DAY_MS, clearAllInviteLinks, getInviteLink, loadAllInviteLinks } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import type { AdminMessage, WireLinkRecord } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { adminInboundLinkPort, createAdminChannelInbound, type AdminInboundDecision } from '@/src/lib/marmot/linkAdmission/adminChannelInbound';
import { createAdminChannelTransportV1 } from '@/src/lib/marmot/linkAdmission/adminChannelTransportV1';
import { createAccountParkingStore } from '@/src/lib/marmot/linkAdmission/parkingStore';
import { createAccountTombstoneStore } from '@/src/lib/marmot/linkAdmission/tombstoneStore';

const secret = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const pub = (s: string) => getPublicKey(Uint8Array.from(Buffer.from(s, 'hex')));
const [SA, SB, SC, SD] = [secret(0xa1), secret(0xb2), secret(0xc3), secret(0xd4)];
const [A, B, C, D] = [pub(SA), pub(SB), pub(SC), pub(SD)];
const GROUP = 'group-harness-1';
const KEY = 'e1'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');

const relays: FakeRelay[] = [];
const accounts: AccountClient[] = [];

beforeEach(async () => {
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

afterEach(async () => {
  for (const a of accounts.splice(0)) await a.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
});

async function account(url: string, secretHex: string, adminChannel: (rumor: never, ctx: never) => void | Promise<void> = () => undefined) {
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
    inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: adminChannel as never, admissionProof: () => undefined },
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

async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('condition not reached in time');
}

async function start() {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  const roster = { admins: new Set([A, B]), members: new Set([A, B, C]) };
  const decisions: AdminInboundDecision[] = [];
  const tombstones = createAccountTombstoneStore(A);
  const parking = createAccountParkingStore(A);
  const inbound = createAdminChannelInbound({
    ownPubkey: A,
    gates: {
      isGroupAdmin: async (groupId, pubkey) => groupId === GROUP && roster.admins.has(pubkey),
      isGroupMember: async (groupId, pubkey) => groupId === GROUP && roster.members.has(pubkey),
    },
    links: adminInboundLinkPort,
    tombstones,
    parking,
    pending: { consumeMatching: async () => 0 },
    onSyncRequest: () => undefined,
    onRequestForwarded: () => undefined,
    allowed: () => true,
    now: Date.now,
    onDecision: (d) => void decisions.push(d),
  });
  await account(url, SA, inbound.handler as never);
  const channelOf = async (secretHex: string, own: string) => {
    const client = await account(url, secretHex);
    return createAdminChannelTransportV1({ inbox: client.handle.client.extensions, ownPubkey: own, now: Date.now, adminsOf: async () => [A, own] });
  };
  return { relay, roster, decisions, tombstones, parking, inbound, B: await channelOf(SB, B), C: await channelOf(SC, C), D: await channelOf(SD, D) };
}

const wireLink = (n: number, maker = B): WireLinkRecord => ({ nonce: nonce(n), createdAt: Date.now() - 1000, expiresAt: Date.now() - 1000 + DAY_MS, makerPubkey: maker, privateKey: KEY, relays: ['wss://relay.example'] });
const send = async (channel: Awaited<ReturnType<typeof start>>['B'], message: AdminMessage) => {
  const result = await channel.sendTo(GROUP, A, message);
  expect(result).toMatchObject({ status: 'sent', outcome: { status: 'delivered' } });
};

describe('inbound handling over real clients and a FakeRelay', () => {
  it('AC-SEC-1 / AC-SEC-3: an admin\'s link-created arrives through the real inbox and is stored, authored by the unwrapped seal author', async () => {
    const env = await start();
    await send(env.B, { type: 'link-created', groupId: GROUP, link: wireLink(1) });
    await until(async () => (await getInviteLink(nonce(1))) !== undefined);

    expect(await getInviteLink(nonce(1))).toMatchObject({ groupId: GROUP, ownerPubkey: A, makerPubkey: B, privateKey: KEY });
    expect(env.decisions.map((d) => d.outcome)).toEqual(['applied']);
    // the private key never appears in cleartext on the relay
    expect(JSON.stringify(env.relay.storedEvents)).not.toContain(KEY);
  }, 60_000);

  it('AC-SEC-3: a link whose maker is not the real author (a forged maker) is rejected, so admin B cannot plant a link "made by" C', async () => {
    const env = await start();
    await send(env.B, { type: 'link-created', groupId: GROUP, link: wireLink(2, C) });
    await until(() => env.decisions.length === 1);

    expect(env.decisions[0]).toMatchObject({ outcome: 'rejected', reason: 'maker-mismatch' });
    expect(await loadAllInviteLinks()).toEqual([]);
  }, 60_000);

  it('AC-SEC-4 / AC-ADM-7: link-deleted from another admin removes the record and later link-created is ignored', async () => {
    const env = await start();
    await send(env.B, { type: 'link-created', groupId: GROUP, link: wireLink(3) });
    await until(async () => (await getInviteLink(nonce(3))) !== undefined);
    await send(env.B, { type: 'link-deleted', groupId: GROUP, nonce: nonce(3) });
    await until(() => env.decisions.length === 2);
    expect(await getInviteLink(nonce(3))).toBeUndefined();
    expect(await env.tombstones.isDeleted(GROUP, nonce(3))).toBe(true);

    await send(env.B, { type: 'link-created', groupId: GROUP, link: wireLink(3) });
    await until(() => env.decisions.length === 3);
    expect(env.decisions[2]).toMatchObject({ outcome: 'rejected', reason: 'tombstoned' });
    expect(await getInviteLink(nonce(3))).toBeUndefined();
  }, 60_000);

  it('AC-SEC-5 / AC-SEC-9: a member\'s handover is parked, a stranger\'s is dropped, and promotion applies the parked one once', async () => {
    const env = await start();
    const handover: AdminMessage = { type: 'link-handover', groupId: GROUP, links: [wireLink(4, B)], stubs: [], tombstones: [] };
    await send(env.C, handover);
    await send(env.D, handover);
    await until(() => env.decisions.length === 2);

    expect(env.decisions.map((d) => [d.outcome, d.reason]).sort()).toEqual([['dropped', 'not-admin'], ['parked', 'parked']]);
    expect(await getInviteLink(nonce(4))).toBeUndefined();
    expect((await env.parking.listForGroup(GROUP)).map((r) => r.author)).toEqual([C]);

    env.roster.admins.add(C); // C is promoted; the composition root re-evaluates (S12)
    expect(await env.inbound.reevaluateParked(GROUP)).toEqual({ applied: 1, rejected: 0, kept: 0 });
    // the handover sender only needs to be an admin: the link's maker (B) is not the author (C)
    expect(await getInviteLink(nonce(4))).toMatchObject({ groupId: GROUP, makerPubkey: B, ownerPubkey: A });
    expect(await env.inbound.reevaluateParked(GROUP)).toEqual({ applied: 0, rejected: 0, kept: 0 });
  }, 60_000);
});
