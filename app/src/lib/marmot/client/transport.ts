/**
 * Relay transport for the library client (D1).
 *
 * `createSimplePoolNetwork({pool}).asTransportContract()` over a nostr-tools
 * `SimplePool` owned by (and scoped to) one marmot client. No NDK, no custom
 * verifier (the adapter's `verifyEvents` default stays on). The pool is closed
 * when the client is torn down; the adapter itself never closes a caller-owned
 * pool.
 */
import type { Signer } from '@941design/nostr-events/signer';
import { normalizeURL } from 'nostr-tools/utils';
import type { Filter } from '@941design/nostr-events/event';
import { SimplePool } from 'nostr-tools/pool';
import { createSimplePoolNetwork } from '@941design/nostr-events/transport/simple-pool';
import type { TransportContract } from '@941design/nostr-events/transport/contract';

/**
 * The members of `SimplePool` the simple-pool network adapter actually calls
 * plus `destroy` (lets tests pass a recording pool without casts).
 */
export type ClientPool = Pick<
  SimplePool,
  'publish' | 'subscribeMany' | 'subscribeManyEose' | 'ensureRelay' | 'maxWaitForConnection' | 'close' | 'destroy'
>;

export interface ClientTransport {
  transport: TransportContract;
  pool: ClientPool;
  onPublicRelayRecovered?: (relays: readonly string[], listener: () => void, signal: AbortSignal) => void;
  /** Closes all public and inbox connections. Idempotent. */
  closePool: () => void;
}

class ReconnectingPool extends SimplePool {
  private prepared = new WeakSet<Awaited<ReturnType<SimplePool['ensureRelay']>>>();

  private readonly unavailable = new Set<string>();
  // Let healthy relays continue delivering while the adapter retries a failed peer.
  // When that peer returns, Marmot needs a history pass to recover the offline window.
  readonly recovered = new EventTarget();

  override async ensureRelay(...args: Parameters<SimplePool['ensureRelay']>) {
    let relay: Awaited<ReturnType<SimplePool['ensureRelay']>>;
    const url = normalizeURL(args[0]);
    try {
      relay = await super.ensureRelay(...args);
    } catch (error) {
      this.unavailable.add(url);
      throw error;
    }
    if (this.unavailable.delete(url)) this.recovered.dispatchEvent(new Event(url));
    if (this.prepared.has(relay)) return relay;
    this.prepared.add(relay);
    const onclose = relay.onclose;
    relay.onclose = () => {
      onclose?.();
      this.unavailable.add(url);
    };
    this.prepare(relay);
    return relay;
  }

  protected prepare(_relay: Awaited<ReturnType<SimplePool['ensureRelay']>>) {}
}

