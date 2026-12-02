/**
 * Test helpers of the link-key receive path: hand-built NIP-59 wraps addressed to a link key (with a controllable
 * `created_at`, which NIP-59 randomizes), the tampered variants AC-SEC-6 rejects, and an in-memory relay-shaped fake
 * transport that serves backfill pages exactly like a capped relay (newest first, at most `cap` events per query).
 */
import type { Filter, NostrEvent } from '@941design/nostr-events/event';
import type { Signer } from '@941design/nostr-events/signer';
import type { Observer } from '@941design/nostr-events/transport';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { createRumor, createSeal } from 'nostr-tools/nip59';
import * as nip44 from 'nostr-tools/nip44';
import { bytesToHex } from 'nostr-tools/utils';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import type { LinkKeyTransport } from '@/src/lib/marmot/linkAdmission/linkKeyTransport';

export const JOIN_REQUEST = APP_INBOX_KINDS.joinRequest;

export interface WrapOptions {
  linkPubkey: string;
  requesterSecret?: Uint8Array;
  nonce: string;
  requesterName?: string;
  /** Rumor kind; default the join request. */
  kind?: number;
  /** Wrap `created_at` (Unix s); default now. */
  createdAt?: number;
  /** A tampering applied to the seal before it is wrapped. */
  tamper?: 'seal-signature' | 'seal-pubkey' | 'rumor-id';
}

export interface BuiltWrap {
  wrap: NostrEvent;
  requester: string;
  rumorId: string;
}

export function wrapAround(seal: NostrEvent, linkPubkey: string, createdAt: number): NostrEvent {
  const ephemeral = generateSecretKey();
  return finalizeEvent({
    kind: 1059,
    content: nip44.encrypt(JSON.stringify(seal), nip44.getConversationKey(ephemeral, linkPubkey)),
    created_at: createdAt,
    tags: [['p', linkPubkey]],
  }, ephemeral) as NostrEvent;
}

export function buildWrap(options: WrapOptions): BuiltWrap {
  const requesterSecret = options.requesterSecret ?? generateSecretKey();
  const requester = getPublicKey(requesterSecret);
  const content = JSON.stringify({ type: 'join_request', nonce: options.nonce, name: 'Club', ...(options.requesterName ? { requesterName: options.requesterName } : {}) });
  let rumor = createRumor({ kind: options.kind ?? JOIN_REQUEST, content, tags: [], created_at: Math.floor(Date.now() / 1000) }, requesterSecret);
  let sealSigner = requesterSecret;
  if (options.tamper === 'seal-pubkey') sealSigner = generateSecretKey();
  if (options.tamper === 'rumor-id') rumor = { ...rumor, id: '00'.repeat(32) };
  let seal = createSeal(rumor, sealSigner, options.linkPubkey);
  if (options.tamper === 'seal-signature') seal = { ...seal, sig: (seal.sig[0] === '0' ? '1' : '0') + seal.sig.slice(1) };
  return { wrap: wrapAround(seal, options.linkPubkey, options.createdAt ?? Math.floor(Date.now() / 1000)), requester, rumorId: rumor.id };
}

export interface FakeNet {
  relays: readonly string[];
  authSigner: Signer;
  subscriptions: Array<{ relays: string[]; filters: Filter[] }>;
  requests: Filter[][];
  /** The relay list of every `requestWithDeadline` call, parallel to `requests`. */
  requestRelays: string[][];
  closed: boolean;
  unsubscribed: number;
  /** Delivers an event on every live subscription of this key. */
  emit(event: NostrEvent): void;
  /** Fails the next live subscription callbacks. */
  fail(error: unknown): void;
}

/**
 * A relay-shaped fake: one shared `store`, served newest first and capped at `cap` events per query, per the filter's
 * kinds / `#p` / since / until / limit. Every transport the receive path asks for becomes one `FakeNet`.
 */
