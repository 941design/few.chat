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
import { finalizeEvent, getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createJoinRequestSender } from '@/src/lib/marmot/joinRequestSender';
import { buildLinkKeyRelayListEvent, generateLinkKeyPair, publishLinkKeyDeletion, publishLinkKeyRelayList } from '@/src/lib/marmot/linkAdmission/linkKey';
import { MAX_REPLICATED_RELAYS } from '@/src/lib/marmot/linkAdmission/relayLimits';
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

async function start(configuredRelays: readonly string[] = []) {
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
    configuredRelays: [url, ...configuredRelays],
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

  it.each([false, true])('does not send without a signed link list (hint stalls: %s)', async (suppressEose) => {
    const hint = new FakeRelay({ suppressEose });
    const hintUrl = await hint.start();
    relays.push(hint);
    const { relay, sender, saved } = await start([hintUrl]);
    const link = generateLinkKeyPair();

    await expect(sender.send({
      adminPubkeyHex: ADMIN, nonce: NONCE, groupName: 'Club', linkKey: link.npub,
    })).rejects.toMatchObject({ reason: 'no-inbox-relays' });
    await expect(sender.send({
      adminPubkeyHex: ADMIN, nonce: NONCE, groupName: 'Club', linkKey: link.npub, relayHint: hintUrl,
    })).rejects.toMatchObject({ reason: suppressEose ? 'nip17-timed-out' : 'no-inbox-relays' });
    expect(wraps(relay)).toHaveLength(0);
    expect(wraps(hint)).toHaveLength(0);
    expect(saved).toHaveLength(0);
  }, 60_000);

  it('refuses private invite endpoints and filters them from signed relay lists', async () => {
    const { relay, url, transport, sender, saved } = await start();
    const unconfigured = new FakeRelay();
    const unconfiguredUrl = await unconfigured.start();
    relays.push(unconfigured);
    const link = generateLinkKeyPair();
    const request = { adminPubkeyHex: ADMIN, nonce: NONCE, groupName: 'Club', linkKey: link.npub };

    await expect(sender.send({ ...request, relayHint: unconfiguredUrl }))
      .rejects.toMatchObject({ reason: 'invalid-relay-hint' });
    const list = buildLinkKeyRelayListEvent({ privateKey: link.privateKey, relays: [unconfiguredUrl] });
    await transport.publish([url], list);
    await expect(sender.send(request)).rejects.toMatchObject({ reason: 'no-inbox-relays' });
    await expect(sender.send({ ...request, relayHint: url }))
      .rejects.toMatchObject({ reason: 'no-inbox-relays' });
    expect(wraps(relay)).toHaveLength(0);
    expect(wraps(unconfigured)).toHaveLength(0);
    expect(saved).toHaveLength(0);
  }, 60_000);

  it('refuses more than the maximum number of destinations in a signed relay list', async () => {
    const hint = new FakeRelay();
    const hintUrl = await hint.start();
    relays.push(hint);
    const destinations = Array.from({ length: MAX_REPLICATED_RELAYS + 1 }, (_, index) =>
      new URL(`/relay-${index}`, hintUrl).href);
    const { relay, transport, sender, saved } = await start([hintUrl, ...destinations]);
    const link = generateLinkKeyPair();
    const list = finalizeEvent({
      kind: 10050,
      content: '',
      created_at: Math.floor(Date.now() / 1000),
      tags: destinations.map(url => ['relay', url]),
    }, Buffer.from(link.privateKey, 'hex'));
    await transport.publish([hintUrl], list);

    await expect(sender.send({
      adminPubkeyHex: ADMIN, nonce: NONCE, groupName: 'Club', linkKey: link.npub, relayHint: hintUrl,
    })).rejects.toMatchObject({ reason: 'no-inbox-relays' });
    expect(wraps(relay)).toHaveLength(0);
    expect(wraps(hint)).toHaveLength(0);
    expect(saved).toHaveLength(0);
  }, 60_000);
});
