/**
 * link-key (cross-admin-admission, S1): the per-link secp256k1 keypair, its `key=<npub>` URL
 * form, and the link-key-signed kind-10050 inbox-relay list that lets a requester address a join
 * request to the LINK instead of one admin.
 *
 * Pure functions plus one injected publish port: this module imports no transport, signer, storage
 * or React. The link private key is held as lowercase hex and goes only into the signing call and
 * the link record. It is never placed in a URL, an error message or a log line.
 *
 * Privacy: the 10050 carries exactly the link relay set as `relay` tags and nothing else. No
 * `client` tag (unlike the account's own list), no content, no name/about/picture, and never a
 * kind-0 for the link key.
 */
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure';
import { npubEncode, decode as decodeNip19 } from 'nostr-tools/nip19';
import { getConversationKey } from 'nostr-tools/nip44';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';
import type { NostrEvent } from '@941design/nostr-events/event';
import { isRelayUrl, MAX_REPLICATED_RELAYS, MAX_REPLICATED_RELAY_URL_LENGTH } from './relayLimits';

/** Name of the invite-URL query parameter carrying the link public key (as npub). */
export const LINK_KEY_URL_PARAM = 'key';

/** NIP-17 inbox-relay-list kind, signed by the link key. */
const LINK_KEY_RELAY_LIST_KIND = 10050;
const NIP09_DELETION_KIND = 5;

const DEFAULT_PUBLISH_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1_000;

/** A freshly generated link keypair. `privateKey` is a secret: never log it or put it in a URL. */
export interface LinkKeyPair {
  /** 64-char lowercase hex secret key. */
  privateKey: string;
  /** 64-char lowercase hex x-only public key. */
  publicKey: string;
  /** `npub1...` form of `publicKey`; the value of the URL `key=` parameter. */
  npub: string;
}

/** Generates a fresh keypair from the platform CSPRNG. Two calls never return the same key. */
export function generateLinkKeyPair(): LinkKeyPair {
  const secret = generateSecretKey();
  const publicKey = getPublicKey(secret);
  return { privateKey: bytesToHex(secret), publicKey, npub: npubEncode(publicKey) };
}

// Any valid scalar works: only the point decoding of the other party's key is being probed.
const PROBE_SECRET = hexToBytes('00'.repeat(31) + '01');

/**
 * Strictly parses a `key=` value: it must be a bech32 `npub1...` (no `nostr:` prefix, no hex, no
 * surrounding whitespace) of a valid secp256k1 x-only point. Returns the lowercase hex public key,
 * or `null` for anything else. Never throws, so a malformed `key=` degrades to the `admin=` path
 * instead of an error. The point check matters: a syntactically valid npub that is not on the curve
 * would otherwise make the gift-wrap encryption throw at send time.
 */
export function parseLinkKeyParam(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('npub1')) return null;
  try {
    const decoded = decodeNip19(value);
    if (decoded.type !== 'npub' || !/^[0-9a-f]{64}$/.test(decoded.data)) return null;
    getConversationKey(PROBE_SECRET, decoded.data);
    return decoded.data;
  } catch {
    return null;
  }
}

/**
 * Normalises a link relay set: each entry trimmed, ws/wss only, bounded by the SAME limits and URL check
 * the receiving co-admin applies (`relayLimits.ts`), de-duplicated on the normalised value, in order.
 * Trailing-slash policy: a bare-origin URL is stored without its trailing "/" (`wss://x/` becomes
 * `wss://x`), so the two spellings are one relay; a URL with a path, query or fragment is kept verbatim.
 * Throws TypeError when the set is empty, over-long, or contains anything unusable.
 */
function normaliseRelays(relays: readonly string[]): string[] {
  if (!Array.isArray(relays) || relays.length === 0) throw new TypeError('link relay set must not be empty');
  const out: string[] = [];
  for (const raw of relays) {
    if (typeof raw !== 'string') throw new TypeError('link relay set must contain only relay URLs');
    const relay = raw.trim();
    if (!isRelayUrl(relay)) {
      throw new TypeError(`link relay set must contain only ws:// or wss:// URLs of at most ${MAX_REPLICATED_RELAY_URL_LENGTH} characters`);
    }
    const url = new URL(relay);
    const bareOrigin = url.pathname === '/' && url.search === '' && url.hash === '';
    const normalised = bareOrigin && relay.endsWith('/') ? relay.slice(0, -1) : relay;
    if (!out.includes(normalised)) out.push(normalised);
  }
  if (out.length > MAX_REPLICATED_RELAYS) throw new TypeError('link relay set is too large');
  return out;
}

function secretBytes(privateKey: string): Uint8Array {
  if (typeof privateKey !== 'string' || !/^[0-9a-f]{64}$/i.test(privateKey)) {
    // The value is deliberately not echoed: it is a secret.
    throw new TypeError('link private key must be 64 hex characters');
  }
  return hexToBytes(privateKey.toLowerCase());
}

/**
 * Builds and signs the link-key kind-10050: tags are exactly one `['relay', url]` per member of the
 * link relay set, content is empty. Pure apart from the optional clock.
 */
