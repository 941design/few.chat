import { PeerAccessProvider } from '@/src/context/PeerAccess';
import { useEffect, type ReactNode } from 'react';
import type { NavigationState } from './IdentitySession';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { MarmotProvider, useSessionSignals } from '@/src/context/MarmotContext';
import DirectMessageNotificationsWatcher from '@/src/components/DirectMessageNotificationsWatcher';
import PendingPairingIntentWatcher from '@/src/components/PendingPairingIntentWatcher';
import ProfileHealWatcher from '@/src/components/ProfileHealWatcher';
import { IncomingCallWatcher } from '@/src/components/calls/IncomingCallWatcher';
import { IncomingCallModal } from '@/src/components/calls/IncomingCallModal';
import { ActiveCallOverlay } from '@/src/components/calls/ActiveCallOverlay';
import { rememberContactsFromGroups } from '@/src/lib/contacts';
import { useVisibleNotificationCounts } from '@/src/lib/unreadStore';
import { contactsDomainTotal, groupsDomainTotal } from '@/src/lib/notificationCounts';

type SessionProps = {
  children: ReactNode;
  onCounts: (state: Pick<NavigationState, 'groups' | 'contacts'>) => void;
};

function SessionContent({ children, onCounts }: SessionProps) {
  const { pubkeyHex } = useNostrIdentity();
  const { activeGroups: groups, ready, pendingInvitations } = useSessionSignals();
  const counts = useVisibleNotificationCounts();
  const contacts = contactsDomainTotal(counts);
  const groupCount = groupsDomainTotal(counts, pendingInvitations.length);

  useEffect(() => {
    onCounts({ contacts, groups: groupCount });
  }, [onCounts, contacts, groupCount]);

  useEffect(() => {
    if (ready) rememberContactsFromGroups(groups, pubkeyHex);
  }, [groups, pubkeyHex, ready]);

  return (
    <>
      {/* An outgoing subscription must never observe the next account's peer refs. */}
      <PeerAccessProvider key={pubkeyHex}>
        <DirectMessageNotificationsWatcher />
        <ProfileHealWatcher />
        <IncomingCallWatcher />
      </PeerAccessProvider>
      <PendingPairingIntentWatcher />
      <IncomingCallModal />
      {/* Keep the fixed call overlay outside the scrolling chat container. */}
      <ActiveCallOverlay />
      {children}
    </>
  );
}

export default function AccountSession(props: SessionProps) {
  return (
    <MarmotProvider>
      <SessionContent {...props} />
    </MarmotProvider>
  );
}
