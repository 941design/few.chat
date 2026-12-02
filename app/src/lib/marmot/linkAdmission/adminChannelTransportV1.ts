/**
 * The v1 admin-channel transport (module `admin-channel`; AC-CHAN-1, AC-CHAN-2, AC-CHAN-3).
 *
 * One addressed rumor of kind `APP_INBOX_KINDS.adminChannel` per recipient admin, handed to the library's
 * `extensions.sendInboxRumor`, which gift-wraps it (NIP-59) to the recipient's inbox relays. This is the ONLY
 * admission module that may touch `sendInboxRumor` or a gift-wrap helper (source-scan test). It never sends an MLS
 * application message (AC-CHAN-3) and never publishes anything unaddressed (privacy invariant).
 *
 * Recipients are computed from `adminsOf(groupId)` at the moment of the call (AC-CHAN-1): no recipient list is cached
 * or stored, so a demoted or removed admin stops receiving immediately (AC-HAND-4). `adminsOf` is injected; the
 * composition root backs it with the live group state.
 *
 * Delivery is best-effort per recipient (AC-HAND-6): every recipient is attempted concurrently and independently, a
 * rejection or non-`delivered` outcome for one is reported in its own `RecipientOutcome` and never reaches another,
 * and `send` / `sendTo` do not reject for a delivery failure, so the caller's local effect stands.
 *
 * `sendInboxRumor` is an account-scope client call and rejects `reentrant` inside a library frame (inbox handler,
 * history sink, client listener). Call the channel from a UI handler or a queued job; never from an inbox handler.
 * Such a rejection surfaces as a `failed` outcome with the library's error code as `reason`.
 *
 * A message whose JSON exceeds `MAX_ADMIN_MESSAGE_BYTES` is not sent: every recipient gets a `failed` outcome with
 * reason `'message-too-large'` (the double gift wrap cannot carry it), checked before the first send.
 *
 * Messages carry link private keys: they are never logged. The only log line is a reason code.
 */
import { getEventHash } from 'nostr-tools/pure';
import type { MarmotClient } from '@941design/marmot';
import type { Rumor } from '@941design/nostr-events/event';
import { APP_INBOX_KINDS } from '../kinds';
import {
  MAX_ADMIN_MESSAGE_BYTES,
  adminMessageByteLength,
  isAdminMessageType,
  type AdminChannel,
  type AdminMessage,
  type AdminSendResult,
  type AdminSendToResult,
  type RecipientOutcome,
} from './adminChannel';

export const ADMIN_CHANNEL_RUMOR_KIND: number = APP_INBOX_KINDS.adminChannel;

/** The slice of `MarmotClient['extensions']` the transport uses. */
type AdminChannelInbox = Pick<MarmotClient['extensions'], 'sendInboxRumor'>;
type Delivery = Awaited<ReturnType<AdminChannelInbox['sendInboxRumor']>>;

export interface AdminChannelTransportV1Deps {
  inbox: AdminChannelInbox;
  /** The own account pubkey (hex): the rumor's author and the one admin `send` never addresses. */
  ownPubkey: string;
  /**
   * The group's CURRENT admins (hex, any case). Read on every call. When the group is not held (or its state cannot be
   * read) the callback MUST reject rather than return `[]`: a rejection makes the channel refuse with
   * `'admin-list-unavailable'`, whereas `[]` reads as "no other admins" and silently drops the message.
   */
  adminsOf: (groupId: string) => Promise<readonly string[]>;
  /** Clock, ms (rumor `created_at` floor, in seconds). */
  now: () => number;
  /** A delivery that did not succeed, or an admin list that could not be read. Receives a reason code only, never a message. */
  onError?: (info: { reason: string; status: RecipientOutcome['status'] | 'refused' }) => void;
}

