/**
 * Relay transport of ONE link key (module `link-key-receive`, AC-RECV-1, AC-RECV-2).
 *
 * Modelled on `client/transport.ts`: a nostr-tools `SimplePool` owned by (and scoped to) one connection owner, wrapped by
 * `createSimplePoolNetwork({ pool, authSigner })`. Here the owner is a single link key, so a relay that requires NIP-42
 * for gift-wrap reads authenticates THAT key and nothing else on the pool's sockets. A pool is never shared between two
 * link keys, and never with the account's own client transport: that is the dedicated-connection rule of AC-RECV-2.
 *
 * The AUTH signer answers only a kind-22242 challenge response for a relay of this key's relay set; it signs nothing
 * else, so it cannot be used to publish anything as the link key. Nothing in this module publishes.
 *
 * Secrets: the module receives a `Signer`, never raw key material, and logs nothing.
 */
import type { Signer } from '@941design/nostr-events/signer';
import type { TransportContract } from '@941design/nostr-events/transport/contract';
import { createSimplePoolNetwork } from '@941design/nostr-events/transport/simple-pool';
import type { SimplePool } from 'nostr-tools/pool';
import { normalizeURL } from 'nostr-tools/utils';
import { InboxPool, type ClientPool } from '../client/transport';

const AUTH_KIND = 22242;

/** The read side of one link key's transport, and its teardown. */
export interface LinkKeyTransport {
  transport: Pick<TransportContract, 'subscription' | 'requestWithDeadline'>;
  /** Closes the key's pool and every connection of it. Idempotent. */
  close(): void;
}

export interface LinkKeyTransportInput {
  /** Answers NIP-42 AUTH as the link key. */
  authSigner: Signer;
  /** The link's relay set: the only relays the AUTH signer will answer for. */
  relays: readonly string[];
  /** Pool seam; defaults to a fresh `InboxPool` (strfry may send its AUTH challenge after the refusal). */
  createPool?: () => ClientPool;
}

/** The normalised form of every usable relay url: what the AUTH guard compares a challenge's relay against. */
export function normalizedSet(relays: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const relay of relays) {
    try { out.add(normalizeURL(relay)); } catch { /* an unusable url can never be approved */ }
  }
  return out;
}

/**
 * The AUTH signer's guard: `true` only for a kind-22242 template that names (by its `relay` tag, in any spelling that
 * normalises to the same url) a relay of the link's relay set, on a transport that is still open. Anything else (another
 * kind, no relay tag, a foreign relay, a closed transport) is refused, so the signer can never be used to sign a
 * publishable event as the link key.
 */
export function isAuthTemplateAllowed(template: { kind: number; tags: readonly (readonly string[])[] }, approved: ReadonlySet<string>, closed: boolean): boolean {
  if (closed || template.kind !== AUTH_KIND) return false;
  const relay = template.tags.find(([tag]) => tag === 'relay')?.[1];
  if (!relay) return false;
  let target: string;
  try { target = normalizeURL(relay); } catch { return false; }
  return approved.has(target);
}

export function createLinkKeyTransport(input: LinkKeyTransportInput): LinkKeyTransport {
  const approved = normalizedSet(input.relays);
  const pool = input.createPool?.() ?? new InboxPool({ enableReconnect: false });
  let closed = false;
  const network = createSimplePoolNetwork({
    // The adapter's parameter type is the full SimplePool; it only calls the members in ClientPool.
    pool: pool as SimplePool,
    defaultRelays: [...input.relays],
    autoReconnect: true,
    authSigner: {
      ...input.authSigner,
      async signEvent(template, opts) {
        if (!isAuthTemplateAllowed(template, approved, closed)) {
          throw new Error('Link-key authentication requires an open connection and a relay of the link relay set');
        }
        return input.authSigner.signEvent(template, opts);
      },
    },
  }).asTransportContract();
  return {
    transport: {
      subscription: (relays, filters) => network.subscription(relays, filters),
      requestWithDeadline: (relays, filters, options) => network.requestWithDeadline(relays, filters, options),
    },
    close() {
      if (closed) return;
      closed = true;
      pool.destroy();
    },
  };
}
