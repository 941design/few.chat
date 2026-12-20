import { useEffect, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useNavigationUpdates } from '@/src/context/NavigationContext';
import { ProfileProvider, useProfile } from '@/src/context/ProfileContext';
import { NostrIdentityProvider, useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { BackupProvider } from '@/src/context/BackupContext';
import { yieldBeforeMount } from '@/src/lib/messagingStartup';
import ReloadSession from './ReloadSession';

const AccountSession = dynamic(() => import('./AccountSession').then(yieldBeforeMount), {
  ssr: false,
  loading: ({ error }) => error ? <ReloadSession /> : null,
});

type Props = { children: ReactNode };

// Make the avatar available as soon as the profile loads. The messaging
// boundary fills in unread counts independently and persists across routes.
function IdentityContent({ children }: Props) {
  const { profile, hydrated } = useProfile();
  const { backedUp } = useNostrIdentity();
  const { reportAccount } = useNavigationUpdates();
  useEffect(() => () => reportAccount(null), [reportAccount]);
  useEffect(() => {
    if (hydrated) reportAccount({ profile, backedUp });
  }, [hydrated, reportAccount, profile, backedUp]);

  return <AccountSession>{children}</AccountSession>;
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
