/**
 * Request forwarding (module `handover-sync`, seam `AcceptRequestCore`; AC-COMPAT-1, AC-COMPAT-2, AC-SEC-10, AC-RECV-6).
 *
 * An OLD client ignores the new `key=` of a link and sends its join request to the legacy `admin=`, i.e. to the link MAKER's
 * account inbox. Co-admins would never see it, so the maker FORWARDS it over the admin channel as `request-forwarded`; a
 * co-admin that receives it applies the AC-SEC-10 rules and then the shared acceptance core.
 *
 * SENDER (`createLegacyRequestForwarder`, wraps the legacy join-request inbox handler):
 *   - runs the legacy handler unchanged first (the maker's own row, bell and rules are exactly as before this epic);
 *   - then, only when that handler STORED a pending row for this very rumor on a link the account MADE (`makerPubkey` is the
 *     own account) and that holds a link key (a new-format link), forwards `{ groupId, nonce, seal, rumor }` to the other
 *     admins. A request the maker's own rules rejected (blocked, muted, expired, tombstoned, member, full) is not forwarded;
 *     a request on an old-format link (no key) is not forwarded at all and the maker behaves exactly as before (AC-COMPAT-1);
 *   - the library hands an inbox handler the rumor and the kind-1059 WRAP, not the seal (the seal is internal to the
 *     unwrap), so the wrap is what travels in the `seal` slot. Co-admins cannot decrypt either (both are encrypted to the
 *     maker): the forwarded request is trusted on the forwarder's word (DD23), and the receiver ignores the slot's content;
 *   - the send is OUTSIDE the library frame (`defer`: the session queue); the legacy handler returns first, so the inbox is
 *     never held on the network, and a send failure never undoes the maker's row (AC-HAND-6: best-effort, no rollback);
 *   - a request that is handled before its group is attached (the maker was offline; the inbox backlog is processed while the
 *     session starts) WAITS in a bounded in-memory list and is forwarded once the group attaches (`release`: the group's first
 *     admin-list sync) or at the session start; one whose group never attaches is dropped (nothing is forwarded for a group
 *     this session does not hold). AC-COMPAT-2: a co-admin sees a request once the maker comes online;
 *   - no link context is sent: the receiver applies a forward only for a link it already knows (AC-SEC-10), so shipping the
 *     link (and its private key) again would add exposure and nothing else;
 *   - SIZE: the message is measured like the transport measures it. One over `MAX_ADMIN_MESSAGE_BYTES` cannot be split (the
 *     rumor and wrap are requester-controlled), so it is NOT FORWARDED: a reason code (`forward-too-large`) is reported to the
 *     maker's diagnostics, the maker's own row stays intact and decidable, and no co-admin learns of it.
 *   Duplicates are harmless: the library may redeliver, and a receiver's core drops a request it already holds.
 *
 * RECEIVER (`createForwardedRequestReceiver`, the inbound `onRequestForwarded` port; the message is already AC-SEC-1
 * authenticated by the inbound handler, which also made the author and the receiver admins): a forward is applied only when
 *   1. the nonce maps to a link this account holds (a store shared by every local account: the record is this account's),
 *   2. that link belongs to the message's `groupId`,
 *   3. the seal-authenticated AUTHOR equals the link's known maker, and
 *   4. the author is a current ACTIVE admin of the group (re-checked here, not only by the inbound gate);
 * and the rumor is a well-formed join request for that same nonce. Then, and only then, the request goes through the shared
 * acceptance core's forwarded entry with `groupId` (so a group mismatch rejects there too): the same validation as the legacy
 * and link-key paths (AC-RECV-6). Any other forward creates no pending row. Every refusal resolves silently; a STORAGE
 * failure inside the core propagates so the library redelivers.
 *
 * This module runs in the inbound serial chain (receiver): it awaits only storage and the acceptance core's own lock
 * (lock order: inbound chain, then the acceptance group lock), never work it enqueued itself. It logs nothing but reason codes.
 */
import type { InboxRumorHandler } from '@941design/marmot';
import type { NostrEvent, Rumor } from '@941design/nostr-events/event';
import { getEventHash } from 'nostr-tools/pure';
import { holdsLinkKey, type InviteLink } from '../inviteLinkStorage';
import { JOIN_REQUEST_KIND, parseJoinRequestContent, type AcceptRequestResult } from '../joinRequestHandler';
import type { PendingJoinRequest } from '../joinRequestStorage';
import {
  MAX_ADMIN_MESSAGE_BYTES,
  adminMessageByteLength,
  type AdminChannel,
  type RequestForwardedMessage,
  type WireEvent,
} from './adminChannel';
import type { AdminInboundForwarded } from './adminChannelInbound';

