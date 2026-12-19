import { useEffect, type ReactNode } from 'react';
import { Portal } from '@chakra-ui/react';
import type { UserProfile } from '@/src/types';
import { ProfileProvider, useProfile } from '@/src/context/ProfileContext';
import { NostrIdentityProvider, useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { BackupProvider } from '@/src/context/BackupContext';
import { MarmotProvider, useMarmot } from '@/src/context/MarmotContext';
import DirectMessageNotificationsWatcher from '@/src/components/DirectMessageNotificationsWatcher';
import PendingPairingIntentWatcher from '@/src/components/PendingPairingIntentWatcher';
import ProfileHealWatcher from '@/src/components/ProfileHealWatcher';
import { IncomingCallWatcher } from '@/src/components/calls/IncomingCallWatcher';
import { IncomingCallModal } from '@/src/components/calls/IncomingCallModal';
import { CallScreen } from '@/src/components/calls/CallScreen';
import { rememberContactsFromGroups } from '@/src/lib/contacts';
import { useVisibleNotificationCounts } from '@/src/lib/unreadStore';
import { contactsDomainTotal, groupsDomainTotal } from '@/src/lib/notificationCounts';

// The public shell needs only these display values. Keep all account subscriptions
// and the pages that consume them inside a single persistent client boundary.
export type NavigationState = {
  profile: UserProfile;
  backedUp: boolean;
  contacts: number;
  groups: number;
};

type SessionProps = {
  children: ReactNode;
  onNavigation: (state: NavigationState) => void;
};

function SessionContent({ children, onNavigation }: SessionProps) {
  const { profile } = useProfile();
  const { pubkeyHex, backedUp } = useNostrIdentity();
  const { activeGroups: groups, ready, pendingInvitations } = useMarmot();
  const counts = useVisibleNotificationCounts();
  const contacts = contactsDomainTotal(counts);
  const groupCount = groupsDomainTotal(counts, pendingInvitations.length);

  useEffect(() => {
    onNavigation({ profile, backedUp, contacts, groups: groupCount });
  }, [onNavigation, profile, backedUp, contacts, groupCount]);

  useEffect(() => {
    if (ready) rememberContactsFromGroups(groups, pubkeyHex);
  }, [groups, pubkeyHex, ready]);

  return (
    <>
      <DirectMessageNotificationsWatcher />
      <PendingPairingIntentWatcher />
      <ProfileHealWatcher />
      <IncomingCallWatcher />
      <IncomingCallModal />
      {/* Keep the fixed call overlay outside the scrolling chat container. */}
      <Portal><CallScreen /></Portal>
      {children}
    </>
  );
}

export default function AccountSession(props: SessionProps) {
  return (
    <ProfileProvider>
      <NostrIdentityProvider>
        <BackupProvider>
          <MarmotProvider>
            <SessionContent {...props} />
          </MarmotProvider>
        </BackupProvider>
      </NostrIdentityProvider>
    </ProfileProvider>
  );
}