export function createFakeNets(options: {
  store?: NostrEvent[];
  cap?: number;
  /** Per-relay stores (and optional per-relay caps): a relay named here serves only its own events, cut at its own cap. */
  relays?: Record<string, { store: NostrEvent[]; cap?: number }>;
  /** A relay that ignores `until` (and so returns its newest page again and again). */
  ignoreUntil?: ReadonlySet<string>;
  /** Awaited inside every `requestWithDeadline`, after the call is recorded (page index per transport): lets a test hold a page in flight. */
  beforeRequest?: (net: FakeNet, index: number) => Promise<void> | void;
  /** False: a new subscription does NOT replay stored events (only live `emit`s and `requestWithDeadline` backfill see the store), so the backfill path is the only way to a request published earlier. Default true. */
  replayOnSubscribe?: boolean;
} = {}) {
  const store = options.store ?? [];
  const cap = options.cap ?? 500;
  const nets: FakeNet[] = [];
  /** What the next requests report (a timed-out or silent page). */
  const behaviour: { timedOut: boolean; silentRelays: string[] } = { timedOut: false, silentRelays: [] };
  const serveFrom = (source: NostrEvent[], relayCap: number, filter: Filter, relay?: string): NostrEvent[] => {
    const matching = source
      .filter((e) => (filter.kinds ? filter.kinds.includes(e.kind) : true))
      .filter((e) => (filter['#p'] ? e.tags.some((t) => t[0] === 'p' && filter['#p']!.includes(t[1])) : true))
      .filter((e) => (filter.since === undefined ? true : e.created_at >= filter.since))
      .filter((e) => (filter.until === undefined || (relay !== undefined && options.ignoreUntil?.has(relay)) ? true : e.created_at <= filter.until))
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
    return matching.slice(0, Math.min(filter.limit ?? relayCap, relayCap));
  };
  /** The events the relays of one call serve, merged (an event on two relays is one event). */
  const serveRelays = (relays: readonly string[], filter: Filter): NostrEvent[] => {
    const merged = new Map<string, NostrEvent>();
    for (const relay of relays) {
      const own = options.relays?.[relay];
      for (const e of own ? serveFrom(own.store, own.cap ?? cap, filter, relay) : serveFrom(store, cap, filter, relay)) merged.set(e.id, e);
    }
    return [...merged.values()];
  };
  const createTransport = (input: { authSigner: Signer; relays: readonly string[] }): LinkKeyTransport => {
    const observers = new Set<Partial<Observer<NostrEvent>>>();
    const net: FakeNet = {
      relays: input.relays, authSigner: input.authSigner, subscriptions: [], requests: [], requestRelays: [], closed: false, unsubscribed: 0,
      emit: (event) => { for (const o of [...observers]) o.next?.(event); },
      fail: (error) => { for (const o of [...observers]) o.error?.(error); },
    };
    nets.push(net);
    return {
      transport: {
        subscription(relays, filters) {
          const list = Array.isArray(filters) ? filters : [filters];
          net.subscriptions.push({ relays, filters: list });
          return {
            subscribe(observer) {
              observers.add(observer);
              // A relay replays what it stores (newest first, capped) on a new REQ, then streams.
              if (options.replayOnSubscribe !== false) queueMicrotask(() => { for (const f of list) for (const e of serveRelays(relays, f)) if (observers.has(observer)) observer.next?.(e); });
              return { unsubscribe: () => { net.unsubscribed += 1; observers.delete(observer); } };
            },
          };
        },
        async requestWithDeadline(relays, filters) {
          const list = Array.isArray(filters) ? filters : [filters];
          net.requests.push(list);
          net.requestRelays.push([...relays]);
          await options.beforeRequest?.(net, net.requests.length - 1);
          return { events: list.flatMap((f) => serveRelays(relays, f)), timedOut: behaviour.timedOut, eosedRelays: relays, silentRelays: [...behaviour.silentRelays] };
        },
      },
      close() { net.closed = true; },
    };
  };
  return { nets, store, createTransport, behaviour };
}

export const secretHex = () => bytesToHex(generateSecretKey());
