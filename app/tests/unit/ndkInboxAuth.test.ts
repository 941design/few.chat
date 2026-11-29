import { describe, expect, it, vi } from 'vitest';
import { NDKPrivateKeySigner, type NDKFilter, type NDKRelay, type NDKSigner } from '@nostr-dev-kit/ndk';
import { verifyEvent } from 'nostr-tools';
import { createInboxAuthHandler } from '@/src/lib/ndkInboxAuth';

async function harness() {
  const key = NDKPrivateKeySigner.generate();
  const recipient = (await key.user()).pubkey;
  let signer: NDKSigner | undefined = key;
  const url = 'wss://relay.example/';
  const filters = [{ kinds: [4, 1059], '#p': [recipient] }];
  const openSubs = new Map();
  function subscribe(id: string, requested: NDKFilter[] = filters) {
    const sub = { onclosed: vi.fn(), items: new Map([['client', {}]]), executeFilters: requested };
    openSubs.set(id, sub);
    return sub;
  }
  const sent: any[][] = [];
  const emit = vi.fn();
  const relay = { url, emit, connectivity: { openSubs, send: async (wire: string) => { sent.push(JSON.parse(wire)); } } } as unknown as NDKRelay;
  const observe = createInboxAuthHandler(() => signer, input => input === url);
  const receive = (...frame: unknown[]) => observe(JSON.stringify(frame), relay, 'recv');
  const closed = (id: string) => receive('CLOSED', id, 'ERROR: auth-required: inbox');
  const auth = async () => {
    await vi.waitFor(() => expect(sent.some(([cmd]) => cmd === 'AUTH')).toBe(true));
    return sent.filter(([cmd]) => cmd === 'AUTH').at(-1)![1];
  };
  return { key, url, recipient, filters, subscribe, sent, emit, relay, receive, closed, auth, observe,
    useSigner: (next: NDKSigner | undefined) => { signer = next; } };
}

