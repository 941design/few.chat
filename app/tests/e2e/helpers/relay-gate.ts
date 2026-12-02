/**
 * A per-context `routeWebSocket` proxy in front of the isolated strfry relay. One gate sits on one
 * browser context (one peer) and can, independently:
 *
 *  - go OFFLINE / back ONLINE (new sockets are refused, open ones closed): models an admin that is
 *    not connected while a link is created and a request is sent;
 *  - HOLD inbound events of given kinds (relay -> app) until released: an ingestion hold at the
 *    network edge, so a race between two admins can be forced without any production hook;
 *  - ENFORCE NIP-42 for kind-1059 reads (AC-FLOW-6): a `#p`-filtered REQ is answered
 *    `CLOSED auth-required:` until THIS socket has AUTHed as every pubkey it asks for. It is a
 *    stricter, multi-recipient generalisation of authenticated-inbox.ts (account AND link keys).
 *
 * The gate only observes and delays what the app itself publishes and reads; it never injects or
 * signs an event, so every publish still goes through the app (AC-FLOW-7).
 */
import { randomUUID } from 'node:crypto';
import type { BrowserContext, WebSocketRoute } from '@playwright/test';
import { verifyEvent, type Filter } from 'nostr-tools';

export const RELAY_URL = process.env.E2E_RELAY_URL ?? 'ws://localhost:7777';

export interface RelayGateOptions {
  /** Enforce NIP-42 for kind-1059 reads by `#p` (default false). */
  requireAuth?: boolean;
}

export interface RelayGate {
  /** Event ids the app published (client -> relay), by kind, in order, with a monotonic sequence number. */
  readonly published: Array<{ kind: number; id: string; seq: number }>;
  /** Inbound events (relay -> app) withheld by the hold, by kind. */
  readonly heldCount: Map<number, number>;
  /** The same withheld inbound events, with their ids (match against another peer's `published`). */
  readonly held: Array<{ kind: number; id: string }>;
  /** NIP-42 trace (only meaningful with `requireAuth`). */
  readonly auth: {
    /** Protected REQs refused, with the `#p` values they asked for. */
    readonly denied: string[][];
    /** Pubkeys that completed AUTH on some socket of this context. */
    readonly authenticated: Set<string>;
    /** Refused filter sets that were later re-issued on an authenticated socket. */
    retried: number;
    /** Accepted protected REQs per pubkey (an authenticated read actually reached the relay). */
    readonly accepted: Map<string, number>;
  };
  /** Socket attempts refused (or closed) while offline: proof the app tried and was kept off the relay. */
  readonly refusedWhileOffline: { count: number };
  setOnline(online: boolean): void;
  /** Turn NIP-42 enforcement on/off for REQs (and challenges) issued from now on; open subscriptions are unaffected. */
  setRequireAuth(on: boolean): void;
  /** Hold inbound events whose kind is in `kinds` until `release()`. */
  hold(kinds: number[]): void;
  /** Deliver everything held, in arrival order, and stop holding. */
  release(): void;
  /** Number of outbound events of `kind` published so far. */
  publishedCount(kind: number): number;
}

export async function installRelayGate(
  context: BrowserContext,
  options: RelayGateOptions = {},
  relayUrl: string = RELAY_URL,
): Promise<RelayGate> {
  const sockets = new Set<WebSocketRoute>();
  let online = true;
  let requireAuth = options.requireAuth ?? false;
  let holdKinds: Set<number> | null = null;
  let seq = 0;
  const queue: Array<() => void> = [];
  const gate: RelayGate = {
    published: [],
    refusedWhileOffline: { count: 0 },
    heldCount: new Map(),
    held: [],
    auth: { denied: [], authenticated: new Set(), retried: 0, accepted: new Map() },
    setRequireAuth(on) {
      requireAuth = on;
    },
    setOnline(value) {
      online = value;
      if (!value) for (const socket of sockets) socket.close({ code: 1001, reason: 'Relay offline' });
    },
    hold(kinds) {
      holdKinds = new Set(kinds);
    },
    release() {
      holdKinds = null;
      for (const deliver of queue.splice(0)) deliver();
    },
    publishedCount(kind) {
      return gate.published.filter(e => e.kind === kind).length;
    },
  };

  await context.routeWebSocket(url => url.href === new URL(relayUrl).href, client => {
    if (!online) { gate.refusedWhileOffline.count++; client.close({ code: 1001, reason: 'Relay offline' }); return; }
    sockets.add(client);
    const upstream = client.connectToServer();
    client.onClose((code, reason) => { sockets.delete(client); upstream.close({ code, reason }); });

    const challenge = randomUUID();
    // A NIP-42 relay announces its challenge when the socket opens.
    if (requireAuth) client.send(JSON.stringify(['AUTH', challenge]));
    const authedPubkeys = new Set<string>();
    const refused = new Set<string>();

    client.onMessage(raw => {
      const message = raw.toString();
      let frame: unknown[];
      try { frame = JSON.parse(message); } catch { upstream.send(raw); return; }
      const [cmd, first, ...rest] = frame as [string, any, ...Filter[]];

      if (cmd === 'EVENT' && first && typeof first.kind === 'number') {
        gate.published.push({ kind: first.kind, id: first.id, seq: ++seq });
      }

      if (requireAuth && cmd === 'AUTH') {
        const event = first;
        const ok = event?.kind === 22242 && verifyEvent(event)
          && event.tags.some(([t, v]: string[]) => t === 'challenge' && v === challenge)
          && event.tags.some(([t, v]: string[]) => t === 'relay' && new URL(v).href === new URL(relayUrl).href);
        if (ok) { authedPubkeys.add(event.pubkey); gate.auth.authenticated.add(event.pubkey); }
        client.send(JSON.stringify(['OK', event?.id, ok, ok ? '' : 'invalid: auth']));
        return;
      }

      if (requireAuth && cmd === 'REQ') {
        const filters = rest as Filter[];
        const wanted = new Set<string>();
        for (const f of filters) {
          if (f.kinds?.includes(1059) && f['#p']) for (const p of f['#p']) wanted.add(p);
        }
        if (wanted.size > 0) {
          const key = JSON.stringify(filters);
          const missing = [...wanted].filter(p => !authedPubkeys.has(p));
          if (missing.length > 0) {
            gate.auth.denied.push([...wanted]);
            refused.add(key);
            client.send(JSON.stringify(['CLOSED', first, 'auth-required: authenticate as the recipient to read gift wraps']));
            client.send(JSON.stringify(['AUTH', challenge]));
            return;
          }
          if (refused.delete(key)) gate.auth.retried++;
          for (const p of wanted) gate.auth.accepted.set(p, (gate.auth.accepted.get(p) ?? 0) + 1);
        }
      }
      upstream.send(raw);
    });

    upstream.onMessage(raw => {
      const message = raw.toString();
      if (holdKinds) {
        try {
          const [cmd, , event] = JSON.parse(message);
          if (cmd === 'EVENT' && event && holdKinds.has(event.kind)) {
            gate.heldCount.set(event.kind, (gate.heldCount.get(event.kind) ?? 0) + 1);
            gate.held.push({ kind: event.kind, id: event.id });
            queue.push(() => { try { client.send(raw); } catch { /* socket closed meanwhile */ } });
            return;
          }
        } catch { /* not JSON: pass through */ }
      }
      client.send(raw);
    });
    upstream.onClose((code, reason) => { try { client.close({ code, reason }); } catch { /* already closed */ } });
  });

  return gate;
}
