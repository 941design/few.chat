import { memo } from 'react';
import { Box, Link } from '@chakra-ui/react';
import NextLink from 'next/link';
import { useNavigationAccount, useNavigationCounts } from '@/src/context/NavigationContext';
import { useCopy } from '@/src/context/LanguageContext';
import ProfileSummary from './ProfileSummary';

const placements = {
  desktop: { suffix: 'nav-badge', style: { position: 'absolute', top: '1', right: '1' } },
  menu: { suffix: 'nav-badge-mobile', style: {} },
  tab: { suffix: 'bottomnav-badge', style: { position: 'absolute', top: '-4px', right: '-8px' } },
} as const;

export const NavigationBadge = memo(function NavigationBadge({ domain, placement }: {
  domain: 'contacts' | 'groups';
  placement: keyof typeof placements;
}) {
  const count = useNavigationCounts()[domain];
  if (!(count > 0)) return null;
  const { suffix, style } = placements[placement];
  return (
    <Box
      as="span"
      {...style}
      display="inline-flex"
      alignItems="center"
      justifyContent="center"
      bg="orange.500"
      color="white"
      fontSize="2xs"
      fontWeight="bold"
      lineHeight="1"
      minW="16px"
      h="16px"
      borderRadius="full"
      px="4px"
      data-testid={domain + '-' + suffix}
    >
      {count > 99 ? '99+' : count}
    </Box>
  );
});

const backupIds = {
  desktop: 'gear-backup-dot',
  toggle: 'mobile-menu-backup-dot',
  menu: 'mobile-nav-settings-backup-dot',
};

export const BackupDot = memo(function BackupDot({ placement }: { placement: keyof typeof backupIds }) {
  const account = useNavigationAccount();
  const copy = useCopy();
  if (!account || account.backedUp) return null;
  return (
    <Box
      as="span"
      {...(placement === 'menu' ? {} : { position: 'absolute' as const, top: '6px', right: '6px' })}
      w="8px"
      h="8px"
      borderRadius="full"
      bg="orange.400"
      aria-label={copy.layout.backupNeededLabel}
      data-testid={backupIds[placement]}
      pointerEvents={placement === 'toggle' ? 'none' : undefined}
    />
  );
});

const profileStyles = {
  desktop: { display: 'var(--header-profile, none)', minW: 0, maxW: '30vw' },
  avatar: {
    display: 'var(--header-avatar, inline-flex)',
    alignItems: 'center',
    borderRadius: 'full',
    _focusVisible: { boxShadow: 'outline' },
    'data-testid': 'mobile-header-profile-avatar',
  },
  menu: {
    display: 'block',
    mb: 3,
    p: 3,
    borderRadius: 'lg',
    bg: 'surfaceMutedBg',
    'data-testid': 'mobile-header-profile-chip',
  },
} as const;

export const ProfileLink = memo(function ProfileLink({ placement, onClose }: {
  placement: keyof typeof profileStyles;
  onClose?: () => void;
}) {
  const account = useNavigationAccount();
  const copy = useCopy();
  const avatarOnly = placement === 'avatar';
  const desktop = placement === 'desktop';
  const summary = (
    <ProfileSummary
      profile={account?.profile ?? { nickname: '', avatar: null }}
      fallbackName={copy.layout.profileNamePlaceholder}
      size="sm"
      truncateName={!avatarOnly}
      hideName={avatarOnly}
    />
  );
  // Reserve the profile's place without showing a placeholder before hydration.
  return (
    <NextLink prefetch={false} href="/profile" passHref legacyBehavior>
      <Link
        visibility={account ? undefined : 'hidden'}
        _hover={{ textDecoration: 'none' }}
        onClick={onClose}
        aria-label={avatarOnly ? copy.layout.nav.profile : undefined}
        {...profileStyles[placement]}
      >
        {desktop ? (
          <Box px={2} py={1} borderWidth="1px" borderRadius="full" borderColor="borderSubtle"
            bg="surfaceMutedBg" data-testid="header-profile-chip">
            {summary}
          </Box>
        ) : summary}
      </Link>
    </NextLink>
  );
});
