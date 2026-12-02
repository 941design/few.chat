/**
 * Handover (module `handover-sync`, seam `AdminChannel` / `LinkRecord` / `TombstoneStore`; AC-HAND-1, AC-HAND-6, AC-RECV-8,
 * AC-SEC-9 sender side): what an admin hands a newly promoted (or freshly restored) admin, and how it travels.
 *
 * Content of a handover (one admin's whole admission state of ONE group, for ONE recipient):
 *   - live links: the account's own, replicable records (`isReplicableLink`: not expired, not a stub, a key, a relay set),
 *     mapped by the single wire mapper `toWireLinkRecord`. A legacy keyless live record is skipped (a receiver could not
 *     unwrap requests addressed to it). A requester's pending REQUEST is never part of a handover (AC-RECV-8): the receiver
 *     re-obtains requests by backfilling the link key, which exists only for a live link.
 *   - expired-record stubs: the account's own stubs (and records past their expiry that were not converted yet), as identity
 *     and dates only (`WireLinkStub`: no key, no relays), as long as they are inside the stub retention window.
 *   - tombstones: deletion, denial and approval tombstones of the group, ALWAYS with their `expiresAt` (the receiver's prune
 *     basis; without it the receiver would restart the lifetime clock). An approval tombstone is included only when the
 *     session reports it SETTLED (`isSettledApproval`, lead note N-S4): an approval whose confirmation timer is armed (or
 *     that is restoring, in flight, or awaiting its Add) may still be dropped by its timer, and a handover vouching for it
 *     would cancel the receiver's AC-ADM-3 restore.
 * The account scope is the record's `ownerPubkey`: the link store is shared by every local account, so a record owned by
 * another local account is never read here.
 *
 * Size. One gift wrap carries at most `MAX_ADMIN_MESSAGE_BYTES` of message JSON, so a handover is PACKED into as many
 * `link-handover` messages as it takes (`packHandover`): tombstones first, then stubs, then live links, each message at or
 * under the bound (measured exactly, as the transport measures). The receiver's merge is a union and does not depend on
 * how the payload was split, on the order the parts arrive in, or on a part arriving twice (S10 inbound rules).
 *
 * Delivery is best-effort per message and per recipient (AC-HAND-6): `sendTo` to one admin; a message that fails is
 * reported by reason code and the next one is still sent; nothing local is rolled back. A refusal (the recipient is not an
 * admin now, or the admin list is unreadable) stops the run: every further message would be refused the same way.
 *
 * Secrets: this module never names, logs or copies a link key itself (the wire mapper does). Failures are reported as
 * reason codes only, never as a message, a nonce or a record.
 */
import { EXPIRED_STUB_RETENTION_MS, isReplicableLink, type InviteLink } from '../inviteLinkStorage';
import {
  MAX_ADMIN_MESSAGE_BYTES,
  adminMessageByteLength,
  toWireLinkRecord,
  type AdminChannel,
  type LinkHandoverMessage,
  type WireLinkRecord,
  type WireLinkStub,
  type WireTombstone,
} from './adminChannel';
import type { TombstoneStore } from './tombstoneStore';

/** The three item lists of a handover before they are packed into messages. */
interface HandoverContent {
  links: readonly WireLinkRecord[];
  stubs: readonly WireLinkStub[];
  tombstones: readonly WireTombstone[];
}

interface PackedHandover {
  messages: LinkHandoverMessage[];
  /** Items that alone exceed the bound and so could not be sent in any message (cannot happen for validated items). */
  skipped: number;
}

const encoder = new TextEncoder();
const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

/**
 * Splits `content` into `link-handover` messages that each stay at or under `maxBytes` (default `MAX_ADMIN_MESSAGE_BYTES`).
 * Pure and deterministic: the same content packs into the same messages. Items keep their order (tombstones, then stubs, then
 * links), so a receiver that applies the messages in order sees every tombstone before the records of the same payload. An
 * empty content packs into ONE empty message (a handover that says "nothing to hand over" still ends the receiver's wait).
 * The size is tracked incrementally and then re-measured with `adminMessageByteLength`; a message that measures over the bound
 * is a defect and throws.
 */
