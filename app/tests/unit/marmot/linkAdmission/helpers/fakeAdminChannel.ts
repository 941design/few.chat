/**
 * FIXTURE-02-001: the permanent in-memory `AdminChannel` double (AC-CHAN-2). Admission tests run against the
 * interface through this double, not against the transport. It enforces the same semantics as the v1 transport
 * (recipients from the current admin list at send time, sender excluded, `sendTo` refuses a non-admin, per-recipient
 * failure isolation), records every send, and delivers a JSON copy of the message (the wire form) to fake receivers.
 *
 *   const net = createFakeAdminNetwork({ adminsOf: (groupId) => admins[groupId] ?? [] });
 *   net.onReceive(B, (from, message) => ...);
 *   await service.run(net.channelFor(A));
 *   expect(net.sent).toHaveLength(...);
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  MAX_ADMIN_MESSAGE_BYTES,
  adminMessageByteLength,
  isAdminMessageType,
  type AdminChannel,
  type AdminMessage,
  type AdminSendResult,
  type AdminSendToResult,
  type RecipientOutcome,
} from '@/src/lib/marmot/linkAdmission/adminChannel';

export interface FakeSent {
  from: string;
  to: string;
  groupId: string;
  message: AdminMessage;
  status: RecipientOutcome['status'];
}

export type FakeReceiver = (from: string, message: AdminMessage) => void | Promise<void>;

export interface FakeAdminNetwork {
  /** Every attempted delivery in order, including failed ones. */
  readonly sent: FakeSent[];
  /** The channel as seen by the account `own`. */
  channelFor(own: string): AdminChannel;
  /** Registers a receiver for deliveries addressed to `pubkey`. */
  onReceive(pubkey: string, receiver: FakeReceiver): void;
  /** Deliveries to `pubkey` now report `failed` and reach no receiver, until `recover`. */
  failFor(pubkey: string, reason?: string): void;
  recover(pubkey: string): void;
}

const lower = (s: string) => s.toLowerCase();
const HEX_PUBKEY = /^[0-9a-f]{64}$/i;

export interface FakeAdminNetworkOptions {
  /** The group's current admins. Throwing models an unreadable group: the channel refuses with `admin-list-unavailable`. */
  adminsOf: (groupId: string) => readonly string[];
  /**
   * A `send` or `sendTo` made from inside a receiver callback (the double's library frame) is ALWAYS reported as
   * `{ status: 'failed', reason: 'reentrant' }` and reaches no receiver, exactly as the v1 transport does when
   * `sendInboxRumor` rejects `reentrant` inside an inbox handler; neither call rejects. The frame follows the receiver's
   * async continuation, so sends the receiver makes after an `await` are still flagged and unrelated concurrent sends
   * are not. The frame is live only until the receiver settles: a send detached from it (a timer the receiver did not
   * await) that fires afterwards is outside the frame and is delivered. This option adds a manual override: when it returns true at call time the call is treated the same way.
   */
  inLibraryFrame?: () => boolean;
}

export function createFakeAdminNetwork(opts: FakeAdminNetworkOptions): FakeAdminNetwork {
  const sent: FakeSent[] = [];
  const receivers = new Map<string, FakeReceiver[]>();
  const failing = new Map<string, string>();
  const frame = new AsyncLocalStorage<{ live: boolean }>();

  const deliver = async (from: string, to: string, groupId: string, message: AdminMessage): Promise<RecipientOutcome> => {
    const failure = frame.getStore()?.live === true || opts.inLibraryFrame?.() ? 'reentrant' : failing.get(to);
    // The wire form: what a receiver sees is a JSON copy, never the sender's object.
    const copy = JSON.parse(JSON.stringify(message)) as AdminMessage;
    sent.push({ from, to, groupId, message: copy, status: failure ? 'failed' : 'delivered' });
    if (failure) return { recipient: to, status: 'failed', reason: failure };
    for (const receiver of receivers.get(to) ?? []) {
      // The frame object is flipped dead when the receiver settles, as the real library's reentrancy guard does: work the
      // receiver detached (a timer, an unawaited promise) inherits the store but finds it no longer live.
      const f = { live: true };
      try { await frame.run(f, () => receiver(from, JSON.parse(JSON.stringify(message)) as AdminMessage)); } catch { /* a receiver fault is not the sender's failure */ } finally { f.live = false; }
    }
    return { recipient: to, status: 'delivered' };
  };

  const check = (groupId: string, message: AdminMessage) => {
    if (typeof groupId !== 'string' || groupId.length === 0) throw new TypeError('adminChannel: groupId is required');
    if (!message || !isAdminMessageType((message as { type?: unknown }).type)) throw new TypeError('adminChannel: unknown message type');
    if (message.groupId !== groupId) throw new TypeError('adminChannel: message.groupId must equal the groupId argument');
  };

  /** Current admins, lowercased and de-duplicated, malformed entries dropped; null when `adminsOf` throws. */
  const currentAdmins = (groupId: string): Set<string> | null => {
    try {
      return new Set(opts.adminsOf(groupId).filter((a) => typeof a === 'string' && HEX_PUBKEY.test(a)).map(lower));
    } catch {
      return null;
    }
  };
  const tooLarge = (message: AdminMessage) => adminMessageByteLength(message) > MAX_ADMIN_MESSAGE_BYTES;
  const oversize = (to: string): RecipientOutcome => ({ recipient: to, status: 'failed', reason: 'message-too-large' });

  return {
    sent,
    channelFor(ownRaw) {
      const own = lower(ownRaw);
      return {
        async send(groupId, message): Promise<AdminSendResult> {
          check(groupId, message);
          const admins = currentAdmins(groupId);
          if (!admins) return { outcomes: [], refused: 'admin-list-unavailable' };
          admins.delete(own);
          // Like the transport: an oversize message is refused for every recipient before anything is sent.
          if (tooLarge(message)) return { outcomes: [...admins].map(oversize) };
          return { outcomes: await Promise.all([...admins].map((to) => deliver(own, to, groupId, message))) };
        },
        async sendTo(groupId, adminPubkey, message): Promise<AdminSendToResult> {
          check(groupId, message);
          if (typeof adminPubkey !== 'string' || !HEX_PUBKEY.test(adminPubkey)) throw new TypeError('adminChannel: adminPubkey must be a 64-char hex pubkey');
          const to = lower(adminPubkey);
          if (to === own) return { status: 'refused', reason: 'self' };
          const admins = currentAdmins(groupId);
          if (!admins) return { status: 'refused', reason: 'admin-list-unavailable' };
          if (!admins.has(to)) return { status: 'refused', reason: 'not-admin' };
          if (tooLarge(message)) return { status: 'sent', outcome: oversize(to) };
          return { status: 'sent', outcome: await deliver(own, to, groupId, message) };
        },
      };
    },
    onReceive(pubkey, receiver) {
      const key = lower(pubkey);
      receivers.set(key, [...(receivers.get(key) ?? []), receiver]);
    },
    failFor(pubkey, reason = 'publish-refused') { failing.set(lower(pubkey), reason); },
    recover(pubkey) { failing.delete(lower(pubkey)); },
  };
}