const HEX64 = /^[0-9a-f]{64}$/;
/** Requests that may wait for their group to attach (an offline maker's backlog); a larger backlog drops the oldest. */
const MAX_WAITING_FORWARDS = 100;
const lowerHex = (value: unknown): string | undefined => (typeof value === 'string' && HEX64.test(value.toLowerCase()) ? value.toLowerCase() : undefined);

/** True when `rumor.id` is the canonical hash of the rumor's own fields (a throwing hash, e.g. odd tags, is a mismatch). */
function hashMatches(rumor: WireEvent): boolean {
  try {
    return getEventHash({ pubkey: rumor.pubkey, created_at: rumor.created_at, kind: rumor.kind, tags: rumor.tags, content: rumor.content }) === rumor.id;
  } catch {
    return false;
  }
}

/** A plain, mutable copy of the fields of an event the library handed over frozen. */
function toWireEvent(event: Pick<NostrEvent, 'id' | 'pubkey' | 'created_at' | 'kind' | 'tags' | 'content'> & { sig?: string }): WireEvent {
  return {
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags.map((tag) => [...tag]),
    content: event.content,
    ...(typeof event.sig === 'string' ? { sig: event.sig } : {}),
  };
}

/** A machine code, never content. */
export interface ForwardingDecision {
  side: 'send' | 'receive';
  outcome: 'forwarded' | 'skipped' | 'applied' | 'rejected' | 'dropped';
  reason: string;
}

// ---------------------------------------------------------------------------
// Sender
// ---------------------------------------------------------------------------

interface LegacyRequestForwarderDeps {
  /** The session account (hex): the link maker this forwarder speaks for. */
  ownPubkey: string;
  links: { get(nonce: string): Promise<InviteLink | undefined> };
  /** The pending-request store (production: `loadAllPendingJoinRequests`). */
  requests: { loadAll(): Promise<readonly PendingJoinRequest[]> };
  channel: Pick<AdminChannel, 'send'>;
  /**
   * True while the own account is an ACTIVE admin of the group in the live session, false when it is none, and `undefined` while
   * the group is not attached yet (a request that waited in the inbox backlog of a starting session): such a request waits
   * for its group (`release`) instead of being lost.
   */
  isActiveAdmin(groupId: string): boolean | undefined;
  /** Starts a job outside the library frame (production: the session queue). */
  defer(job: () => Promise<void>): void;
  allowed(): boolean;
  /** Receives sanitized, reason-code-only errors. */
  onError(error: unknown): void;
  onDecision?(decision: ForwardingDecision): void;
}

