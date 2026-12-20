import { markMessagingStartup } from '@/src/lib/messagingStartup';
import { connectInboxNdk, connectNdk, useInboxRevision } from '@/src/lib/ndkClient';
import { useEffect, useRef } from 'react';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { initDirectMessageCounts, initPendingContactCounts } from '@/src/lib/unreadStore';
import { readStoredContacts } from '@/src/lib/contacts';
import type { StoredContact } from '@/src/lib/contacts';
import { useSessionSignals } from '@/src/context/MarmotContext';
import { isAllowedDmSenderComposite } from '@/src/lib/blockedPeers';
import { usePeerAccess, useAccountLifetime } from '@/src/context/PeerAccess';

/**
 * Builds the peer list the startup batch scan (`initDirectMessageCounts`)
 * reconciles unread counts for — every stored contact except the local user.
 *
 * Pending contacts are NOT filtered here. `initDirectMessageCounts` drops
 * them itself, at the entrypoint that owns the `directMessages` slice, so the
 * bell cannot light for an unconfirmed pairing regardless of what any caller
 * passes in. Do not re-add the filter here: duplicating it would re-derive the
 * pending predicate at a call site, which the epic's architecture forbids.
 *
 * Exported as a pure function so it can be unit tested directly (this repo's
 * no-jsdom/no-renderHook convention).
 */
export function buildInitDirectMessagePeerList(
  storedContacts: Record<string, StoredContact>,
  ownPubkeyHex: string,
): string[] {
  return Object.keys(storedContacts)
    .filter((pk) => pk.toLowerCase() !== ownPubkeyHex.toLowerCase());
}

export default function DirectMessageNotificationsWatcher() {
  const { hydrated, pubkeyHex, privateKeyHex } = useNostrIdentity();
  const owner = useAccountLifetime();
  const inboxRevision = useInboxRevision();
  const { getDmGroups, whenDmGroupsReady, notifyContactsChanged } = useSessionSignals();

  // Live ref to the contacts change-signal so the long-lived subscription
  // callback can bump it after an inbound-DM rememberContact write without
  // recreating the subscription (epic: contacts-live-updates). Same live-ref
  // pattern as blockedPeersRef below.
  const notifyContactsChangedRef = useRef(notifyContactsChanged);
  useEffect(() => { notifyContactsChangedRef.current = notifyContactsChanged; }, [notifyContactsChanged]);

  const { knownPeersRef, blockedPeersRef } = usePeerAccess();

  useEffect(() => {
    if (!hydrated || !pubkeyHex || !privateKeyHex) return;
    if (typeof window === 'undefined') return;
    if (!globalThis.isSecureContext) return;

    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    const ownPubkey = pubkeyHex;
    const accountSignal = owner.current!.signal;

    void (async () => {
      try {
        const peerPubkeys = buildInitDirectMessagePeerList(readStoredContacts(), ownPubkey);
        // Counts and the relay pools are independent. Wait for all of them
        // before installing the subscription so replay cannot race the scan.
        const [inbox, ndk, { subscribeDirectMessageNotifications }] = await Promise.all([
          connectInboxNdk(privateKeyHex),
          connectNdk(privateKeyHex),
          import('@/src/lib/directMessageNotifications'),
          initDirectMessageCounts(peerPubkeys, ownPubkey, accountSignal),
          initPendingContactCounts(accountSignal),
        ]);
        if (cancelled || accountSignal.aborted) return;
        await Promise.race([
          whenDmGroupsReady(),
          new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
        ]);
        if (cancelled || accountSignal.aborted) return;
        unsubscribe = subscribeDirectMessageNotifications({
          inbox,
          ndk,
          accountSignal,
          ownPubkeyHex: ownPubkey,
          privateKeyHex,
          isAllowedSender: (peer) => isAllowedDmSenderComposite(
            peer,
            getDmGroups(),
            knownPeersRef.current,
            blockedPeersRef.current,
            ownPubkey,
          ),
          onContactChanged: () => notifyContactsChangedRef.current(),
        });
        markMessagingStartup('dm-subscribed');
      } catch (err) {
        console.warn('[DMNotifications] subscribe failed:', err);
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [hydrated, pubkeyHex, privateKeyHex, getDmGroups, whenDmGroupsReady, inboxRevision]);

  return null;
}
