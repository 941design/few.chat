/**
 * Global incoming-DM watcher that drives the notification bell.
 *
 * Subscribes to all kind-4 events (NIP-04 legacy DMs) AND kind-1059 events
 * (NIP-17 gift-wrapped DMs) targeting the local pubkey. For each new event
 * from a non-self sender that postdates the peer's last-read timestamp, it
 * increments the unread direct-message count and remembers the contact.
 *
 * The subscription runs even when no contact chat is open — that's the whole
 * point: a DM should ring the bell whether or not the user has the thread
 * mounted. ContactChat keeps its own subscription for live message rendering;
 * the unread store dedups via lastRead timestamp + in-memory seen-id sets.
 *
 * Dedup keys per path (D7):
 *   kind-4   → event id  (outer event = the DM itself)
 *   kind-1059 → inner rumor id (outer id changes per relay redelivery;
 *              rumor id is stable across redeliveries)
 */

import type NDK from '@nostr-dev-kit/ndk';
import {
  CHAT_MESSAGE_KIND,
  DIRECT_MESSAGE_KIND,
  GIFT_WRAP_KIND,
  decryptDirectPayload,
  directConversationId,
  parseDirectPayload,
} from '@/src/lib/directMessages';
import { invalidateGiftHistory } from './dmHistory';
import { openDmPlaneRumor } from '@/src/lib/dmPlaneRumor';
import { DELETE_EDIT_RUMOR_KIND, hasEditMarkerTag } from '@/src/lib/messageEdits/rumor';
import { applyDeleteEditSignal, resolvePendingSignalsForSlot } from '@/src/lib/messageEdits/api';
import { appendMessage } from '@/src/lib/marmot/chatPersistence';
import { createLogger } from '@/src/lib/logger';
import {
  getDirectMessageLastReadAt,
  incrementDirectMessage,
  incrementPendingContact,
  trackHeldDirectMessageWrite,
} from '@/src/lib/unreadStore';
import { isPendingConfirmation, rememberContact } from '@/src/lib/contacts';
import { isActiveView } from '@/src/lib/activeViewStore';
import { announcePairedProfile, handleAuthenticatedPairingAck, PAIRING_ACK_KIND } from '@/src/lib/pairing/pairingAck';
import { notifyStoreChangedLocally } from '@/src/lib/crossTab';
import { isDeviceWipeFenced } from '@/src/lib/deviceWipeLock';
import { DEVICE_WIPE_STARTED_EVENT, getDeviceResetGeneration } from '@/src/lib/storage';

const logger = createLogger('dm');

export type IncomingDmEvent = {
  id?: string;
  pubkey?: string;
  created_at?: number;
  /** Encrypted NIP-04 payload — needed to retain the DM. */
  content?: string;
};

// Save the first delivery so opening a thread does not depend on relay replay.
// appendMessage deduplicates against ContactChat's history and live subscriptions.
async function retainInboundDm(
  peer: string,
  meta: { id: string; senderPubkey: string; createdAtMs: number },
  parsed: ReturnType<typeof parseDirectPayload>,
  signal?: AbortSignal,
): Promise<{ id: string; createdAtMs: number } | null> {
  if (!parsed) return null;
  const threadId = directConversationId(peer);
  const message = {
    id: meta.id,
    content: parsed.content,
    senderPubkey: meta.senderPubkey,
    groupId: threadId,
    createdAt: meta.createdAtMs,
    ...(parsed.attachments ? { attachments: parsed.attachments } : {}),
  };
  const inserted = await appendMessage(threadId, message, signal);
  if (signal?.aborted || isDeviceWipeFenced()) return null;
  // A delete or edit can arrive before its original even in a closed thread.
  if (inserted || isActiveView('dm', peer)) {
    await resolvePendingSignalsForSlot({ kind: 'dm', peerPubkeyHex: peer }, meta.id, peer);
    if (!signal?.aborted && !isDeviceWipeFenced() && isActiveView('dm', peer)) notifyStoreChangedLocally('chat', threadId);
  }
  return { id: meta.id, createdAtMs: meta.createdAtMs };
}

type NotificationRelays =
  | { ndk?: never; inbox: Pick<NDK, 'subscribe'>; getPublisher: () => Promise<NDK>; accountSignal: AbortSignal }
  | { ndk: NDK; getPublisher?: never; inbox?: Pick<NDK, 'subscribe'>; accountSignal?: AbortSignal };

