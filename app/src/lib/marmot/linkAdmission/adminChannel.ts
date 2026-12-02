/**
 * The admin channel: the single "send to the group's other admins" interface of cross-admin admission
 * (module `admin-channel`, seam `AdminChannel / AdminMessage`; AC-CHAN-1, AC-CHAN-2, AC-CHAN-5).
 *
 * Admission code depends ONLY on this interface. The v1 transport (`adminChannelTransportV1.ts`) is the one
 * module that touches the library inbox (one NIP-59 gift wrap per recipient admin); a source-scan test fails if any
 * other admission module imports `sendInboxRumor` or a gift-wrap helper. Tests run against the permanent in-memory
 * double (`tests/unit/marmot/linkAdmission/helpers/fakeAdminChannel.ts`), not against the transport.
 *
 * Wire format (the contract every receiver of this channel parses): the app inbox rumor of kind `APP_INBOX_KINDS.adminChannel` has
 * `content = JSON.stringify(message)` where `message` is an `AdminMessage`, and one `p` tag naming the recipient.
 * Every message carries an explicit `groupId`; the receiver trusts nothing else about group binding. Records inside a
 * message carry NO `groupId` of their own: the message-level one binds them all, so a `link-handover` for group G can
 * never smuggle a record for group H (AC-SEC-2 / AC-SEC-9).
 *
 * Confidentiality: `link-created`, `link-handover` and `request-forwarded` carry link PRIVATE KEYS and requester
 * data. They travel only inside an addressed, encrypted gift wrap, never as an MLS application message (AC-CHAN-3),
 * never in a URL, a backup, or a log line. No implementation of this interface may log a message.
 *
 * Pure: types, constants, guards and one mapper. No transport, signer, storage or React runtime import, and no import
 * of link storage at all: the mapper is typed against the structural `WireLinkSource` below, which an `InviteLink`
 * satisfies. The sender-side replicability filter (`isReplicableLink`) lives with the link records, in
 * `inviteLinkStorage.ts`; callers compose the two (filter, then map).
 */

/** The complete message-type set (AC-CHAN-5). Anything else received must be ignored without error. */
export const ADMIN_MESSAGE_TYPES = [
  'link-created',
  'link-deleted',
  'link-handover',
  'link-sync-request',
  'request-resolved',
  'request-forwarded',
] as const;

export type AdminMessageType = (typeof ADMIN_MESSAGE_TYPES)[number];

export function isAdminMessageType(value: unknown): value is AdminMessageType {
  return typeof value === 'string' && (ADMIN_MESSAGE_TYPES as readonly string[]).includes(value);
}

/**
 * Upper bound, in UTF-8 bytes, of `JSON.stringify(message)` for one admin message; the transport refuses a larger one
 * with the outcome reason `'message-too-large'` and sends nothing. Senders of an unbounded payload (a handover with
 * many links, stubs or tombstones) split it across several messages that each stay under this bound.
 *
 * Derivation (double NIP-44 wrap). Two limits apply: NIP-44 v2 plaintext is capped at 65535 bytes at each layer, and
 * the published kind-1059 event must fit a 64 KiB relay event (the common relay default; strfry's is 65536) and a
 * 65535-byte websocket frame. The relay limit is the tighter one, so it sets the bound.
 *  1. The message JSON is embedded as the string `content` of the rumor, so quotes and backslashes are escaped again:
 *     the rumor JSON is at most 2 x message bytes plus a fixed envelope (id, pubkey, kind, created_at, one p tag: about
 *     400 bytes; 512 budgeted).
 *  2. NIP-44 pads a plaintext above 32768 bytes to a multiple of 8192, and one of 16384 to 32768 to a multiple of 4096,
 *     then base64-encodes (4/3). A rumor JSON of up to 28672 bytes pads to 28672; the seal content is then 38320
 *     characters and the seal event JSON about 38700 bytes, which pads to 40960.
 *  3. The wrap content is base64(1 + 32 + 2 + 40960 + 32) = 54704 characters, so the wrap event is about 55100 bytes:
 *     under 65536. The next rumor tier (32768) would pad the seal JSON to 49152 and make the wrap about 65600 bytes.
 * So the rumor JSON must stay at or below 28672 bytes: 2 x 14000 + 512 = 28512 does, with about 160 bytes to spare.
 */
