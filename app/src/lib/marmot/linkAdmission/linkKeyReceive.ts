/**
 * link-key-receive (cross-admin-admission, S3; AC-RECV-1..4, AC-SEC-6, AC-SEC-7, AC-PRIV-1): the app-owned receive path of
 * the join requests addressed to a LINK key rather than to one admin's account.
 *
 * For every live link a current admin holds, one `LinkKeyConnection` is kept (see `linkKeyTransport.ts`: its own pool, its
 * own NIP-42 identity) on exactly the link record's relay set. It carries
 *   - a live subscription for kind-1059 events p-tagged to the link pubkey. Gift wraps carry randomized timestamps up to two
 *     days in the past, so the live filter's `since` is `createdAt - 2 d` (never "now"), exactly like the backfill's;
 *   - an `until`-paginated backfill over the same window (AC-RECV-3), run PER RELAY: every relay of the set is paged on its
 *     own `until` (relays cut their pages at different timestamps, so one `until` over a merged page would skip the denser
 *     relay's unreturned range). Pages hold up to `BACKFILL_PAGE_LIMIT` events, newest first. The relay's cap is never
 *     inferred from a page's size: a page with a new event asks again at `until = oldest created_at` (inclusive), a
 *     non-empty page with nothing new steps below its oldest second (`until = oldest - 1`), and a relay's walk ends only on
 *     an empty page, once the next `until` falls below `since`, or when `until` stops decreasing (a relay that ignores it).
 * Every wrap goes through ONE serial chain per key: seen-set check, strict unwrap (`unwrapAndOpen`: seal signature,
 * `seal.pubkey === rumor.pubkey`, canonical rumor id; AC-SEC-6), request parse, request-key binding (AC-SEC-7: the key that
 * decrypted the wrap must be the key of the link the request's nonce belongs to), then the hand-off to the shared
 * acceptance core's `acceptViaLinkKey`. The core owns every other rule (nonce known, expiry, tombstones, membership, caps).
 *
 * Seen-set (AC-RECV-4): a wrap is remembered, persistently, once its outcome is terminal (accepted, or rejected for a
 * reason a redelivery cannot change). A transient failure (a storage error, a full pending list) is NOT remembered, so a
 * later backfill retries it. A redelivery of a remembered wrap is skipped before any decryption.
 *
 * Retry of an incomplete read: a LIVE connection that saw a transient outcome, a request that threw, or a backfill page
 * that timed out / came from a silent relay is marked, and re-backfills its window after `RETRY_BACKFILL_BASE_MS` (60 s,
 * doubling per attempt up to `RETRY_BACKFILL_MAX_MS`, 15 min) until the key stops at its expiry. A queued key needs no
 * mark: the rotation walks it again every few minutes and its wraps are not remembered either.
 *
 * Lifecycle: `hooks` registered with the link-admission service start a key on `added`, stop it (and drop its seen-set) on
 * `removed`, stop a group's keys on the own demotion and (re)start them on a promotion, and start every held link at session
 * start. `start` / `stop` / `stopAll` are the API for S5 (handover and sync). At most `maxConcurrent`
 * (`MAX_CONCURRENT_LINK_CONNECTIONS`) LIVE connections are open at once: each is a pool with its own sockets, and an admin
 * only ever holds the live links of its groups (a link lives 24 h). A start beyond the bound waits in a queue ordered by
 * `expiresAt` (the soonest-expiring key gets the next free slot) and is NOT starved meanwhile: every
 * `ROTATION_INTERVAL_MS` (3 min) up to `ROTATION_BATCH` (2) queued keys get a backfill-only rotation (open a pool, backfill
 * from `createdAt - 2 d`, process every wrap through the same chain / seen-set / lease checks, close). A queued link's
 * requests therefore arrive with bounded delay (a queue of Q keys is walked in ceil(Q / 2) intervals, least recently
 * rotated first) instead of live. A rotation never overlaps a live connection of the same key (a start ends it first).
 *
 * Lease: nothing here opens a connection or processes a wrap unless `allowed()` (the session's "not disposed and lease
 * held"). A wrap that arrives after the lease is lost is not processed and not remembered, and closes every connection.
 *
 * Secrets (D-S1V): the private key is read ONLY from the link record (`links.get`), per use, and goes only into the key's
 * signer and `unwrapAndOpen`. It is never logged, put in an error, or stored here. Nothing in this module publishes:
 * no kind-0, no profile field, no event of any kind (AC-PRIV-1). Failures are reported as sanitized reason codes; the
 * decision stream carries a wrap id and a reason code, never a payload.
 */
