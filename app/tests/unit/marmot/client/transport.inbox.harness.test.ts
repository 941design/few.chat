// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createPrivateKeySigner } from '@941design/nostr-events/signer/private-key';
import { generateSecretKey } from 'nostr-tools/pure';
import { createClientTransport, type ClientTransport } from '@/src/lib/marmot/client/transport';

const signer = createPrivateKeySigner(generateSecretKey());
const pubkey = await signer.getPublicKey();
const ownInbox = { kinds: [1059], '#p': [pubkey] };
let relay: FakeRelay;
let url: string;
let client: ClientTransport;

beforeEach(async () => {
  relay = new FakeRelay({ requireAuth: true });
  url = await relay.start();
});
afterEach(async () => {
  client?.closePool();
  await relay.stop();
});

it('authenticates its own inbox but keeps group reads on another socket', async () => {
  const failures = vi.fn();
  client = createClientTransport({ relays: [url], inbox: { pubkey, signer, isActive: () => true, onFailure: failures } });
  const wrap = await signer.signEvent({ kind: 1059, content: '', tags: [['p', pubkey]], created_at: 1 });
  relay.publish(wrap);
  const read = await client.transport.requestWithDeadline([url], ownInbox, { timeoutMs: 1500 });
  expect(read.events.map(event => event.id)).toEqual([wrap.id]);
  expect(relay.receivedAuthEvents).toHaveLength(1);
  const group = await signer.signEvent({ kind: 445, content: '', tags: [['h', 'group']], created_at: 2 });
  relay.publish(group);
  const publicRead = await client.transport.requestWithDeadline([url], { kinds: [445] }, { timeoutMs: 1500 });
  expect(publicRead.events).toEqual([]);
  expect(relay.receivedAuthEvents).toHaveLength(1);
  expect(failures).not.toHaveBeenCalled();
});

it.each(['unapproved hint', 'lost lease'])('withholds the signature for %s', async scenario => {
  const failures = vi.fn();
  const signEvent = vi.fn(signer.signEvent.bind(signer));
  client = createClientTransport({
    relays: scenario === 'unapproved hint' ? ['wss://configured.example'] : [url],
    inbox: { pubkey, signer: { ...signer, signEvent }, isActive: () => scenario !== 'lost lease', onFailure: failures },
  });
  await client.transport.requestWithDeadline([url], ownInbox, { timeoutMs: 1500 });
  expect(signEvent).not.toHaveBeenCalled();
  expect(relay.receivedAuthEvents).toHaveLength(0);
  expect(failures).toHaveBeenCalledWith(url, expect.objectContaining({ message: expect.stringContaining('approved relay') }));
});

it('withholds a pending AUTH when the verified relay list changes during signing', async () => {
  let advertised = [url];
  const failures = vi.fn();
  const signEvent: typeof signer.signEvent = async template => {
    const event = await signer.signEvent(template);
    advertised = ['wss://replacement.example'];
    return event;
  };
  client = createClientTransport({
    relays: [], inbox: {
      pubkey, signer: { ...signer, signEvent }, isActive: () => true,
      resolvedInboxRelays: () => advertised, onFailure: failures,
    },
  });
  await client.transport.requestWithDeadline([url], ownInbox, { timeoutMs: 1500 });
  expect(relay.receivedAuthEvents).toHaveLength(0);
  expect(failures).toHaveBeenCalledWith(url, expect.objectContaining({ message: expect.stringContaining('changed during authentication') }));
});

it('keeps delivering from a healthy relay while another inbox relay is offline', async () => {
  const secondary = new FakeRelay({ requireAuth: true });
  let stopped = false;
  const other = await secondary.start();
  const targets = [url, other];
  client = createClientTransport({ relays: targets, inbox: { pubkey, signer, isActive: () => true } });
  const next = vi.fn();
  const complete = vi.fn();
  const subscription = client.transport.subscription(targets, ownInbox).subscribe({ next, complete });
  try {
    await expect.poll(() => secondary.receivedAuthEvents.length).toBe(1);
    await expect.poll(() => relay.receivedAuthEvents.length).toBe(1);
    await secondary.stop();
    stopped = true;
    const wrap = await signer.signEvent({ kind: 1059, content: 'live', tags: [['p', pubkey]], created_at: 1 });
    relay.publish(wrap);
    await expect.poll(() => next.mock.calls.map(([event]) => event.id)).toContain(wrap.id);
    expect(complete).not.toHaveBeenCalled();
  } finally {
    subscription.unsubscribe();
    if (!stopped) await secondary.stop();
  }
});