export function createLegacyRequestForwarder(deps: LegacyRequestForwarderDeps) {
  if (!deps) throw new TypeError('createLegacyRequestForwarder: dependencies are required');
  for (const [name, value] of [
    ['links.get', deps.links?.get], ['requests.loadAll', deps.requests?.loadAll], ['channel.send', deps.channel?.send],
    ['isActiveAdmin', deps.isActiveAdmin], ['defer', deps.defer], ['allowed', deps.allowed], ['onError', deps.onError],
  ] as const) {
    if (typeof value !== 'function') throw new TypeError(`createLegacyRequestForwarder: required dependency "${name}" is missing`);
  }
  const own = lowerHex(deps.ownPubkey);
  if (!own) throw new TypeError('createLegacyRequestForwarder: required dependency "ownPubkey" must be a 64-char hex pubkey');
  const inFlight = new Set<Promise<unknown>>();
  /** Requests whose group was not attached when they were handled, oldest first (bounded; see `MAX_WAITING_FORWARDS`). */
  const waiting: Array<{ groupId: string; rumor: Rumor; wrap: NostrEvent; nonce: string }> = [];

  const decide = (outcome: ForwardingDecision['outcome'], reason: string) => {
    try {
      deps.onDecision?.({ side: 'send', outcome, reason });
    } catch {
      /* diagnostics only */
    }
  };
  const report = (message: string, code: string) => {
    try {
      deps.onError(Object.assign(new Error(message), { code }));
    } catch {
      /* diagnostics only */
    }
  };

  /**
   * Forwards the request of `rumor` when the maker holds its row on a keyed link of its own. Never rejects. `final`: the group
   * will not attach any later, so an unattached group ends the attempt instead of waiting.
   */
  const forward = async (rumor: Rumor, wrap: NostrEvent, nonce: string, final = false): Promise<void> => {
    try {
      if (!deps.allowed()) return decide('skipped', 'not-allowed');
      const link = await deps.links.get(nonce);
      if (!link) return decide('skipped', 'unknown-link');
      // An old-format link (no key) behaves exactly as before the epic: delivered to the maker only (AC-COMPAT-1).
      if (!holdsLinkKey(link) || link.expiredStub === true) return decide('skipped', 'old-format-link');
      if ((link.makerPubkey ?? '').toLowerCase() !== own || link.ownerPubkey?.toLowerCase() !== own) return decide('skipped', 'not-the-maker');
      // The maker's own rules decided: only a request that left a pending row (and still has it) is forwarded.
      const row = (await deps.requests.loadAll()).find((request) => request.eventId === rumor.id);
      if (!row || row.groupId !== link.groupId) return decide('skipped', 'no-pending-row');
      const admin = deps.isActiveAdmin(link.groupId);
      if (admin === undefined && !final) {
        // The group is not attached yet: wait for it (bounded, oldest dropped).
        if (!waiting.some((entry) => entry.rumor.id === rumor.id)) {
          waiting.push({ groupId: link.groupId, rumor, wrap, nonce });
          if (waiting.length > MAX_WAITING_FORWARDS) waiting.shift();
        }
        return decide('skipped', 'group-not-attached');
      }
      if (admin !== true) return decide('skipped', 'not-admin');
      const message: RequestForwardedMessage = { type: 'request-forwarded', groupId: link.groupId, nonce, seal: toWireEvent(wrap), rumor: toWireEvent(rumor) };
      if (adminMessageByteLength(message) > MAX_ADMIN_MESSAGE_BYTES) {
        // Cannot be split (requester-controlled): the maker's row stays, co-admins are not told.
        report('request not forwarded', 'forward-too-large');
        return decide('skipped', 'forward-too-large');
      }
      const sent = await deps.channel.send(link.groupId, message);
      if (sent.refused) {
        report('request not forwarded', sent.refused);
        return decide('skipped', sent.refused);
      }
      for (const outcome of sent.outcomes) if (outcome.status !== 'delivered') report('request forward delivery failed', outcome.reason ?? outcome.status);
      decide('forwarded', 'sent');
    } catch {
      report('request not forwarded', 'forward-failed');
      decide('skipped', 'forward-failed');
    }
  };

  return {
    /**
     * Wraps the legacy join-request inbox handler: the handler runs UNCHANGED (its rejection propagates, so the library
     * redelivers exactly as before), and the forward starts from the session queue afterwards.
     */
    wrap(inner: InboxRumorHandler): InboxRumorHandler {
      return async (rumor, wrap) => {
        await inner(rumor, wrap);
        if (rumor.kind !== JOIN_REQUEST_KIND || typeof rumor.id !== 'string' || rumor.id.length === 0) return;
        const payload = parseJoinRequestContent(rumor.content);
        if (!payload) return;
        try {
          deps.defer(async () => {
            const work = forward(rumor, wrap, payload.nonce);
            inFlight.add(work);
            const done = () => { inFlight.delete(work); };
            void work.then(done, done);
            await work;
          });
        } catch {
          report('request not forwarded', 'defer-threw');
        }
      };
    },
    /**
     * Forwards the requests that waited for `groupId` (all groups when omitted). Called when a group attaches (its first
     * admin-list sync) and at the session start, with `final` once no group will attach later. Launched from the session
     * queue by the caller; never rejects.
     */
    async release(groupId?: string, final = false): Promise<void> {
      const due = waiting.filter((entry) => groupId === undefined || entry.groupId === groupId);
      for (const entry of due) waiting.splice(waiting.indexOf(entry), 1);
      for (const entry of due) {
        const work = forward(entry.rumor, entry.wrap, entry.nonce, final);
        inFlight.add(work);
        const done = () => { inFlight.delete(work); };
        void work.then(done, done);
        await work;
      }
    },
    /** Settles every started forward (tests, teardown). */
    async idle(): Promise<void> {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  };
}

// ---------------------------------------------------------------------------
// Receiver
// ---------------------------------------------------------------------------

/** The request the acceptance core's forwarded entry takes (it fixes `receivedVia`). */
interface ForwardedRequestInput {
  eventId: string;
  requester: string;
  nonce: string;
  groupId: string;
  nickname?: string;
}

interface ForwardedRequestReceiverDeps {
  /** The session account (hex). */
  ownPubkey: string;
  /** Link store reads (shared by every local account). */
  links: { get(nonce: string): Promise<InviteLink | undefined> };
  /** True when `pubkey` is a current ACTIVE admin of the group (listed AND holding a leaf), read from the live group state. */
  isActiveAdmin(groupId: string, pubkey: string): Promise<boolean>;
  /** The shared acceptance core's forwarded entry (seam AcceptRequestCore, S11). */
  acceptance: { acceptForwarded(input: ForwardedRequestInput, linkPubkey?: string): Promise<AcceptRequestResult> };
  allowed(): boolean;
  onDecision?(decision: ForwardingDecision): void;
}

export function createForwardedRequestReceiver(deps: ForwardedRequestReceiverDeps): (forwarded: AdminInboundForwarded) => Promise<void> {
  if (!deps) throw new TypeError('createForwardedRequestReceiver: dependencies are required');
  for (const [name, value] of [
    ['links.get', deps.links?.get], ['isActiveAdmin', deps.isActiveAdmin], ['acceptance.acceptForwarded', deps.acceptance?.acceptForwarded], ['allowed', deps.allowed],
  ] as const) {
    if (typeof value !== 'function') throw new TypeError(`createForwardedRequestReceiver: required dependency "${name}" is missing`);
  }
  const own = lowerHex(deps.ownPubkey);
  if (!own) throw new TypeError('createForwardedRequestReceiver: required dependency "ownPubkey" must be a 64-char hex pubkey');

  const decide = (outcome: ForwardingDecision['outcome'], reason: string) => {
    try {
      deps.onDecision?.({ side: 'receive', outcome, reason });
    } catch {
      /* diagnostics only */
    }
  };

  return async (forwarded) => {
    const message = forwarded.message;
    const author = lowerHex(forwarded.author);
    if (!author || !deps.allowed()) return decide('dropped', 'not-allowed');
    // 1-3 (AC-SEC-10): a link this account holds, bound to this group, whose known maker is the author.
    const link = await deps.links.get(message.nonce);
    if (!link) return decide('dropped', 'unknown-nonce');
    if (link.groupId !== message.groupId) return decide('dropped', 'group-mismatch');
    if (typeof link.ownerPubkey === 'string' && link.ownerPubkey.length > 0 && link.ownerPubkey.toLowerCase() !== own) return decide('dropped', 'foreign-account-link');
    const maker = lowerHex(link.makerPubkey);
    if (!maker) return decide('dropped', 'maker-unknown');
    if (maker !== author) return decide('dropped', 'author-not-maker');
    // 4: the author is a current ACTIVE admin (an unreadable group is a refusal, not a pass).
    let authorIsAdmin = false;
    try {
      authorIsAdmin = await deps.isActiveAdmin(message.groupId, author);
    } catch {
      authorIsAdmin = false;
    }
    if (!authorIsAdmin) return decide('dropped', 'author-not-admin');
    // The forwarded rumor must be a well-formed join request for THIS nonce (the forwarder's word covers the requester).
    const rumor = message.rumor;
    const requester = lowerHex(rumor?.pubkey);
    const payload = rumor && rumor.kind === JOIN_REQUEST_KIND && typeof rumor.content === 'string' ? parseJoinRequestContent(rumor.content) : null;
    if (!requester || !payload || typeof rumor.id !== 'string' || rumor.id.length === 0 || payload.nonce !== message.nonce) return decide('dropped', 'malformed-rumor');
    // The rumor id is the hash of its content: a forward whose id does not match is not the rumor it names.
    if (!hashMatches(rumor)) return decide('dropped', 'rumor-id-mismatch');
    const result = await deps.acceptance.acceptForwarded({
      eventId: rumor.id,
      requester,
      nonce: message.nonce,
      groupId: message.groupId,
      nickname: payload.requesterName,
    });
    if (result.outcome === 'accepted') return decide('applied', 'accepted');
    return decide('rejected', `core-rejected:${result.reason}`);
  };
}