/**
 * Subscribe to inbound DMs (kind-4 NIP-04 and kind-1059 NIP-17 gift wraps)
 * and bump the notification bell for each new message from a non-self sender.
 *
 * @param params.ndk              Established NDK when the caller provides the publisher directly.
 * @param params.getPublisher     Connect only for a newly admitted pairing reply.
 * @param params.inbox            Authenticated reader when separate from the publisher.
 * @param params.ownPubkeyHex     The local user's hex pubkey.
 * @param params.privateKeyHex    The local user's hex private key. Required to
 *                                unwrap NIP-17 gift wraps. Obtained from
 *                                `useNostrIdentity()` in the watcher component.
 * @param params.isAllowedSender  Whitelist accessor injected by the caller
 *                                (AC-SEC-3, AC-SEC-5). Returns `true` only for
 *                                peers that share at least one MLS group with
 *                                the local user. Stranger events are dropped
 *                                before any side-effect (rememberContact,
 *                                incrementDirectMessage, dedup-set population).
 */
export function subscribeDirectMessageNotifications(params: NotificationRelays & {
  ownPubkeyHex: string;
  privateKeyHex: string;
  isAllowedSender: (peer: string) => boolean;
  /**
   * Called after an inbound DM writes a contact record via `rememberContact`
   * (a newly-remembered peer or a refreshed `lastSeenAt`). The always-mounted
   * contacts surfaces subscribe to this so the list re-derives from
   * localStorage without a reload (epic: contacts-live-updates). Optional so
   * existing callers/tests that omit it are unaffected.
   */
  onContactChanged?: () => void;
}): () => void {
  const inbox = params.getPublisher ? params.inbox : params.inbox ?? params.ndk;
  const { ownPubkeyHex, privateKeyHex, isAllowedSender, onContactChanged } = params;
  const ownLower = ownPubkeyHex.toLowerCase();
  // Stopping NDK subscriptions cannot cancel an already-running async handler.
  let stopped = false;
  const generation = getDeviceResetGeneration();
  const inactive = () => params.accountSignal?.aborted || isDeviceWipeFenced();

  // kind-4 dedup key: event id (the outer event is the DM itself)
  const seenMessageIds = new Set<string>();

  // kind-1059 dedup key: inner rumor id (outer id changes per relay redelivery)
  const seenRumorIds = new Set<string>();

  async function receive(
    peer: string, id: string | undefined, createdAtMs: number,
    payload: (() => ReturnType<typeof parseDirectPayload> | ReturnType<typeof decryptDirectPayload>) | null,
  ) {
    const pending = isPendingConfirmation(peer);
    if (!pending && !isActiveView('dm', peer)) incrementDirectMessage(peer, id);
    if (!id || !payload) return;
    const write = (async () => {
      try {
        const parsed = await payload();
        if (inactive() || !isAllowedSender(peer)) return null;
        return await retainInboundDm(peer, { id, senderPubkey: peer, createdAtMs }, parsed, params.accountSignal);
      } catch {
        logger.info('dm:retain-failed', { pubkey: peer.slice(0, 8) });
        return null;
      }
    })();
    // Register before yielding so a concurrent confirmation waits for the write.
    if (pending) trackHeldDirectMessageWrite(peer, write);
    await write;
  }

  // ── kind-4 handler ──────────────────────────────────────────────────────────
  const kind4Sub = inbox.subscribe({
    kinds: [DIRECT_MESSAGE_KIND],
    '#p': [ownPubkeyHex],
  });

  const kind4Handler = async (event: IncomingDmEvent) => {
    // A device wipe is pending: whatever arrives now must not outlive it.
    if (stopped || inactive()) return;
    const peer = (event.pubkey ?? '').toLowerCase();
    if (!peer || peer === ownLower) return;
    // AC-SEC-3/4: gate before dedup-set population and all side-effects.
    // Stranger events must NOT occupy a seenMessageIds slot — a later member
    // re-delivery of the same event id must not be falsely deduped.
    if (!isAllowedSender(peer)) {
      logger.info('dm:walled-garden-drop', { pubkey: peer.slice(0, 8), kind: 4 });
      return;
    }
    if (event.id && seenMessageIds.has(event.id)) return;
    if (event.id) seenMessageIds.add(event.id);
    const createdMs = (event.created_at ?? 0) * 1000;
    if (createdMs <= getDirectMessageLastReadAt(peer)) return;
    rememberContact(peer);
    // Contacts list re-derives live on this write (epic: contacts-live-updates).
    onContactChanged?.();
    const { id, content } = event;
    await receive(peer, id, createdMs, content ? () => decryptDirectPayload(content, privateKeyHex, peer) : null);
  };

  kind4Sub.on?.('event', kind4Handler);

  // ── kind-1059 handler ────────────────────────────────────────────────────────
  const kind1059Sub = inbox.subscribe({
    kinds: [GIFT_WRAP_KIND],
    '#p': [ownPubkeyHex],
  });

  // NDKEvent is the actual event type emitted by ndk.subscribe()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const kind1059Handler = async (event: any) => {
    try {
      if (stopped || inactive()) return;
      invalidateGiftHistory(inbox, ownPubkeyHex);
      // openDmPlaneRumor (unwrapAndOpen) wants a NostrEvent shape (created_at: number).
      // NDKEvent has created_at?: number; supply a fallback rather than narrow upstream.
      const rumor = await openDmPlaneRumor(
        { ...event, created_at: event.created_at ?? Math.floor(Date.now() / 1000) },
        privateKeyHex,
      );
      if (!rumor) return;
      // Unwrapping is async; a wipe may have started meanwhile. Drop with no side effects.
      if (inactive()) return;

      // Pairing acknowledgements admit new contacts, so they must be handled
      // before the DM sender whitelist and without treating them as messages.
      if (rumor.kind === PAIRING_ACK_KIND) {
        const result = await handleAuthenticatedPairingAck(rumor, privateKeyHex, {
          ndk: params.ndk,
          signal: params.accountSignal,
        });
        if (inactive()) return;
        if (result.status === 'admitted') {
          incrementPendingContact(result.senderPubkeyHex);
          notifyStoreChangedLocally('known');
          onContactChanged?.();
          // Same-account reconnects replace the reader, but update the
          // publisher in place. Replay cannot repeat an admitted reply.
          if (params.getPublisher) {
            await announcePairedProfile(
              result.senderPubkeyHex, privateKeyHex, params.getPublisher, params.accountSignal,
            );
          }
        }
        return;
      }

      if (rumor.kind !== CHAT_MESSAGE_KIND && rumor.kind !== DELETE_EDIT_RUMOR_KIND) return;

      const peer = rumor.pubkey.toLowerCase();
      if (peer === ownLower) return;

      // AC-SEC-5: gate before dedup-set population and all side-effects.
      // Stranger events must NOT occupy a seenRumorIds slot — a later member
      // re-delivery of the same rumor id must not be falsely deduped.
      if (!isAllowedSender(peer)) {
        logger.info('dm:walled-garden-drop', { pubkey: peer.slice(0, 8), kind: 1059 });
        return;
      }

      // Edits can carry the original timestamp. Apply them and deletions
      // before the unread cutoff, without creating a message or ringing the bell.
      if (rumor.kind === DELETE_EDIT_RUMOR_KIND || hasEditMarkerTag(rumor.tags)) {
        const result = await applyDeleteEditSignal({ kind: 'dm', peerPubkeyHex: peer }, rumor, undefined, {
          cancelled: () => inactive() || getDeviceResetGeneration() !== generation || !isAllowedSender(peer),
        });
        if (!inactive() && isActiveView('dm', peer) && (result.kind === 'delete' || result.kind === 'edit')) {
          notifyStoreChangedLocally('chat', directConversationId(peer));
        }
        return;
      }

      const createdMs = rumor.created_at * 1000;
      if (createdMs <= getDirectMessageLastReadAt(peer)) return;

      if (seenRumorIds.has(rumor.id)) return;
      seenRumorIds.add(rumor.id);

      rememberContact(peer);
      // Contacts list re-derives live on this write (epic: contacts-live-updates).
      onContactChanged?.();
      await receive(peer, rumor.id, createdMs, () => parseDirectPayload(rumor.content));
    } catch {
      // Foreign key, not addressed to us, malformed — silently skip per D3.
      logger.info('dm:unwrap-failed', { eventId: (event as any).id ?? 'unknown', reason: 'unwrap-threw' });
    }
  };

  kind1059Sub.on?.('event', kind1059Handler);

  // ── cleanup ──────────────────────────────────────────────────────────────────
  const stopSubscriptions = () => {
    if (stopped) return;
    stopped = true;
    try {
      kind4Sub.stop?.();
    } catch {
      // non-fatal
    }
    try {
      kind1059Sub.stop?.();
    } catch {
      // non-fatal
    }
  };

  // Stop listening as soon as a device wipe starts in this tab (the fence in the
  // handlers is the guarantee; this just releases the relay subscriptions).
  const onWipeStarted = () => stopSubscriptions();
  if (typeof window !== 'undefined') window.addEventListener?.(DEVICE_WIPE_STARTED_EVENT, onWipeStarted);

  return () => {
    if (typeof window !== 'undefined') window.removeEventListener?.(DEVICE_WIPE_STARTED_EVENT, onWipeStarted);
    stopSubscriptions();
  };
}
