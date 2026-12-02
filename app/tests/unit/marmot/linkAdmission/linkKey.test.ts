// @vitest-environment node
/**
 * S1 link-key module (AC-KEY-1, AC-KEY-2, AC-KEY-3 parse side, AC-KEY-5).
 * Pure functions plus the injected publish port: no relay is mocked at a call site the SUT does not own;
 * the port is the module's own seam. The real-relay path is covered in
 * joinRequestSender.linkKey.harness.test.ts.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { npubEncode, nsecEncode, nprofileEncode } from 'nostr-tools/nip19';
import { bytesToHex } from 'nostr-tools/utils';
import { parseDmRelayList10050 } from '@941design/nostr-events/parsers';
import type { NostrEvent } from '@941design/nostr-events/event';
import {
  LinkKeyPublishError,
  buildLinkKeyDeletionEvent,
  buildLinkKeyRelayListEvent,
  generateLinkKeyPair,
  parseLinkKeyParam,
  publishLinkKeyDeletion,
  publishLinkKeyRelayList,
  type LinkKeyPublish,
} from '@/src/lib/marmot/linkAdmission/linkKey';

const RELAYS = ['wss://r1.example', 'wss://r2.example/inbox'];
const noSleep = async () => undefined;

/** A publish port that records every call and answers with the scripted per-attempt results. */
function port(script: Array<'ack' | 'nack' | 'throw'>) {
  const calls: Array<{ relays: string[]; event: NostrEvent }> = [];
  const publish: LinkKeyPublish = async (relays, event) => {
    const step = script[Math.min(calls.length, script.length - 1)];
    calls.push({ relays, event });
    if (step === 'throw') throw new Error('socket closed');
    return Object.fromEntries(relays.map((r, i) => [r, { ok: step === 'ack' && i === 0 }]));
  };
  return { publish, calls };
}

describe('AC-KEY-1: keypair per link', () => {
  it('exposes privateKey (hex), publicKey (lowercase hex) and npub, all consistent', () => {
    const pair = generateLinkKeyPair();
    expect(pair.privateKey).toMatch(/^[0-9a-f]{64}$/);
    expect(pair.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(getPublicKey(Uint8Array.from(Buffer.from(pair.privateKey, 'hex')))).toBe(pair.publicKey);
    expect(pair.npub).toBe(npubEncode(pair.publicKey));
    expect(parseLinkKeyParam(pair.npub)).toBe(pair.publicKey);
  });

  it('two links generated back to back have different keys (property over many draws)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 25 }), (n) => {
        const pairs = Array.from({ length: n }, generateLinkKeyPair);
        expect(new Set(pairs.map((p) => p.publicKey)).size).toBe(n);
        expect(new Set(pairs.map((p) => p.privateKey)).size).toBe(n);
      }),
      { numRuns: 20 },
    );
  });
});