export function buildLinkKeyRelayListEvent(params: {
  privateKey: string;
  relays: readonly string[];
  /** Unix seconds; defaults to now. */
  createdAt?: number;
}): NostrEvent {
  const relays = normaliseRelays(params.relays);
  return finalizeEvent(
    {
      kind: LINK_KEY_RELAY_LIST_KIND,
      created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
      tags: relays.map((relay) => ['relay', relay]),
      content: '',
    },
    secretBytes(params.privateKey),
  ) as NostrEvent;
}

/**
 * NIP-09 deletion request for the link-key 10050, signed by the link key. It always names the replaceable
 * coordinate (`10050:<link pubkey>:`), so ANY admin holding the link private key can build it without
 * knowing which event the maker published. When the id of the published 10050 is known (the maker's own
 * record carries it as `relayListEventId`) an `e` tag for it is added too, because relays differ in which
 * of the two forms they honour. A malformed id is ignored rather than thrown on: the `a` tag still stands.
 */
export function buildLinkKeyDeletionEvent(params: { privateKey: string; createdAt?: number; relayListEventId?: string }): NostrEvent {
  const secret = secretBytes(params.privateKey);
  const publicKey = getPublicKey(secret);
  const eventId = typeof params.relayListEventId === 'string' && /^[0-9a-f]{64}$/i.test(params.relayListEventId)
    ? params.relayListEventId.toLowerCase()
    : undefined;
  return finalizeEvent(
    {
      kind: NIP09_DELETION_KIND,
      created_at: params.createdAt ?? Math.floor(Date.now() / 1000),
      tags: [
        ...(eventId ? [['e', eventId]] : []),
        ['a', `${LINK_KEY_RELAY_LIST_KIND}:${publicKey}:`],
        ['k', String(LINK_KEY_RELAY_LIST_KIND)],
      ],
      content: '',
    },
    secret,
  ) as NostrEvent;
}

/**
 * Publish port: shaped like `TransportContract.publish`, so the session transport can be passed in
 * unchanged. Resolves with a per-relay result map; the link counts as published once any relay
 * reports `ok`.
 */
export type LinkKeyPublish = (relays: string[], event: NostrEvent) => Promise<Record<string, { ok: boolean }>>;

/** No relay acknowledged the link-key event after every attempt. Carries no key material. */
export class LinkKeyPublishError extends Error {
  constructor(readonly attempts: number, options?: { cause?: unknown }) {
    super(`link-key event was not acknowledged by any relay after ${attempts} attempt(s)`, options);
    this.name = 'LinkKeyPublishError';
  }
}

interface PublishOptions {
  publish: LinkKeyPublish;
  /** Total tries including the first (default 3). */
  attempts?: number;
  /** Delay before try n+1 is `retryDelayMs * n` (default 1000). */
  retryDelayMs?: number;
  /** Injected so tests need no real timers. */
  sleep?: (ms: number) => Promise<void>;
}

/** Re-sends the SAME signed event until one relay acks; throws `LinkKeyPublishError` otherwise. */
async function publishUntilAcked(
  event: NostrEvent,
  relays: readonly string[],
  { publish, attempts = DEFAULT_PUBLISH_ATTEMPTS, retryDelayMs = DEFAULT_RETRY_DELAY_MS, sleep }: PublishOptions,
): Promise<void> {
  if (typeof publish !== 'function') throw new TypeError('publishLinkKey: required dependency "publish" is missing');
  const wait = sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const total = Math.max(1, Math.floor(attempts));
  let cause: unknown;
  for (let attempt = 1; attempt <= total; attempt++) {
    try {
      const result = await publish([...relays], event);
      if (Object.values(result ?? {}).some((relay) => relay?.ok === true)) return;
    } catch (error) {
      cause = error;
    }
    if (attempt < total) await wait(retryDelayMs * attempt);
  }
  throw new LinkKeyPublishError(total, cause === undefined ? undefined : { cause });
}

/**
 * AC-KEY-2: signs the link-key 10050 and publishes it to the link relay set, retrying the identical
 * event until the first relay acknowledgement. Resolves only after that ack, so a caller that shows
 * the link URL (or announces the link) after this resolves never shows an unreachable link. Rejects
 * with `LinkKeyPublishError` when no relay acks. AC-KEY-5: the one signed event is never re-signed
 * or altered after the first ack; nothing here republishes it.
 */
export async function publishLinkKeyRelayList(
  params: PublishOptions & { privateKey: string; relays: readonly string[]; createdAt?: number },
): Promise<NostrEvent> {
  const relays = normaliseRelays(params.relays);
  const event = buildLinkKeyRelayListEvent({ privateKey: params.privateKey, relays, createdAt: params.createdAt });
  await publishUntilAcked(event, relays, params);
  return event;
}

/**
 * AC-KEY-5: on link deletion the deleting admin publishes a link-key-signed NIP-09 request for the
 * 10050 to the link relay set. Expiry needs no call to this. Rejects with `LinkKeyPublishError` when
 * no relay acks.
 */
export async function publishLinkKeyDeletion(
  params: PublishOptions & { privateKey: string; relays: readonly string[]; createdAt?: number; relayListEventId?: string },
): Promise<NostrEvent> {
  const relays = normaliseRelays(params.relays);
  const event = buildLinkKeyDeletionEvent({ privateKey: params.privateKey, createdAt: params.createdAt, relayListEventId: params.relayListEventId });
  await publishUntilAcked(event, relays, params);
  return event;
}
