/**
 * Carriage of the admission proof to the requester (module `admission-proof`; AC-JOIN-1).
 *
 * One addressed rumor of kind `APP_INBOX_KINDS.admissionProof`, authored by the approving admin's own account, with one
 * `p` tag naming the requester and the proof as its JSON content, handed to the library's `extensions.sendInboxRumor`
 * (one NIP-59 gift wrap to the requester's inbox relays, account-signer parity: NIP-07 / NIP-46 accounts have no raw
 * key). The proof itself is the link-key-signed event's signature carried as content INSIDE this account-authored rumor.
 *
 * A requester-addressed send, so it is a sibling of `joinRequestSender.ts` and `invitations/inviteContext.ts` (clients of
 * the library inbox by design), not of the admin channel: the admin channel carries link private keys between admins,
 * this carries one signature to the requester. It lives outside `linkAdmission/` so the admin-channel source scan
 * (only the v1 transport touches `sendInboxRumor` there) stays true.
 *
 * Choice of carriage (documented decision): a NEW inbox kind (21066), not an extension of the invite-context kind (21064).
 * The invite context is held only for a sender who sponsors a pending invitation of the group and is dropped otherwise,
 * so a proof that arrives BEFORE its Welcome (AC-JOIN-3) would have to be parked by a store that exists for another
 * purpose. A dedicated kind has its own handler and persists straight into the outbound record, in either order.
 *
 * Re-entrancy: `sendInboxRumor` rejects `reentrant` inside a library frame; call from a queued job (the approval's job).
 * Never logs the content.
 */
import { getEventHash } from 'nostr-tools/pure';
import type { Rumor } from '@941design/nostr-events/event';
import { APP_INBOX_KINDS } from './kindRegistryInputs';

interface AdmissionProofInbox {
  sendInboxRumor: (input: { readonly to: string; readonly rumor: Rumor }) => Promise<{ readonly status: 'delivered' | 'retryable' | 'failed'; readonly reason?: string }>;
}

interface AdmissionProofSenderDeps {
  inbox: AdmissionProofInbox;
  /** The own account pubkey (hex): the rumor's author. */
  ownPubkey: string;
  /** Clock, ms (rumor `created_at` is its floor in seconds). */
  now: () => number;
}

export function createAdmissionProofSender(deps: AdmissionProofSenderDeps): {
  /** Gift-wraps `content` (a built proof) to `to`. Resolves with the library's delivery; rejects on a thrown send. */
  send: (to: string, content: string) => ReturnType<AdmissionProofInbox['sendInboxRumor']>;
} {
  if (!deps) throw new TypeError('createAdmissionProofSender: dependencies are required');
  if (typeof deps.inbox?.sendInboxRumor !== 'function') throw new TypeError('createAdmissionProofSender: required dependency "inbox.sendInboxRumor" is missing');
  if (typeof deps.now !== 'function') throw new TypeError('createAdmissionProofSender: required dependency "now" is missing');
  if (typeof deps.ownPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(deps.ownPubkey)) {
    throw new TypeError('createAdmissionProofSender: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const { inbox, now } = deps;
  const ownPubkey = deps.ownPubkey.toLowerCase();
  return {
    send(to, content) {
      const recipient = to.toLowerCase();
      const unsigned = {
        pubkey: ownPubkey,
        created_at: Math.floor(now() / 1000),
        kind: APP_INBOX_KINDS.admissionProof as number,
        tags: [['p', recipient]],
        content,
      };
      const rumor: Rumor = { ...unsigned, id: getEventHash(unsigned) };
      return inbox.sendInboxRumor({ to: recipient, rumor });
    },
  };
}