describe('AC-KEY-3 (parse side): key= is parsed strictly and never throws', () => {
  const valid = generateLinkKeyPair();

  it('accepts exactly a bech32 npub and returns its lowercase hex', () => {
    expect(parseLinkKeyParam(valid.npub)).toBe(valid.publicKey);
  });

  it.each([
    ['empty string', ''],
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an array', [generateLinkKeyPair().npub]],
    ['hex pubkey', valid.publicKey],
    ['nostr: prefixed npub', `nostr:${valid.npub}`],
    ['npub with surrounding space', ` ${valid.npub} `],
    ['uppercase npub', valid.npub.toUpperCase()],
    ['truncated npub', valid.npub.slice(0, -4)],
    ['npub with a flipped checksum char', valid.npub.slice(0, -1) + (valid.npub.endsWith('q') ? 'p' : 'q')],
    ['an nsec', nsecEncode(generateSecretKey())],
    ['an nprofile', nprofileEncode({ pubkey: valid.publicKey, relays: [] })],
    ['garbage', 'npub1not-a-key'],
  ])('rejects %s', (_label, value) => {
    expect(parseLinkKeyParam(value)).toBeNull();
  });

  it('rejects a well-formed npub whose key is not a point on the curve (would crash gift-wrap encryption)', () => {
    // x = 5 has no y on secp256k1 (5^3 + 7 is a non-residue); all-ones also is not a valid x coordinate
    expect(parseLinkKeyParam(npubEncode('00'.repeat(31) + '05'))).toBeNull();
    expect(parseLinkKeyParam(npubEncode('ff'.repeat(32)))).toBeNull();
  });

  it('never throws for arbitrary input', () => {
    fc.assert(fc.property(fc.anything(), (value) => {
      const out = parseLinkKeyParam(value);
      expect(out === null || /^[0-9a-f]{64}$/.test(out)).toBe(true);
    }));
    fc.assert(fc.property(fc.string(), (value) => {
      expect(() => parseLinkKeyParam(value)).not.toThrow();
    }));
  });

  it('every generated link key round-trips through its URL form', () => {
    fc.assert(fc.property(fc.constant(null), () => {
      const pair = generateLinkKeyPair();
      expect(parseLinkKeyParam(pair.npub)).toBe(pair.publicKey);
    }), { numRuns: 25 });
  });
});

