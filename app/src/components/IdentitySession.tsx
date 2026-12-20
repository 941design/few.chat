import { useCallback, useEffect, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import type { UserProfile } from '@/src/types';
import { ProfileProvider, useProfile } from '@/src/context/ProfileContext';
import { NostrIdentityProvider, useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { BackupProvider } from '@/src/context/BackupContext';
import { yieldBeforeMount } from '@/src/lib/messagingStartup';
import ReloadSession from './ReloadSession';

const AccountSession = dynamic(() => import('./AccountSession').then(yieldBeforeMount), {
  ssr: false,
  loading: ({ error }) => error ? <ReloadSession /> : null,
});

export type NavigationState = {
  profile: UserProfile;
  backedUp: boolean;
  contacts: number;
  groups: number;
};

type Props = {
  children: ReactNode;
  onNavigation: (state: NavigationState) => void;
};

// Make the avatar available as soon as the profile loads. The messaging
// boundary fills in unread counts independently and persists across routes.
function IdentityContent({ children, onNavigation }: Props) {
  const { profile, hydrated } = useProfile();
  const { backedUp } = useNostrIdentity();
  const [counts, setCounts] = useState({ contacts: 0, groups: 0 });
  // The initial empty inbox already matches the public navigation.
  const onCounts = useCallback((next: typeof counts) => {
    setCounts(previous => previous.contacts === next.contacts && previous.groups === next.groups ? previous : next);
  }, []);
  useEffect(() => {
    if (hydrated) onNavigation({ profile, backedUp, ...counts });
  }, [hydrated, onNavigation, profile, backedUp, counts]);

  return <AccountSession onCounts={onCounts}>{children}</AccountSession>;
}

export default function IdentitySession(props: Props) {
  return (
    <ProfileProvider>
      <NostrIdentityProvider>
        <BackupProvider>
          <IdentityContent {...props} />
        </BackupProvider>
      </NostrIdentityProvider>
    </ProfileProvider>
  );
}