export const MAX_ADMIN_MESSAGE_BYTES = 14_000;

/** UTF-8 byte length of the message as the transport serialises it (`JSON.stringify`); compare with `MAX_ADMIN_MESSAGE_BYTES`. */
export function adminMessageByteLength(message: AdminMessage): number {
  return new TextEncoder().encode(JSON.stringify(message)).length;
}

/**
 * A live link as it travels between admins. Mirrors what `buildReplicatedLinkRecord` consumes. `usageCount`,
 * `label`, `muted`, `expiryNotified` and `expiryAcknowledged` are deliberately absent: they are local (AC-CHAN-4).
 * Pubkeys and the private key are lowercase 64-char hex. UNTRUSTED on receipt: the receiver validates and clamps.
 */
export interface WireLinkRecord {
  nonce: string;
  createdAt: number;
  expiresAt: number;
  /**
   * The link maker's account (AC-SEC-3: must equal the seal author for `link-created`). On the wire this is the only
   * pubkey: the receiver's own account scope (`InviteLink.ownerPubkey`) is local and never travels.
   */
  makerPubkey: string;
  /** The link private key, lowercase hex. Present so every admin can unwrap requests addressed to the link. */
  privateKey: string;
  /** The link relay set (the maker's configured default relays at creation). */
  relays: string[];
  /** Id of the maker's published link-key 10050, when known (lets any admin delete it later). */
  relayListEventId?: string;
}

/**
 * The fields `toWireLinkRecord` reads from a local link record. Structural on purpose: `InviteLink` satisfies it (a
 * test passes a real `InviteLink`, so drift in either shape fails the typecheck) while this module stays free of any
 * import from link storage.
 */
export interface WireLinkSource {
  nonce: string;
  createdAt: number;
  expiresAt: number;
  makerPubkey?: string;
  ownerPubkey?: string;
  privateKey?: string;
  relays?: string[];
  relayListEventId?: string;
}

/**
 * Maps a local link record to its wire form. `makerPubkey` is the record's maker (`makerPubkey ?? ownerPubkey`, so a
 * co-admin's replicated record maps back to the ORIGINAL maker, not to the co-admin). Local-only fields (`usageCount`,
 * `label`, `muted`, `expiryNotified`, `expiryAcknowledged`, the account-scope `ownerPubkey`) are dropped (AC-CHAN-4).
 * Throws when the record is not live (no `privateKey` / `relays`): stubs travel as `WireLinkStub`, not as records.
 * Senders of a handover or a `link-created` message build every wire record through this mapper and nothing else,
 * after filtering with `isReplicableLink` (link records module).
 */
export function toWireLinkRecord(record: WireLinkSource): WireLinkRecord {
  const makerPubkey = record.makerPubkey ?? record.ownerPubkey;
  if (!makerPubkey) throw new TypeError('toWireLinkRecord: record has no maker pubkey');
  if (!record.privateKey || !record.relays) throw new TypeError('toWireLinkRecord: record is not a live link (no privateKey/relays)');
  return {
    nonce: record.nonce,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    makerPubkey,
    privateKey: record.privateKey,
    relays: [...record.relays],
    ...(record.relayListEventId ? { relayListEventId: record.relayListEventId } : {}),
  };
}

/** An expired-record stub as it travels in a handover (identity and dates only: no key, no relays). */
export interface WireLinkStub {
  nonce: string;
  createdAt: number;
  expiresAt: number;
  makerPubkey?: string;
}

/**
 * A tombstone as it travels in a handover. `deleted` is keyed `(groupId, nonce)`; `denied` / `approved` are keyed
 * `(groupId, nonce, requester)`. `expiresAt` is the link's expiry when the sender knows it (prune basis).
 */
export type WireTombstone =
  | { kind: 'deleted'; nonce: string; expiresAt?: number }
  | { kind: 'denied' | 'approved'; nonce: string; requester: string; expiresAt?: number };