/** strfry can send its AUTH challenge after the refusal. */
export class InboxPool extends ReconnectingPool {
  protected override prepare(relay: Awaited<ReturnType<SimplePool['ensureRelay']>>) {
    const authenticate = relay.auth.bind(relay);
    relay.auth = async sign => {
      const deadline = Date.now() + 3000;
      for (;;) {
        if (!relay.connected) throw new Error('Inbox connection closed before authentication');
        try {
          return await authenticate(sign);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "can't perform auth, no challenge was received"
            || !relay.connected || Date.now() >= deadline) throw error;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
    };
  }
}

interface InboxAuthentication {
  pubkey: string;
  signer: Signer;
  isActive: () => boolean;
  /** Current inbox routes from the account's verified NIP-17 list or NIP-65 fallback. */
  resolvedInboxRelays?: () => readonly string[] | undefined;
  onFailure?: (relay: string, error: Error) => void;
}

export function createClientTransport(input: {
  relays: readonly string[];
  inbox?: InboxAuthentication;
  /** Pool seam; defaults to a fresh `new SimplePool()`. */
  createPool?: () => ClientPool;
}): ClientTransport {
  const pool = input.createPool?.() ?? new ReconnectingPool({ enableReconnect: false });
  // The adapter's parameter type is the full SimplePool; it only calls the members in ClientPool.
  const network = createSimplePoolNetwork({ pool: pool as SimplePool, defaultRelays: [...input.relays], autoReconnect: true });
  const publicTransport = network.asTransportContract();
  let closed = false;
  const inbox = input.inbox;
  // A relay can associate everything on an authenticated socket with the account.
  // Keep group traffic and anonymous gift-wrap publishing on the original pool.
  // Reconnects allocate a fresh AbstractRelay; a delayed challenge cannot cross sockets.
  const inboxPool = inbox && new InboxPool({ enableReconnect: false });
  const defaults = new Set(inbox ? input.relays.map(url => normalizeURL(url)) : []);
  const accountIsActive = () => !closed && inbox?.isActive();
  function approvedRelay(url: string): boolean {
    const target = normalizeURL(url);
    if (defaults.has(target)) return true;
    const advertised = inbox?.resolvedInboxRelays?.() ?? [];
    return advertised.some(relay => {
      try { return normalizeURL(relay) === target; } catch { return false; }
    });
  }
  const privateTransport = inbox && inboxPool && createSimplePoolNetwork({
    pool: inboxPool, defaultRelays: [...input.relays], onAuthFailed: inbox.onFailure, autoReconnect: true,
    authSigner: {
      ...inbox.signer,
      async signEvent(template) {
        const url = template.tags.find(([tag]) => tag === 'relay')?.[1];
        if (!accountIsActive() || template.kind !== 22242 || !url || !approvedRelay(url)) {
          throw new Error('Inbox authentication requires an active account and an approved relay');
        }
        const event = await inbox.signer.signEvent(template);
        if (!accountIsActive() || event.pubkey !== inbox.pubkey || !approvedRelay(url)) {
          throw new Error('Inbox account or relay changed during authentication');
        }
        return event;
      },
    },
  }).asTransportContract();
  function forRead(filters: Filter | Filter[]) {
    const ownInbox = (filter: Filter) => filter.kinds?.length === 1 && filter.kinds[0] === 1059
      && filter['#p']?.length === 1 && filter['#p'][0] === inbox?.pubkey;
    const reads = Array.isArray(filters) ? filters : [filters];
    return privateTransport && reads.length > 0 && reads.every(ownInbox)
      ? privateTransport : publicTransport;
  }
  return {
    transport: {
      publish: publicTransport.publish,
      subscription(relays, filters) {
        const network = forRead(filters);
        const source = network.subscription(relays, filters);
        const reads = Array.isArray(filters) ? filters : [filters];
        const groupHistory = reads.some(filter => filter.kinds?.includes(445));
        const reconnecting = network === privateTransport ? inboxPool : groupHistory && pool;
        if (!(reconnecting instanceof ReconnectingPool)) return source;
        return {
          subscribe(observer) {
            const targets = (relays.length ? relays : input.relays).map(url => normalizeURL(url));
            const listeners = new AbortController();
            const subscription = source.subscribe(observer);
            const unsubscribe = () => {
              listeners.abort();
              subscription.unsubscribe();
            };
            const end = () => { unsubscribe(); observer.complete?.(); };
            for (const target of targets) {
              reconnecting.recovered.addEventListener(target, end, { signal: listeners.signal });
            }
            return { unsubscribe };
          },
        };
      },
      requestWithDeadline: (relays, filters, options) => forRead(filters).requestWithDeadline(relays, filters, options),
    },
    pool,
    onPublicRelayRecovered(relays, listener, signal) {
      if (pool instanceof ReconnectingPool) {
        for (const url of relays) pool.recovered.addEventListener(normalizeURL(url), listener, { signal });
      }
    },
    closePool() {
      if (closed) return;
      closed = true;
      inboxPool?.destroy();
      pool.destroy();
    },
  };
}