export function packHandover(groupId: string, content: HandoverContent, maxBytes: number = MAX_ADMIN_MESSAGE_BYTES): PackedHandover {
  const empty = (): LinkHandoverMessage => ({ type: 'link-handover', groupId, links: [], stubs: [], tombstones: [] });
  const base = adminMessageByteLength(empty());
  const messages: LinkHandoverMessage[] = [];
  let current = empty();
  let size = base;
  let count = 0;
  let skipped = 0;
  const flush = () => {
    messages.push(current);
    current = empty();
    size = base;
    count = 0;
  };
  const add = <K extends 'links' | 'stubs' | 'tombstones'>(list: K, item: LinkHandoverMessage[K][number]) => {
    const itemBytes = bytesOf(item);
    if (base + itemBytes > maxBytes) {
      skipped += 1;
      return;
    }
    const target = current[list] as unknown[];
    // A list's items are comma separated: every item after the first costs one more byte.
    let cost = itemBytes + (target.length > 0 ? 1 : 0);
    if (size + cost > maxBytes) {
      flush();
      cost = itemBytes;
    }
    (current[list] as unknown[]).push(item);
    size += cost;
    count += 1;
  };
  for (const item of content.tombstones) add('tombstones', item);
  for (const item of content.stubs) add('stubs', item);
  for (const item of content.links) add('links', item);
  if (count > 0 || messages.length === 0) messages.push(current);
  for (const message of messages) {
    if (adminMessageByteLength(message) > maxBytes) throw new RangeError('packHandover: a packed message exceeds the size bound');
  }
  return { messages, skipped };
}

interface HandoverCounts {
  links: number;
  stubs: number;
  tombstones: number;
}

interface HandoverBuild extends PackedHandover {
  counts: HandoverCounts;
}