const HEX_PUBKEY = /^[0-9a-f]{64}$/i;

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createAdminChannelTransportV1: required dependency "${name}" is missing`);
}

function reasonOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'send-threw';
}

function assertMessage(groupId: string, message: AdminMessage): void {
  if (typeof groupId !== 'string' || groupId.length === 0) throw new TypeError('adminChannel: groupId is required');
  if (!message || !isAdminMessageType((message as { type?: unknown }).type)) throw new TypeError('adminChannel: unknown message type');
  if (message.groupId !== groupId) throw new TypeError('adminChannel: message.groupId must equal the groupId argument');
}

export function createAdminChannelTransportV1(deps: AdminChannelTransportV1Deps): AdminChannel {
  if (!deps) throw new TypeError('createAdminChannelTransportV1: dependencies are required');
  requireFn(deps.inbox?.sendInboxRumor, 'inbox.sendInboxRumor');
  requireFn(deps.adminsOf, 'adminsOf');
  requireFn(deps.now, 'now');
  if (typeof deps.ownPubkey !== 'string' || !HEX_PUBKEY.test(deps.ownPubkey)) {
    throw new TypeError('createAdminChannelTransportV1: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const { inbox, adminsOf, now } = deps;
  const ownPubkey = deps.ownPubkey.toLowerCase();
  const onError = deps.onError ?? ((info) => console.error('[marmot/adminChannel] delivery', info));

  /** Current admins, lowercased and de-duplicated; null when the list cannot be read (fail closed: send nothing). */
  const currentAdmins = async (groupId: string): Promise<Set<string> | null> => {
    try {
      const admins = await adminsOf(groupId);
      return new Set(admins.filter((a): a is string => typeof a === 'string' && HEX_PUBKEY.test(a)).map((a) => a.toLowerCase()));
    } catch {
      onError({ reason: 'admin-list-unavailable', status: 'refused' });
      return null;
    }
  };

  const tooLarge = (recipient: string): RecipientOutcome => {
    onError({ reason: 'message-too-large', status: 'failed' });
    return { recipient, status: 'failed', reason: 'message-too-large' };
  };

  const deliver = async (recipient: string, content: string, at: number): Promise<RecipientOutcome> => {
    const unsigned = {
      pubkey: ownPubkey,
      created_at: Math.floor(at / 1000),
      kind: ADMIN_CHANNEL_RUMOR_KIND,
      tags: [['p', recipient]],
      content,
    };
    const rumor: Rumor = { ...unsigned, id: getEventHash(unsigned) };
    let delivery: Delivery;
    try {
      delivery = await inbox.sendInboxRumor({ to: recipient, rumor });
    } catch (error) {
      const reason = reasonOf(error);
      onError({ reason, status: 'failed' });
      return { recipient, status: 'failed', reason };
    }
    if (delivery.status === 'delivered') return { recipient, status: 'delivered' };
    const status = delivery.status === 'retryable' ? 'retryable' : 'failed';
    const reason = typeof delivery.reason === 'string' ? delivery.reason : undefined;
    onError({ reason: reason ?? status, status });
    return { recipient, status, ...(reason ? { reason } : {}) };
  };

  return {
    async send(groupId, message): Promise<AdminSendResult> {
      assertMessage(groupId, message);
      const admins = await currentAdmins(groupId);
      if (!admins) return { outcomes: [], refused: 'admin-list-unavailable' };
      admins.delete(ownPubkey);
      if (adminMessageByteLength(message) > MAX_ADMIN_MESSAGE_BYTES) return { outcomes: [...admins].map(tooLarge) };
      const content = JSON.stringify(message);
      const at = now();
      return { outcomes: await Promise.all([...admins].map((recipient) => deliver(recipient, content, at))) };
    },

    async sendTo(groupId, adminPubkey, message): Promise<AdminSendToResult> {
      assertMessage(groupId, message);
      if (typeof adminPubkey !== 'string' || !HEX_PUBKEY.test(adminPubkey)) throw new TypeError('adminChannel: adminPubkey must be a 64-char hex pubkey');
      const recipient = adminPubkey.toLowerCase();
      if (recipient === ownPubkey) return { status: 'refused', reason: 'self' };
      const admins = await currentAdmins(groupId);
      if (!admins) return { status: 'refused', reason: 'admin-list-unavailable' };
      if (!admins.has(recipient)) return { status: 'refused', reason: 'not-admin' };
      if (adminMessageByteLength(message) > MAX_ADMIN_MESSAGE_BYTES) return { status: 'sent', outcome: tooLarge(recipient) };
      return { status: 'sent', outcome: await deliver(recipient, JSON.stringify(message), now()) };
    },
  };
}