import type { Filter, NostrEvent } from '@941design/nostr-events/event';
import type { Signer } from '@941design/nostr-events/signer';
import { createPrivateKeySigner } from '@941design/nostr-events/signer/private-key';
import type { Unsubscribable } from '@941design/nostr-events/transport';
import { getPublicKey } from 'nostr-tools/pure';
import { hexToBytes } from 'nostr-tools/utils';
import { unwrapAndOpen } from '@/src/lib/directMessages';
import { isExpired, type InviteLink } from '../inviteLinkStorage';
import { JOIN_REQUEST_KIND, parseJoinRequestContent, type AcceptRequestResult } from '../joinRequestHandler';
import type { LinkAdmissionHooks } from './linkAdmissionService';
import type { LinkKeySeenStore } from './linkKeySeenIdbPort';
import type { LinkKeyTransport } from './linkKeyTransport';

/** Upper bound of simultaneously open link-key connections (one pool each); further starts wait for a free slot. */
export const MAX_CONCURRENT_LINK_CONNECTIONS = 16;
/** Gift-wrap timestamps are randomized up to two days into the past (NIP-59), so every read window starts that far back. */
const WINDOW_BEFORE_CREATION_S = 2 * 86_400;
/** Events asked per backfill page (a relay may cap lower; the paging does not depend on a full page). */
export const BACKFILL_PAGE_LIMIT = 500;
/**
 * Safety bound of one backfill: 40 pages of 500 = 20,000 wraps. The read window of a link key is at most 3 days (the 2-day
 * timestamp randomization plus the 24 h life of the link), and a link collects join requests at human scale (the pending
 * list is capped far below 1,000), so 20,000 leaves a wide margin for legitimate load while bounding the CPU a junk flood
 * (every wrap costs a NIP-44 decrypt attempt) can burn per backfill. A backfill yields to the event loop between pages.
 */
const MAX_BACKFILL_PAGES = 40;
/** Backfill-only rotation of queued keys (beyond the live bound): one tick every 3 minutes, at most 2 keys per tick. */
export const ROTATION_INTERVAL_MS = 3 * 60_000;
const ROTATION_BATCH = 2;
const BACKFILL_TIMEOUT_MS = 15_000;
/** First delay of the re-backfill of a live connection that read incompletely or hit a transient outcome; doubles per attempt. */
export const RETRY_BACKFILL_BASE_MS = 60_000;
const RETRY_BACKFILL_MAX_MS = 15 * 60_000;
const GIFT_WRAP_KIND = 1059;
const HEX64 = /^[0-9a-f]{64}$/;
/** Largest delay a platform timer accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The request the acceptance core's link-key entry takes (it fixes `receivedVia`). */
interface LinkKeyRequestInput {
  /** The join-request rumor id. */
  eventId: string;
  /** The requester as the seal authenticated it (lowercase hex). */
  requester: string;
  nonce: string;
  groupId: string;
  nickname?: string;
}

/** What happened to one wrap. A reason code only, never content. */
type LinkKeyReceiveDecision =
  | 'accepted'
  | `core-rejected:${string}`
  | 'unwrap-failed'
  | 'not-a-join-request'
  | 'malformed'
  | 'nonce-key-mismatch'
  | 'link-gone'
  | 'seen'
  | 'not-allowed'
  | 'error';

/** `started`: a connection was opened; `already`: this nonce is open; `queued`: waiting for a slot; `refused`: not startable. */
type LinkKeyStartOutcome = 'started' | 'already' | 'queued' | 'refused';

export interface LinkKeyReceiveDeps {
  /** The session account (hex). Only links owned by it are started. */
  ownerPubkey: string;
  /** The acceptance core's link-key entry (seam AcceptRequestCore, S11). */
  acceptance: { acceptViaLinkKey(input: LinkKeyRequestInput, linkPubkey: string): Promise<AcceptRequestResult> };
  /** Link store reads. `get` is the ONLY source of a link private key. */
  links: { get(nonce: string): Promise<InviteLink | undefined>; loadAll(): Promise<readonly InviteLink[]> };
  seen: LinkKeySeenStore;
  /** True while the own account is an ACTIVE admin of the group (listed and holding a leaf) in the live session. */
  isActiveAdmin(groupId: string): boolean;
  /** Session-bound: false once the account is cleared, the lease is lost or the session disposed. */
  allowed(): boolean;
  /** One transport per link key (production: `createLinkKeyTransport`): its own pool and AUTH identity. */
  createTransport(input: { authSigner: Signer; relays: readonly string[] }): LinkKeyTransport;
  now(): number;
  /** Receives sanitized errors only (a name / code, never a chain that could carry key material). */
  onError(error: unknown): void;
  /** Diagnostics: one decision per wrap, reason code only. */
  onDecision?(decision: { nonce: string; wrapId: string; decision: LinkKeyReceiveDecision }): void;
  /** Test seams. */
  maxConcurrent?: number;
  backfillTimeoutMs?: number;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
}