describe('NIP-42 inbox subscription recovery', () => {
  it.each([true, false])('waits for the matching OK and retries active REQs only once, challengeFirst=%s', async first => {
    const h = await harness();
    const history = h.subscribe('history');
    h.subscribe('live');
    h.subscribe('public', [{ kinds: [0], '#p': [h.recipient] }]);
    if (first) h.receive('AUTH', 'challenge');
    h.closed('history');
    h.closed('live');
    h.closed('public');
    if (!first) h.receive('AUTH', 'challenge');
    const event = await h.auth();
    expect(verifyEvent(event)).toBe(true);
    expect(event).toMatchObject({ kind: 22242, pubkey: h.recipient, tags: [['relay', h.url], ['challenge', 'challenge']] });
    h.receive('OK', 'unrelated publish', true, '');
    expect(h.sent).toHaveLength(1);
    history.items.clear();
    h.receive('OK', event.id, true, '');
    h.closed('live');
    expect(h.sent.slice(1)).toEqual([['REQ', 'live', ...h.filters]]);
  });

  it('resumes sent legacy history and incoming calls after authenticating the reader', async () => {
    const h = await harness();
    const outgoing = [{ kinds: [4], authors: [h.recipient], '#p': ['peer'] }];
    const incomingCall: NDKFilter[] = [{ kinds: [21059 as import('@nostr-dev-kit/ndk').NDKKind], '#p': [h.recipient] }];
    h.subscribe('sent', outgoing);
    h.subscribe('call', incomingCall);
    h.subscribe('other', [{ kinds: [1059], authors: [h.recipient], '#p': ['peer'] }]);
    h.closed('sent');
    h.closed('call');
    h.closed('other');
    h.receive('AUTH', 'challenge');
    const event = await h.auth();
    h.receive('OK', event.id, true);
    expect(h.sent.slice(1)).toEqual([['REQ', 'sent', ...outgoing], ['REQ', 'call', ...incomingCall]]);
  });

  it('recovers from a missing AUTH acknowledgment and ignores the expired acknowledgment', async () => {
    vi.useFakeTimers();
    try {
      const h = await harness();
      const first = h.subscribe('history');
      h.closed('history');
      h.receive('AUTH', 'challenge');
      const stale = await h.auth();
      await vi.advanceTimersByTimeAsync(8000);
      expect(first.onclosed).toHaveBeenCalledWith(expect.stringContaining('Timed out'));
      first.items.clear();
      h.subscribe('retry');
      h.closed('retry');
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      h.receive('OK', stale.id, true);
      expect(h.sent).toHaveLength(2);
      h.receive('OK', h.sent[1][1].id, true);
      expect(h.sent[2]).toEqual(['REQ', 'retry', ...h.filters]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('can sign for a later eligible request after cancellation during signing', async () => {
    const h = await harness();
    const old = h.subscribe('old');
    let unblock!: () => void;
    const wait = new Promise<void>(r => { unblock = r; });
    const sign = h.key.sign.bind(h.key);
    const slow = vi.spyOn(h.key, 'sign').mockImplementationOnce(async event => { await wait; return sign(event); });
    h.closed('old');
    h.receive('AUTH', 'challenge');
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    old.items.clear();
    unblock();
    await new Promise(r => setTimeout(r, 10));
    expect(h.sent).toEqual([]);
    h.subscribe('later');
    h.closed('later');
    const event = await h.auth();
    h.receive('OK', event.id, true);
    expect(h.sent.slice(1)).toEqual([['REQ', 'later', ...h.filters]]);
  });

  it('ignores unrelated relays and identities and discards an old socket ACK', async () => {
    const h = await harness();
    h.subscribe('other', [{ kinds: [1059], '#p': ['other-key'] }]);
    h.closed('other');
    h.receive('AUTH', 'challenge');
    await new Promise(r => setTimeout(r, 0));
    expect(h.sent).toEqual([]);
    const other = { ...h.relay, url: 'wss://discovery.example/' } as NDKRelay;
    h.subscribe('inbox');
    for (const frame of [['AUTH', 'challenge'], ['CLOSED', 'inbox', 'auth-required:']]) {
      h.observe(JSON.stringify(frame), other, 'recv');
    }
    expect(h.sent).toEqual([]);
    h.closed('inbox');
    const event = await h.auth();
    h.observe('disconnected', h.relay);
    h.receive('OK', event.id, true);
    expect(h.sent).toHaveLength(1);
  });

  it('uses the newly bound account after a signer switch, ignoring stale ACKs', async () => {
    const h = await harness();
    h.subscribe('old');
    h.closed('old');
    h.receive('AUTH', 'challenge');
    const stale = await h.auth();
    const next = NDKPrivateKeySigner.generate();
    const recipient = (await next.user()).pubkey;
    h.useSigner(next);
    h.receive('OK', stale.id, true);
    h.subscribe('new', [{ kinds: [1059], '#p': [recipient] }]);
    h.closed('new');
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.sent[1][1].pubkey).toBe(recipient);
    h.receive('OK', h.sent[1][1].id, true);
    expect(h.sent[2][1]).toBe('new');
  });

  it('keeps AUTH failure scoped to the refused inbox and authenticates a fresh read on Retry', async () => {
    const h = await harness();
    const inbox = h.subscribe('inbox');
    const elsewhere = h.subscribe('other', [{ kinds: [1059], '#p': ['other-user'] }]);
    h.closed('inbox');
    h.closed('other');
    h.receive('AUTH', 'session');
    const first = await h.auth();
    h.receive('OK', first.id, false, 'missing serviceUrl');
    expect(inbox.onclosed).toHaveBeenCalledWith('auth-failed: missing serviceUrl');
    expect(elsewhere.onclosed).not.toHaveBeenCalled();
    inbox.items.clear();
    h.subscribe('retry');
    h.closed('retry');
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    h.receive('OK', h.sent[1][1].id, true);
    expect(h.sent[2]).toEqual(['REQ', 'retry', ...h.filters]);
  });

  it('surfaces rejection and bounds retries when a relay rotates challenges', async () => {
    const h = await harness();
    h.subscribe('inbox');
    h.closed('inbox');
    h.receive('AUTH', 'challenge1');
    const first = await h.auth();
    h.receive('OK', first.id, false, 'invalid: missing service URL');
    expect(h.emit).toHaveBeenCalledWith('auth:failed', new Error('invalid: missing service URL'));
    h.closed('inbox');
    h.receive('AUTH', 'challenge2');
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    h.receive('AUTH', 'challenge3');
    await vi.waitFor(() => expect(h.emit).toHaveBeenCalledWith('auth:failed', new Error('Relay repeatedly challenged the inbox request')));
    h.receive('OK', h.sent[1][1].id, true);
    expect(h.sent).toHaveLength(2);
  });
});