/** A verbatim copy of an event the forwarder holds (opaque to this module; the receiver validates it). */
export interface WireEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig?: string;
}

/** The creator tells every other admin about a new link, including its private key (AC-CHAN-4). */
export interface LinkCreatedMessage {
  type: 'link-created';
  groupId: string;
  link: WireLinkRecord;
}

/** Any admin deleted a link (AC-ADM-7). */
export interface LinkDeletedMessage {
  type: 'link-deleted';
  groupId: string;
  nonce: string;
}

/**
 * Everything the sender holds for the group that a newly promoted or freshly restored admin needs (AC-HAND-1):
 * non-expired link records, expired-record stubs, and deletion / denial / approval tombstones.
 */
export interface LinkHandoverMessage {
  type: 'link-handover';
  groupId: string;
  links: WireLinkRecord[];
  stubs: WireLinkStub[];
  tombstones: WireTombstone[];
}

/** "Please send me a handover for this group" (AC-HAND-2). Answered with `sendTo` to the asker. */
export interface LinkSyncRequestMessage {
  type: 'link-sync-request';
  groupId: string;
}

/** A request was approved or denied (AC-ADM-3, AC-ADM-4). */
export interface RequestResolvedMessage {
  type: 'request-resolved';
  groupId: string;
  nonce: string;
  requester: string;
  outcome: 'approved' | 'denied';
}

/**
 * The link maker relays a request it received on the legacy `admin=` path (AC-COMPAT-2), with the original seal and
 * rumor, trusted on the forwarder's word (AC-SEC-10). `link` is the optional link context for the receiver.
 */
export interface RequestForwardedMessage {
  type: 'request-forwarded';
  groupId: string;
  nonce: string;
  seal: WireEvent;
  rumor: WireEvent;
  link?: WireLinkRecord;
}

export type AdminMessage =
  | LinkCreatedMessage
  | LinkDeletedMessage
  | LinkHandoverMessage
  | LinkSyncRequestMessage
  | RequestResolvedMessage
  | RequestForwardedMessage;

/**
 * Per-recipient delivery result, mirroring the library's inbox outcome: `delivered`, `retryable` (the library will
 * not retry; the app does not either) or `failed`. `reason` is a machine code, never message content; the channel's own
 * codes are `reentrant` (called inside a library frame) and `message-too-large` (over `MAX_ADMIN_MESSAGE_BYTES`).
 */
export interface RecipientOutcome {
  /** Lowercase hex recipient pubkey. */
  recipient: string;
  status: 'delivered' | 'retryable' | 'failed';
  reason?: string;
}

/**
 * Result of `send`: one outcome per recipient actually attempted. A failure to one recipient never changes another's
 * outcome and never rejects the call (AC-HAND-6: the caller's local effect stands). `refused` is set, with no
 * outcomes, only when the admin list could not be read, so nothing was sent.
 */
export interface AdminSendResult {
  outcomes: RecipientOutcome[];
  refused?: 'admin-list-unavailable';
}

/** Result of `sendTo`: exactly one outcome, or a refusal with nothing sent. */
export type AdminSendToResult =
  | { status: 'sent'; outcome: RecipientOutcome }
  | { status: 'refused'; reason: 'not-admin' | 'self' | 'admin-list-unavailable' };

export interface AdminChannel {
  /**
   * Delivers `message` to every current admin of `groupId` except the sender, one addressed message each, none to
   * non-admins. Recipients are read from the group's current admin list when this is called and never stored.
   * Per-recipient failures are isolated and reported in `outcomes`. `message.groupId` must equal `groupId`.
   */
  send(groupId: string, message: AdminMessage): Promise<AdminSendResult>;
  /**
   * Delivers `message` to exactly one admin. Refuses (sends nothing) when `adminPubkey` is not a current admin of
   * `groupId` at call time, or is the sender itself.
   */
  sendTo(groupId: string, adminPubkey: string, message: AdminMessage): Promise<AdminSendToResult>;
}