interface LinkKeyReceive {
  /** Opens the link's connection (idempotent per nonce). Re-reads the record from the link store. */
  start(link: { nonce: string }): Promise<LinkKeyStartOutcome>;
  /** Closes the link's connection (or drops it from the waiting list). Resolves once its in-flight wraps settled. */
  stop(nonce: string): Promise<void>;
  stopAll(): Promise<void>;
  /** Starts every live link of this account that the session holds a key for. */
  startAll(): Promise<void>;
  /** Starts / stops every link of one group. */
  startGroup(groupId: string): Promise<void>;
  stopGroup(groupId: string): Promise<void>;
  /** Nonces with an open connection. */
  activeNonces(): string[];
  /** Drops the seen-sets whose link expired more than two days ago. */
  pruneSeen(): Promise<number>;
  /** Stops everything; later starts are refused. */
  dispose(): Promise<void>;
  /** The slots the composition root registers with the link-admission service. */
  hooks: Required<Pick<LinkAdmissionHooks, 'onLinksChanged' | 'onAdminsChanged' | 'onOwnDemotion' | 'onSessionStart' | 'onPrune'>>;
}

interface Connection {
  nonce: string;
  groupId: string;
  linkPubkey: string;
  relays: string[];
  expiresAt: number;
  /** Lower bound (Unix s) of every read of this key. */
  since: number;
  net: LinkKeyTransport;
  sub?: Unsubscribable;
  chain: Promise<void>;
  seen: Set<string>;
  queued: Set<string>;
  stopped: boolean;
  expiryTimer?: unknown;
  /** True for a live connection (not a backfill-only rotation): only a live connection re-backfills on its own. */
  live: boolean;
  /** A transient outcome or an incomplete read happened: the window is read again after a delay. */
  needsRetry: boolean;
  retries: number;
  retryTimer?: unknown;
  backfilling?: Promise<void>;
}