describe('AC-KEY-2: the link-key kind-10050', () => {
  const pair = generateLinkKeyPair();

  it('is signed by the link key; tags are exactly one relay tag per relay; content is empty', () => {
    const event = buildLinkKeyRelayListEvent({ privateKey: pair.privateKey, relays: RELAYS, createdAt: 1_700_000_000 });
    expect(event.kind).toBe(10050);
    expect(event.pubkey).toBe(pair.publicKey);
    expect(event.content).toBe('');
    expect(event.tags).toEqual([['relay', RELAYS[0]], ['relay', RELAYS[1]]]);
    expect(event.created_at).toBe(1_700_000_000);
    expect(verifyEvent(event)).toBe(true);
  });

  it('is read by the library parser as exactly the relay set (the format a requester resolves)', () => {
    const event = buildLinkKeyRelayListEvent({ privateKey: pair.privateKey, relays: RELAYS });
    expect(parseDmRelayList10050(event).relay).toEqual(RELAYS);
  });

  it('carries no client tag, no name/about/picture and no secret (privacy)', () => {
    const event = buildLinkKeyRelayListEvent({ privateKey: pair.privateKey, relays: RELAYS });
    const text = JSON.stringify(event);
    expect(event.tags.every(([name]) => name === 'relay')).toBe(true);
    expect(event.kind).not.toBe(0);
    for (const forbidden of ['"name"', '"about"', '"picture"', 'client', pair.privateKey]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it('property: for any relay set the tags are exactly that set, de-duplicated, in order', () => {
    const relayArb = fc.stringMatching(/^[a-z0-9]{1,12}$/).map((host) => `wss://${host}.example`);
    fc.assert(fc.property(fc.array(relayArb, { minLength: 1, maxLength: 8 }), (relays) => {
      const event = buildLinkKeyRelayListEvent({ privateKey: pair.privateKey, relays });
      expect(event.tags).toEqual([...new Set(relays)].map((r) => ['relay', r]));
      expect(event.content).toBe('');
    }), { numRuns: 50 });
  });

  it.each([
    ['an empty set', []],
    ['an http url', ['https://r.example']],
    ['a non-url', ['not a url']],
    ['a ws url without a host', ['ws://']],
    ['a relay URL over 512 characters', [`wss://${'a'.repeat(510)}.example`]],
    ['more than 16 relays', Array.from({ length: 17 }, (_, i) => `wss://r${i}.example`)],
  ])('refuses %s', (_label, relays) => {
    expect(() => buildLinkKeyRelayListEvent({ privateKey: pair.privateKey, relays })).toThrow(TypeError);
  });

  it('trims each relay and treats a bare-origin trailing slash as the same relay (kept without the slash)', () => {
    const event = buildLinkKeyRelayListEvent({
      privateKey: pair.privateKey,
      relays: ['  wss://x.example  ', 'wss://x.example/', 'wss://y.example/', 'wss://z.example/path/'],
    });
    expect(event.tags).toEqual([['relay', 'wss://x.example'], ['relay', 'wss://y.example'], ['relay', 'wss://z.example/path/']]);
  });

  it('a relay of exactly 512 characters is accepted', () => {
    const url = `wss://${'a'.repeat(512 - 'wss://'.length - '.example'.length)}.example`;
    expect(url).toHaveLength(512);
    expect(buildLinkKeyRelayListEvent({ privateKey: pair.privateKey, relays: [url] }).tags).toEqual([['relay', url]]);
  });

  it('a bad private key throws without echoing the value', () => {
    const secretLike = 'zz'.repeat(32);
    try {
      buildLinkKeyRelayListEvent({ privateKey: secretLike, relays: RELAYS });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(secretLike);
    }
  });
});

describe('AC-KEY-2: publish waits for a relay ack, retries the same event, fails visibly otherwise', () => {
  const pair = generateLinkKeyPair();
  const base = { privateKey: pair.privateKey, relays: RELAYS, sleep: noSleep };

  it('resolves after the first ack and publishes to exactly the link relay set', async () => {
    const t = port(['ack']);
    const event = await publishLinkKeyRelayList({ ...base, publish: t.publish });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].relays).toEqual(RELAYS);
    expect(t.calls[0].event).toEqual(event);
  });

  it('no relay acks on any attempt: rejects with LinkKeyPublishError (so no URL is shown, nothing is announced)', async () => {
    const t = port(['nack']);
    const error = await publishLinkKeyRelayList({ ...base, publish: t.publish, attempts: 3 }).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(LinkKeyPublishError);
    expect((error as LinkKeyPublishError).attempts).toBe(3);
    expect(t.calls).toHaveLength(3);
    expect(String((error as Error).message)).not.toContain(pair.privateKey);
  });

  it('a transport that throws counts as a failed attempt; a later ack still resolves', async () => {
    const t = port(['throw', 'nack', 'ack']);
    await expect(publishLinkKeyRelayList({ ...base, publish: t.publish, attempts: 3 })).resolves.toMatchObject({ kind: 10050 });
    expect(t.calls).toHaveLength(3);
  });

  it('a throwing transport on every attempt surfaces its cause on the LinkKeyPublishError', async () => {
    const t = port(['throw']);
    const error = await publishLinkKeyRelayList({ ...base, publish: t.publish, attempts: 2 }).then(() => undefined, (e: unknown) => e) as LinkKeyPublishError;
    expect(error).toBeInstanceOf(LinkKeyPublishError);
    expect((error.cause as Error).message).toBe('socket closed');
  });

  it('retries re-send the IDENTICAL signed event (never a re-signed variant), with growing delays', async () => {
    const t = port(['nack', 'nack', 'ack']);
    const delays: number[] = [];
    await publishLinkKeyRelayList({
      ...base, publish: t.publish, attempts: 3, retryDelayMs: 100, sleep: async (ms) => void delays.push(ms),
    });
    expect(new Set(t.calls.map((c) => c.event.id)).size).toBe(1);
    expect(delays).toEqual([100, 200]);
  });

  it('AC-KEY-5: after the first ack nothing is published again (the list is never changed)', async () => {
    const t = port(['ack']);
    await publishLinkKeyRelayList({ ...base, publish: t.publish, attempts: 5 });
    expect(t.calls).toHaveLength(1);
  });

  it('requires a publish port: there is no no-op default', async () => {
    await expect(publishLinkKeyRelayList({ ...base, publish: undefined as unknown as LinkKeyPublish })).rejects.toThrow(TypeError);
  });
});

describe('AC-KEY-5: deletion request on link deletion', () => {
  const pair = generateLinkKeyPair();

  it('is a link-key-signed NIP-09 kind 5 naming the 10050 coordinate, with no event id needed', () => {
    const event = buildLinkKeyDeletionEvent({ privateKey: pair.privateKey, createdAt: 1_700_000_100 });
    expect(event.kind).toBe(5);
    expect(event.pubkey).toBe(pair.publicKey);
    expect(event.tags).toEqual([['a', `10050:${pair.publicKey}:`], ['k', '10050']]);
    expect(event.content).toBe('');
    expect(verifyEvent(event)).toBe(true);
  });

  it('carries both the e tag and the a coordinate when the 10050 id is known, and only the a tag otherwise', () => {
    const id = 'ab'.repeat(32);
    const withId = buildLinkKeyDeletionEvent({ privateKey: pair.privateKey, createdAt: 7, relayListEventId: id.toUpperCase() });
    expect(withId.tags).toContainEqual(['e', id]);
    expect(withId.tags).toContainEqual(['a', `10050:${pair.publicKey}:`]);
    expect(withId.tags).toContainEqual(['k', '10050']);
    expect(verifyEvent(withId)).toBe(true);
    const without = buildLinkKeyDeletionEvent({ privateKey: pair.privateKey, createdAt: 7 });
    expect(without.tags.some(([name]) => name === 'e')).toBe(false);
    // A malformed id degrades to the a-only form instead of throwing.
    const bad = buildLinkKeyDeletionEvent({ privateKey: pair.privateKey, createdAt: 7, relayListEventId: 'not-hex' });
    expect(bad.tags).toEqual(without.tags);
  });

  it('publishLinkKeyDeletion forwards the 10050 id into the published event', async () => {
    const t = port(['ack']);
    const id = 'cd'.repeat(32);
    await publishLinkKeyDeletion({ privateKey: pair.privateKey, relays: RELAYS, publish: t.publish, sleep: noSleep, relayListEventId: id });
    expect(t.calls[0].event.tags).toContainEqual(['e', id]);
  });

  it('is published to the link relay set and resolves on ack', async () => {
    const t = port(['ack']);
    const event = await publishLinkKeyDeletion({ privateKey: pair.privateKey, relays: RELAYS, publish: t.publish, sleep: noSleep });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].relays).toEqual(RELAYS);
    expect(t.calls[0].event.id).toBe(event.id);
  });

  it('rejects visibly when no relay acks the deletion', async () => {
    const t = port(['nack']);
    await expect(publishLinkKeyDeletion({ privateKey: pair.privateKey, relays: RELAYS, publish: t.publish, attempts: 2, sleep: noSleep }))
      .rejects.toBeInstanceOf(LinkKeyPublishError);
    expect(t.calls).toHaveLength(2);
  });

  it('a deletion built from the key alone matches one built by the maker (any admin holding the key can send it)', () => {
    const a = buildLinkKeyDeletionEvent({ privateKey: pair.privateKey, createdAt: 5 });
    const b = buildLinkKeyDeletionEvent({ privateKey: pair.privateKey.toUpperCase(), createdAt: 5 });
    expect(a.tags).toEqual(b.tags);
    expect(a.pubkey).toBe(b.pubkey);
  });
});

describe('the private key never leaves the module through an event', () => {
  it('no produced event contains the private key bytes in hex', () => {
    const pair = generateLinkKeyPair();
    const events = [
      buildLinkKeyRelayListEvent({ privateKey: pair.privateKey, relays: RELAYS }),
      buildLinkKeyDeletionEvent({ privateKey: pair.privateKey }),
    ];
    for (const event of events) expect(JSON.stringify(event)).not.toContain(pair.privateKey);
    expect(bytesToHex(generateSecretKey())).not.toBe(pair.privateKey);
  });
});
