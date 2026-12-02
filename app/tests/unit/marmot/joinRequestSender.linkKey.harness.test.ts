// @vitest-environment node
/**
 * AC-KEY-2 / AC-KEY-3 / AC-KEY-5 against a REAL relay path: a real @941design/marmot client (the requester) over
 * createMemoryStorage() and a FakeRelay, bootstrapped by the app's own bootstrapAccountClient, sends through the
 * app's inbox sender (real `extensions.sendInboxRumor`). The link-key 10050 and its NIP-09 deletion are published
 * through the real client transport (`createClientTransport`), i.e. the same `transport.publish` the session uses.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { parseDmRelayList10050 } from '@941design/nostr-events/parsers';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import { getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createJoinRequestSender } from '@/src/lib/marmot/joinRequestSender';
import { generateLinkKeyPair, publishLinkKeyDeletion, publishLinkKeyRelayList } from '@/src/lib/marmot/linkAdmission/linkKey';
import type { OutboundJoinRequestRecord } from '@/src/lib/marmot/outboundJoinRequests';

const BOB_SECRET = 'b2'.repeat(32);
const ADMIN = getPublicKey(Uint8Array.from(Buffer.from('a1'.repeat(32), 'hex')));
const WRAP_KIND = 1059;
const NONCE = 'nonce-linkkey-1';
const NICKNAME = 'Bobby-Requester-Unique';

const relays: FakeRelay[] = [];
const accounts: AccountClient[] = [];

afterEach(async () => {
  for (const a of accounts.splice(0)) await a.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
});

async function start() {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
  const pubkey = getPublicKey(Uint8Array.from(Buffer.from(BOB_SECRET, 'hex')));
  let transport: ReturnType<typeof createClientTransport> | undefined;
  const result = await bootstrapAccountClient({
    eventSigner: createPrivateKeySigner(BOB_SECRET),
    signerKind: 'local',
    relays: [url],
    history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: {
      groupRemoved: () => undefined, inboxDisposition: () => undefined, welcomeDeclined: () => undefined,
      intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined,
    },
    inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof: () => undefined },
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
  accounts.push(result.account);
  const saved: OutboundJoinRequestRecord[] = [];
  const sender = createJoinRequestSender({
    inbox: result.account.handle.client.extensions,
    ownPubkey: pubkey,
    now: () => Date.now(),
    saveOutbound: async (r) => void saved.push(r),
  });
  return { relay, url, transport: transport!.transport, sender, saved };
}

const wraps = (relay: FakeRelay) => relay.storedEvents.filter((e) => e.kind === WRAP_KIND);
const pTags = (relay: FakeRelay) => wraps(relay).flatMap((e) => e.tags.filter(([n]) => n === 'p').map(([, v]) => v));

describe('link-key 10050 through the real transport (AC-KEY-2, AC-KEY-5)', () => {
  it('lands on the relay signed by the link key, tags exactly the relay set, no profile kind, no secret', async () => {
    const { relay, url, transport } = await start();
    const link = generateLinkKeyPair();
    const event = await publishLinkKeyRelayList({ privateKey: link.privateKey, relays: [url], publish: (rs, e) => transport.publish(rs, e) });

    const stored = relay.storedEvents.filter((e) => e.kind === 10050);
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(event.id);
    expect(stored[0].pubkey).toBe(link.publicKey);
    expect(stored[0].content).toBe('');
    expect(stored[0].tags).toEqual([['relay', url]]);
    expect(parseDmRelayList10050(stored[0]).relay).toEqual([url]);
    expect(relay.storedEvents.filter((e) => e.kind === 0)).toEqual([]);
    expect(JSON.stringify(relay.storedEvents)).not.toContain(link.privateKey);
  });

  it('on link deletion the link-key-signed NIP-09 request reaches the relay', async () => {
    const { relay, url, transport } = await start();
    const link = generateLinkKeyPair();
    const list = await publishLinkKeyRelayList({ privateKey: link.privateKey, relays: [url], publish: (rs, e) => transport.publish(rs, e) });
    const deletion = await publishLinkKeyDeletion({ privateKey: link.privateKey, relays: [url], publish: (rs, e) => transport.publish(rs, e) });

    const request = relay.storedEvents.find((e) => e.kind === 5);
    expect(request?.id).toBe(deletion.id);
    expect(request?.pubkey).toBe(link.publicKey);
    expect(request?.tags).toContainEqual(['a', `10050:${link.publicKey}:`]);
    // the publisher never re-signed or replaced the original list on the way
    expect(list.pubkey).toBe(link.publicKey);
  });
});

describe('requester send over the real library inbox (AC-KEY-3)', () => {
  it('valid key=: ONE gift wrap addressed to the link key, none to admin=; the record stores the link key', async () => {
    const { relay, url, transport, sender, saved } = await start();
    const link = generateLinkKeyPair();
    await publishLinkKeyRelayList({ privateKey: link.privateKey, relays: [url], publish: (rs, e) => transport.publish(rs, e) });
    const before = wraps(relay).length;

    await sender.send({ adminPubkeyHex: ADMIN, nonce: NONCE, groupName: 'Club', requesterName: NICKNAME, linkKey: link.npub });

    expect(wraps(relay)).toHaveLength(before + 1);
    expect(pTags(relay)).toEqual([link.publicKey]);
    expect(pTags(relay)).not.toContain(ADMIN);
    expect(saved).toMatchObject([{ nonce: NONCE, adminPubkeyHex: ADMIN, linkPubkey: link.publicKey }]);
    // privacy: no cleartext name or nonce on the relay, no app-kind or profile event at top level
    expect(JSON.stringify(relay.storedEvents)).not.toContain(NICKNAME);
    expect(JSON.stringify(relay.storedEvents)).not.toContain(NONCE);
    expect(relay.storedEvents.filter((e) => e.kind === 0)).toEqual([]);
  }, 60_000);

  it('malformed key=: falls back to admin= without error (the wrap is addressed to the admin)', async () => {
    const { relay, sender, saved } = await start();
    await sender.send({ adminPubkeyHex: ADMIN, nonce: NONCE, groupName: 'Club', requesterName: NICKNAME, linkKey: 'npub1notakey' });
    expect(pTags(relay)).toEqual([ADMIN]);
    expect(saved).toHaveLength(1);
    expect(saved[0]).not.toHaveProperty('linkPubkey');
  }, 60_000);
});