/** An error that carries only a reason code (what `sanitized` forwards). */
const reasonError = (code: string): Error => Object.assign(new Error(code), { code });

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createLinkKeyReceive: required dependency "${name}" is missing`);
}

/** Name and code only: an error chain of this path could carry key material or a payload. */
function sanitized(context: string, error: unknown): Error {
  const name = error instanceof Error ? error.name : 'unknown';
  const code = (error as { code?: unknown } | null)?.code;
  return Object.assign(new Error(`link-key-receive ${context}: ${name}`), { code: typeof code === 'string' ? code : undefined });
}

/** The public key of a link private key (hex); `undefined` when the key is not a usable secret. */
function linkPubkeyOf(privateKey: unknown): string | undefined {
  if (typeof privateKey !== 'string' || !HEX64.test(privateKey.toLowerCase())) return undefined;
  try {
    return getPublicKey(hexToBytes(privateKey.toLowerCase()));
  } catch {
    return undefined;
  }
}

const hasPTag = (event: NostrEvent, pubkey: string) => event.tags.some((tag) => tag[0] === 'p' && typeof tag[1] === 'string' && tag[1].toLowerCase() === pubkey);

/** Outcomes of the core that a redelivery could still turn into a row: not remembered, so a later backfill retries. */
const TRANSIENT_CORE_REASONS = new Set(['full']);

export function createLinkKeyReceive(deps: LinkKeyReceiveDeps): LinkKeyReceive {
  if (!deps) throw new TypeError('createLinkKeyReceive: dependencies are required');
  for (const [name, value] of [
    ['acceptance.acceptViaLinkKey', deps.acceptance?.acceptViaLinkKey], ['links.get', deps.links?.get], ['links.loadAll', deps.links?.loadAll],
    ['seen.load', deps.seen?.load], ['seen.add', deps.seen?.add], ['seen.remove', deps.seen?.remove], ['seen.pruneAll', deps.seen?.pruneAll],
    ['isActiveAdmin', deps.isActiveAdmin], ['allowed', deps.allowed], ['createTransport', deps.createTransport], ['now', deps.now], ['onError', deps.onError],
  ] as const) requireFn(value, name);
  if (typeof deps.ownerPubkey !== 'string' || !HEX64.test(deps.ownerPubkey.toLowerCase())) {
    throw new TypeError('createLinkKeyReceive: required dependency "ownerPubkey" must be a 64-char hex pubkey');
  }
  const own = deps.ownerPubkey.toLowerCase();
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT_LINK_CONNECTIONS;
  const timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  const connections = new Map<string, Connection>();
  const opening = new Set<string>();
  /** Keys whose start waits for a live slot, ordered by `expiresAt` (soonest first). */
  const waiting: Array<{ nonce: string; groupId: string; expiresAt: number }> = [];
  /** Backfill-only connections of queued keys (not counted against the live bound). */
  const rotating = new Map<string, Connection>();
  const lastRotated = new Map<string, number>();
  let rotationTimer: unknown;
  let disposed = false;

  const report = (context: string, error: unknown) => {
    try {
      deps.onError(sanitized(context, error));
    } catch {
      /* diagnostics only */
    }
  };
  const decide = (nonce: string, wrapId: string, decision: LinkKeyReceiveDecision) => {
    try {
      deps.onDecision?.({ nonce, wrapId, decision });
    } catch {
      /* diagnostics only */
    }
  };
  const usable = () => !disposed && deps.allowed();

  /** Why a record cannot be listened on (`undefined`: it can). */
  const refusalOf = (link: InviteLink | undefined): string | undefined => {
    if (!link) return 'no-record';
    if (link.expiredStub === true) return 'stub';
    if (isExpired(link, deps.now())) return 'expired';
    if (link.ownerPubkey?.toLowerCase() !== own) return 'foreign-owner';
    if (linkPubkeyOf(link.privateKey) === undefined) return 'no-key';
    if (!Array.isArray(link.relays) || link.relays.length === 0) return 'no-relays';
    if (!deps.isActiveAdmin(link.groupId)) return 'not-admin';
    return undefined;
  };

  // -- one wrap -----------------------------------------------------------------------------------------------------

  const remember = async (conn: Connection, wrapId: string): Promise<void> => {
    conn.seen.add(wrapId);
    try {
      await deps.seen.add(conn.groupId, conn.nonce, conn.expiresAt, wrapId);
    } catch (error) {
      // The in-memory set still protects this session; a redelivery after a reload reaches the core, which deduplicates.
      report('seen-set write', error);
    }
  };

  /** Processes one wrap of `conn`. Resolves the decision; never rejects. */
  const handleWrap = async (conn: Connection, event: NostrEvent): Promise<void> => {
    const wrapId = event.id;
    try {
      if (conn.stopped) return;
      if (!usable()) {
        // Lease lost or session disposed: not processed, not remembered; every connection closes.
        decide(conn.nonce, wrapId, 'not-allowed');
        void stopAll();
        return;
      }
      if (conn.seen.has(wrapId)) { decide(conn.nonce, wrapId, 'seen'); return; }
      // The record is the authority on every event: a removed, expired, replaced or demoted-away link ends the key here.
      const record = await deps.links.get(conn.nonce);
      if (refusalOf(record) !== undefined || linkPubkeyOf(record?.privateKey) !== conn.linkPubkey) {
        decide(conn.nonce, wrapId, 'link-gone');
        void stop(conn.nonce);
        return;
      }
      let rumor: Awaited<ReturnType<typeof unwrapAndOpen>>;
      try {
        rumor = await unwrapAndOpen(event, record!.privateKey as string);
      } catch {
        decide(conn.nonce, wrapId, 'unwrap-failed');
        await remember(conn, wrapId);
        return;
      }
      if (rumor.kind !== JOIN_REQUEST_KIND) { decide(conn.nonce, wrapId, 'not-a-join-request'); await remember(conn, wrapId); return; }
      const requester = typeof rumor.pubkey === 'string' ? rumor.pubkey.toLowerCase() : '';
      const payload = parseJoinRequestContent(rumor.content);
      if (!HEX64.test(requester) || typeof rumor.id !== 'string' || rumor.id.length === 0 || !payload) {
        decide(conn.nonce, wrapId, 'malformed');
        await remember(conn, wrapId);
        return;
      }
      // AC-SEC-7: the key that decrypted this wrap must be the key of the link the request's nonce belongs to.
      const bound = await deps.links.get(payload.nonce);
      if (!bound || linkPubkeyOf(bound.privateKey) !== conn.linkPubkey) {
        decide(conn.nonce, wrapId, 'nonce-key-mismatch');
        await remember(conn, wrapId);
        return;
      }
      const result = await deps.acceptance.acceptViaLinkKey(
        { eventId: rumor.id, requester, nonce: payload.nonce, groupId: bound.groupId, nickname: payload.requesterName },
        conn.linkPubkey,
      );
      if (result.outcome === 'accepted') {
        decide(conn.nonce, wrapId, 'accepted');
        await remember(conn, wrapId);
        return;
      }
      decide(conn.nonce, wrapId, `core-rejected:${result.reason}`);
      if (TRANSIENT_CORE_REASONS.has(result.reason)) markRetry(conn);
      else await remember(conn, wrapId);
    } catch (error) {
      decide(conn.nonce, wrapId, 'error');
      report('wrap handling', error);
      markRetry(conn);
    } finally {
      conn.queued.delete(wrapId);
    }
  };

  /** Queues a wrap on the key's serial chain (a wrap already queued or remembered is skipped). */
  const enqueue = (conn: Connection, event: NostrEvent) => {
    if (conn.stopped || event.kind !== GIFT_WRAP_KIND || typeof event.id !== 'string' || !hasPTag(event, conn.linkPubkey)) return;
    if (conn.seen.has(event.id)) { decide(conn.nonce, event.id, 'seen'); return; }
    if (conn.queued.has(event.id)) return;
    conn.queued.add(event.id);
    conn.chain = conn.chain.then(() => handleWrap(conn, event));
  };

  // -- backfill -----------------------------------------------------------------------------------------------------

  /** How one relay's walk ended: `complete`, `incomplete` (timed out / silent), `failed` (the request threw), `bound`, `stopped`. */
  type RelayWalk = 'complete' | 'incomplete' | 'failed' | 'bound' | 'stopped';

  /** Pages ONE relay of the key's set from newest to `since`; every fresh wrap goes through the shared enqueue path. */
  const backfillRelay = async (conn: Connection, relay: string, seenThisRun: Set<string>): Promise<RelayWalk> => {
    const seenOnRelay = new Set<string>();
    let until: number | undefined;
    let incomplete = false;
    for (let page = 0; page < MAX_BACKFILL_PAGES; page += 1) {
      if (conn.stopped || !usable()) return 'stopped';
      const filter: Filter = { kinds: [GIFT_WRAP_KIND], '#p': [conn.linkPubkey], since: conn.since, limit: BACKFILL_PAGE_LIMIT, ...(until === undefined ? {} : { until }) };
      let result: Awaited<ReturnType<LinkKeyTransport['transport']['requestWithDeadline']>>;
      try {
        result = await conn.net.transport.requestWithDeadline([relay], [filter], { timeoutMs: deps.backfillTimeoutMs ?? BACKFILL_TIMEOUT_MS });
      } catch (error) {
        report('backfill request', error);
        return 'failed';
      }
      if (conn.stopped) return 'stopped';
      if (result.timedOut || (result.silentRelays?.length ?? 0) > 0) {
        if (!incomplete) report('backfill incomplete', reasonError(result.timedOut ? 'timed-out' : 'silent-relay'));
        incomplete = true;
      }
      const matching = result.events.filter((event) => event.kind === GIFT_WRAP_KIND && typeof event.id === 'string' && hasPTag(event, conn.linkPubkey));
      // An empty page is the end: the relay holds nothing older that it will send.
      if (matching.length === 0) return incomplete ? 'incomplete' : 'complete';
      const fresh = matching.filter((event) => !seenOnRelay.has(event.id));
      for (const event of matching) seenOnRelay.add(event.id);
      for (const event of fresh) {
        if (seenThisRun.has(event.id)) continue;
        seenThisRun.add(event.id);
        enqueue(conn, event);
      }
      const boundary = Math.min(...matching.map((event) => event.created_at));
      // A page with a new event asks again AT its oldest second (the relay's cut may have fallen inside it); a page with
      // nothing new is all boundary events the relay returns again, so step below that second. The relay's cap is never
      // inferred from the page size.
      const next = fresh.length > 0 ? boundary : boundary - 1;
      if (next < conn.since) return incomplete ? 'incomplete' : 'complete';
      // `until` must not move up (a relay that ignores it), and a page without news must move it down: either way the
      // relay has nothing more to give.
      if (until !== undefined && (fresh.length > 0 ? next > until : next >= until)) return incomplete ? 'incomplete' : 'complete';
      until = next;
      // Yield a macrotask so a flood of junk wraps never monopolises the event loop between pages.
      await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    }
    return 'bound';
  };

  /** Reads the key's whole window, each relay of the set on its own `until`. */
  const backfill = async (conn: Connection): Promise<void> => {
    const seenThisRun = new Set<string>();
    const walks = await Promise.all(conn.relays.map((relay) => backfillRelay(conn, relay, seenThisRun)));
    if (conn.stopped) return;
    if (walks.includes('bound')) report('backfill page bound reached', reasonError('page-bound'));
    if (walks.includes('incomplete') || walks.includes('failed')) markRetry(conn);
    // The wraps this read queued are decided before the read counts as clean (a transient outcome marks the key again).
    await conn.chain;
    if (!conn.needsRetry && !conn.stopped) conn.retries = 0;
  };

  /** Runs the key's backfill once at a time; a live connection that ends it marked schedules its re-backfill. */
  const runBackfill = (conn: Connection): Promise<void> => {
    conn.backfilling ??= backfill(conn)
      .catch((error) => report('backfill', error))
      .finally(() => {
        conn.backfilling = undefined;
        scheduleRetry(conn);
      });
    return conn.backfilling;
  };

  /** Flags the key for a later re-backfill (a rotation of a queued key needs no timer: the next tick reads it again). */
  const markRetry = (conn: Connection) => {
    conn.needsRetry = true;
    if (conn.backfilling === undefined) scheduleRetry(conn);
  };

  const scheduleRetry = (conn: Connection) => {
    if (!conn.live || !conn.needsRetry || conn.stopped || conn.retryTimer !== undefined || disposed) return;
    const delay = Math.min(RETRY_BACKFILL_BASE_MS * 2 ** conn.retries, RETRY_BACKFILL_MAX_MS);
    conn.retryTimer = timers.setTimeout(() => {
      conn.retryTimer = undefined;
      if (conn.stopped || !usable()) return;
      // A backfill still running re-schedules when it ends (the mark stays set).
      if (conn.backfilling !== undefined) return;
      conn.needsRetry = false;
      conn.retries += 1;
      void runBackfill(conn);
    }, delay);
    (conn.retryTimer as { unref?: () => void } | undefined)?.unref?.();
  };

  // -- lifecycle ----------------------------------------------------------------------------------------------------

  const closeConnection = (conn: Connection) => {
    conn.stopped = true;
    connections.delete(conn.nonce);
    if (conn.expiryTimer !== undefined) timers.clearTimeout(conn.expiryTimer);
    conn.expiryTimer = undefined;
    if (conn.retryTimer !== undefined) timers.clearTimeout(conn.retryTimer);
    conn.retryTimer = undefined;
    try { conn.sub?.unsubscribe(); } catch (error) { report('unsubscribe', error); }
    try { conn.net.close(); } catch (error) { report('close', error); }
  };

  const drainWaiting = () => {
    while (!disposed && waiting.length > 0 && connections.size + opening.size < maxConcurrent) {
      const { nonce } = waiting.shift() as { nonce: string };
      lastRotated.delete(nonce);
      void start({ nonce }).catch((error) => report('queued start', error));
    }
  };

  /** Closes the key's rotation connection (if any) and waits for the wrap in flight. */
  const endRotation = async (nonce: string): Promise<void> => {
    const conn = rotating.get(nonce);
    if (!conn) return;
    rotating.delete(nonce);
    conn.stopped = true;
    try { conn.net.close(); } catch (error) { report('close', error); }
    await conn.chain;
  };

  /** Backfills one queued key through a short-lived connection: open, read the window, process, close. */
  const rotateKey = async (link: InviteLink): Promise<void> => {
    if (!usable() || connections.has(link.nonce) || rotating.has(link.nonce)) return;
    lastRotated.set(link.nonce, deps.now());
    const conn = buildConnection(link);
    rotating.set(link.nonce, conn);
    try {
      await backfill(conn);
      await conn.chain;
    } catch (error) {
      report('rotation', error);
    } finally {
      if (rotating.get(link.nonce) === conn) await endRotation(link.nonce);
    }
  };

  const rotateOnce = async (): Promise<void> => {
    if (!usable()) return;
    // Least recently rotated first, then soonest-expiring: no queued key is skipped for ever, and the first pass walks
    // the queue in expiry order.
    const candidates = [...waiting].sort((a, b) => (lastRotated.get(a.nonce) ?? -1) - (lastRotated.get(b.nonce) ?? -1) || a.expiresAt - b.expiresAt);
    const picks: InviteLink[] = [];
    for (const entry of candidates) {
      if (picks.length >= ROTATION_BATCH) break;
      const record = await deps.links.get(entry.nonce);
      if (!usable()) return;
      const at = waiting.findIndex((e) => e.nonce === entry.nonce);
      if (at < 0) continue; // started or stopped while the record was read
      if (refusalOf(record) !== undefined) { waiting.splice(at, 1); lastRotated.delete(entry.nonce); continue; }
      picks.push(record as InviteLink);
    }
    await Promise.all(picks.map((link) => rotateKey(link)));
  };

  const scheduleRotation = () => {
    if (disposed || rotationTimer !== undefined || waiting.length === 0) return;
    rotationTimer = timers.setTimeout(() => {
      rotationTimer = undefined;
      void rotateOnce().catch((error) => report('rotation', error)).finally(scheduleRotation);
    }, ROTATION_INTERVAL_MS);
    (rotationTimer as { unref?: () => void } | undefined)?.unref?.();
  };

  const enqueueWaiting = (nonce: string, groupId: string, expiresAt: number) => {
    let at = waiting.findIndex((entry) => entry.expiresAt > expiresAt);
    if (at < 0) at = waiting.length;
    waiting.splice(at, 0, { nonce, groupId, expiresAt });
    scheduleRotation();
  };

  const stop = async (nonce: string): Promise<void> => {
    const queuedAt = waiting.findIndex((entry) => entry.nonce === nonce);
    if (queuedAt >= 0) waiting.splice(queuedAt, 1);
    lastRotated.delete(nonce);
    await endRotation(nonce);
    const conn = connections.get(nonce);
    if (!conn) return;
    closeConnection(conn);
    // `stopped` makes every wrap still on the chain return at once; wait for the one in flight.
    await conn.chain;
    drainWaiting();
  };

  const stopAll = async (): Promise<void> => {
    waiting.length = 0;
    lastRotated.clear();
    if (rotationTimer !== undefined) timers.clearTimeout(rotationTimer);
    rotationTimer = undefined;
    await Promise.all([...rotating.keys()].map((nonce) => endRotation(nonce)));
    await Promise.all([...connections.keys()].map((nonce) => stop(nonce)));
  };

  const armExpiry = (conn: Connection) => {
    const remaining = conn.expiresAt - deps.now();
    conn.expiryTimer = timers.setTimeout(() => {
      conn.expiryTimer = undefined;
      if (deps.now() < conn.expiresAt) { armExpiry(conn); return; }
      void stop(conn.nonce).then(() => pruneSeen()).catch((error) => report('expiry stop', error));
    }, Math.min(Math.max(remaining, 0), MAX_TIMER_MS));
    (conn.expiryTimer as { unref?: () => void } | undefined)?.unref?.();
  };

  const buildConnection = (link: InviteLink): Connection => {
    const secret = hexToBytes((link.privateKey as string).toLowerCase());
    const relays = [...(link.relays as string[])];
    const conn: Connection = {
      nonce: link.nonce,
      groupId: link.groupId,
      linkPubkey: getPublicKey(secret),
      relays,
      expiresAt: link.expiresAt ?? link.createdAt + 86_400_000,
      since: Math.max(0, Math.floor(Math.min(link.createdAt, deps.now()) / 1000) - WINDOW_BEFORE_CREATION_S),
      net: deps.createTransport({ authSigner: createPrivateKeySigner(secret), relays }),
      chain: Promise.resolve(),
      seen: new Set(),
      queued: new Set(),
      stopped: false,
      live: false,
      needsRetry: false,
      retries: 0,
    };
    // The seen-set is loaded before the first wrap of the key is handled (the chain starts with the load).
    conn.chain = deps.seen.load(conn.groupId, conn.nonce).then(
      (ids) => { for (const id of ids) conn.seen.add(id); },
      (error) => report('seen-set load', error),
    );
    return conn;
  };

  const open = (link: InviteLink): void => {
    const conn = buildConnection(link);
    conn.live = true;
    const relays = conn.relays;
    connections.set(conn.nonce, conn);
    // `limit` bounds the relay's replay on this REQ (a relay caps an unlimited REQ anyway); older wraps are the backfill's.
    const live: Filter = { kinds: [GIFT_WRAP_KIND], '#p': [conn.linkPubkey], since: conn.since, limit: BACKFILL_PAGE_LIMIT };
    try {
      conn.sub = conn.net.transport.subscription(relays, [live]).subscribe({
        next: (event) => enqueue(conn, event),
        error: (error) => report('subscription', error),
      });
    } catch (error) {
      report('subscribe', error);
    }
    armExpiry(conn);
    void runBackfill(conn);
  };

  const start = async (link: { nonce: string }): Promise<LinkKeyStartOutcome> => {
    const nonce = link?.nonce;
    if (typeof nonce !== 'string' || nonce.length === 0) return 'refused';
    if (!usable()) return 'refused';
    if (connections.has(nonce) || opening.has(nonce)) return 'already';
    if (waiting.some((entry) => entry.nonce === nonce)) return 'queued';
    opening.add(nonce);
    let outcome: LinkKeyStartOutcome = 'refused';
    try {
      const record = await deps.links.get(nonce);
      if (!usable() || refusalOf(record) !== undefined) return outcome;
      if (connections.has(nonce)) return (outcome = 'already');
      if (connections.size + opening.size - 1 >= maxConcurrent) {
        const queued = record as InviteLink;
        enqueueWaiting(nonce, queued.groupId, queued.expiresAt ?? queued.createdAt + 86_400_000);
        return (outcome = 'queued');
      }
      // A rotation of this key (it was queued) ends before the live connection takes over.
      await endRotation(nonce);
      if (!usable() || connections.has(nonce)) return connections.has(nonce) ? (outcome = 'already') : outcome;
      // The awaits above let a demotion, a removal or an expiry through: decide on a fresh read, with no await between
      // this check and `open`.
      const fresh = await deps.links.get(nonce);
      if (!usable() || connections.has(nonce)) return connections.has(nonce) ? (outcome = 'already') : outcome;
      if (refusalOf(fresh) !== undefined) return outcome;
      open(fresh as InviteLink);
      return (outcome = 'started');
    } finally {
      opening.delete(nonce);
      // A refused start frees the slot it was holding: a key that queued behind it must not wait for the rotation.
      if (outcome === 'refused') drainWaiting();
    }
  };

  const ownKeyedLinks = async (): Promise<InviteLink[]> =>
    (await deps.links.loadAll()).filter((link) => link.ownerPubkey?.toLowerCase() === own && link.expiredStub !== true && linkPubkeyOf(link.privateKey) !== undefined);

  const startMatching = async (matches: (link: InviteLink) => boolean): Promise<void> => {
    if (!usable()) return;
    for (const link of await ownKeyedLinks()) {
      if (!matches(link) || isExpired(link, deps.now())) continue;
      try {
        await start({ nonce: link.nonce });
      } catch (error) {
        report('start', error);
      }
    }
  };

  const pruneSeen = async (): Promise<number> => {
    if (!usable()) return 0;
    try {
      return await deps.seen.pruneAll(deps.now());
    } catch (error) {
      report('seen-set prune', error);
      return 0;
    }
  };

  const stopGroup = async (groupId: string): Promise<void> => {
    // Queued keys of the group leave the waiting list first (a freed slot must not open one of them), and so do their rotations.
    for (let at = waiting.length - 1; at >= 0; at -= 1) {
      if (waiting[at].groupId !== groupId) continue;
      lastRotated.delete(waiting[at].nonce);
      waiting.splice(at, 1);
    }
    await Promise.all([...rotating.values()].filter((conn) => conn.groupId === groupId).map((conn) => endRotation(conn.nonce)));
    await Promise.all([...connections.values()].filter((conn) => conn.groupId === groupId).map((conn) => stop(conn.nonce)));
  };

  return {
    start,
    stop,
    stopAll,
    startAll: () => startMatching(() => true),
    startGroup: (groupId) => startMatching((link) => link.groupId === groupId),
    stopGroup,
    activeNonces: () => [...connections.keys()],
    pruneSeen,
    async dispose() {
      disposed = true;
      await stopAll();
    },
    hooks: {
      async onLinksChanged(change) {
        if (change.change === 'added') {
          await start({ nonce: change.nonce });
          return;
        }
        await stop(change.nonce);
        if (!usable()) return;
        try {
          await deps.seen.remove(change.groupId, change.nonce);
        } catch (error) {
          report('seen-set remove', error);
        }
      },
      // A promotion: the keys the account already holds for the group start listening (a no-op for keys already open).
      async onAdminsChanged(change) {
        if (change.current.includes(own)) await startMatching((link) => link.groupId === change.groupId);
      },
      onOwnDemotion: (groupId) => stopGroup(groupId),
      // The service's prune interval: a long-lived session drops expired seen-sets without waiting for a reload.
      async onPrune() { await pruneSeen(); },
      async onSessionStart() {
        await pruneSeen();
        await startMatching(() => true);
      },
    },
  };
}