export interface HandoverBuilderDeps {
  /** The session account (hex): the account scope of the shared link store. */
  ownPubkey: string;
  /** Every link record of the group in the (shared) link store, whichever account owns it (production: `loadInviteLinks`). */
  links: { loadGroup(groupId: string): Promise<readonly InviteLink[]> };
  tombstones: Pick<TombstoneStore, 'listForHandover'>;
  /** The session's `isSettledApproval` seam (lead note N-S4). */
  isSettledApproval(groupId: string, nonce: string, requester: string, addObserved?: boolean): boolean;
  now(): number;
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createHandoverBuilder: required dependency "${name}" is missing`);
}

const byNonce = (a: { nonce: string }, b: { nonce: string }) => (a.nonce < b.nonce ? -1 : a.nonce > b.nonce ? 1 : 0);

/** Reads the account's own admission state of one group and packs it. */
export function createHandoverBuilder(deps: HandoverBuilderDeps) {
  if (!deps) throw new TypeError('createHandoverBuilder: dependencies are required');
  for (const [name, value] of [
    ['links.loadGroup', deps.links?.loadGroup], ['tombstones.listForHandover', deps.tombstones?.listForHandover],
    ['isSettledApproval', deps.isSettledApproval], ['now', deps.now],
  ] as const) requireFn(value, name);
  if (typeof deps.ownPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(deps.ownPubkey)) {
    throw new TypeError('createHandoverBuilder: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const own = deps.ownPubkey.toLowerCase();

  /** The group's handover content, before packing. */
  const collect = async (groupId: string): Promise<HandoverContent> => {
    const at = deps.now();
    const records = (await deps.links.loadGroup(groupId))
      .filter((record) => record.groupId === groupId && record.ownerPubkey?.toLowerCase() === own);
    const links = records.filter((record) => isReplicableLink(record, at)).sort(byNonce).map((record) => toWireLinkRecord(record));
    // A stub, or a record whose expiry passed before the sweep converted it: identity and dates only, while inside the
    // stub retention window (a lapsed stub is dead for the receiver as well and would only be pruned there).
    const stubs: WireLinkStub[] = records
      .filter((record) => (record.expiredStub === true || at >= record.expiresAt) && record.expiresAt + EXPIRED_STUB_RETENTION_MS > at)
      .filter((record) => !isReplicableLink(record, at))
      .sort(byNonce)
      .map((record) => ({ nonce: record.nonce, createdAt: record.createdAt, expiresAt: record.expiresAt, ...(record.makerPubkey ? { makerPubkey: record.makerPubkey } : {}) }));
    const tombstones: WireTombstone[] = [];
    for (const tombstone of await deps.tombstones.listForHandover(groupId)) {
      if (tombstone.kind === 'deleted') {
        tombstones.push({ kind: 'deleted', nonce: tombstone.nonce, expiresAt: tombstone.expiresAt });
        continue;
      }
      if (typeof tombstone.requester !== 'string') continue;
      // An approval that its confirmation timer may still drop is not final: never vouch for it (N-S4).
      if (tombstone.kind === 'approved' && !deps.isSettledApproval(groupId, tombstone.nonce, tombstone.requester, tombstone.addObserved === true)) continue;
      tombstones.push({ kind: tombstone.kind, nonce: tombstone.nonce, requester: tombstone.requester, expiresAt: tombstone.expiresAt });
    }
    return { links, stubs, tombstones };
  };

  return {
    /** The packed handover of `groupId`. Never sends. */
    async build(groupId: string): Promise<HandoverBuild> {
      const content = await collect(groupId);
      const packed = packHandover(groupId, content);
      return { ...packed, counts: { links: content.links.length, stubs: content.stubs.length, tombstones: content.tombstones.length } };
    },
  };
}

type HandoverBuilder = ReturnType<typeof createHandoverBuilder>;

/** What one handover delivery did. Reason codes and counts only. */
interface HandoverDeliveryResult {
  /** `sent`: every message was attempted; `refused`: the channel refused (nothing more was sent); `unavailable`: building failed or the session ended. */
  status: 'sent' | 'refused' | 'unavailable';
  messages: number;
  delivered: number;
  failed: number;
  /** Distinct machine reason codes of the failures and refusals. */
  reasons: string[];
}

interface HandoverSenderDeps {
  builder: HandoverBuilder;
  channel: Pick<AdminChannel, 'sendTo'>;
  /** False once the session is disposed or the lease is lost: nothing more is sent. */
  allowed(): boolean;
  /** Receives sanitized, reason-code-only errors. */
  onError(error: unknown): void;
}

/** An error that carries only a reason code. */
const reasonError = (message: string, code: string): Error => Object.assign(new Error(message), { code });

/** Builds the group's handover and delivers it to ONE admin, best-effort (AC-HAND-6). Never rejects. */
export function createHandoverSender(deps: HandoverSenderDeps) {
  if (!deps) throw new TypeError('createHandoverSender: dependencies are required');
  for (const [name, value] of [['builder.build', deps.builder?.build], ['channel.sendTo', deps.channel?.sendTo], ['allowed', deps.allowed], ['onError', deps.onError]] as const) {
    if (typeof value !== 'function') throw new TypeError(`createHandoverSender: required dependency "${name}" is missing`);
  }
  const report = (message: string, code: string) => {
    try {
      deps.onError(reasonError(message, code));
    } catch {
      /* diagnostics only */
    }
  };

  return {
    async send(groupId: string, adminPubkey: string): Promise<HandoverDeliveryResult> {
      const result: HandoverDeliveryResult = { status: 'sent', messages: 0, delivered: 0, failed: 0, reasons: [] };
      const note = (reason: string) => { if (!result.reasons.includes(reason)) result.reasons.push(reason); };
      let built: HandoverBuild;
      try {
        built = await deps.builder.build(groupId);
      } catch {
        report('handover build failed', 'handover-build-failed');
        return { ...result, status: 'unavailable', reasons: ['handover-build-failed'] };
      }
      if (built.skipped > 0) {
        note('item-too-large');
        report('handover item skipped: too large', 'item-too-large');
      }
      result.messages = built.messages.length;
      for (const message of built.messages) {
        if (!deps.allowed()) return { ...result, status: 'unavailable' };
        try {
          const sent = await deps.channel.sendTo(groupId, adminPubkey, message);
          if (sent.status === 'refused') {
            // Not an admin now / the admin list is unreadable: every further message is refused the same way.
            note(sent.reason);
            report('handover refused', sent.reason);
            return { ...result, status: 'refused' };
          }
          if (sent.outcome.status === 'delivered') result.delivered += 1;
          else {
            result.failed += 1;
            const reason = sent.outcome.reason ?? sent.outcome.status;
            note(reason);
            report('handover delivery failed', reason);
          }
        } catch {
          result.failed += 1;
          note('send-threw');
          report('handover delivery failed', 'send-threw');
        }
      }
      return result;
    },
  };
}

