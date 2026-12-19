import AvatarThumbnail from '@/src/components/AvatarThumbnail';
import React from 'react';
import {
  Box,
  HStack,
  Text,
} from '@chakra-ui/react';
import type { UserProfile } from '@/src/types';

type ProfileSummaryProps = {
  profile: UserProfile;
  /**
   * Shown as the display name when the profile has no nickname. For the signed-in
   * user this is the localized "You"/"Du" placeholder; for a contact it is the
   * truncated npub.
   */
  fallbackName: string;
  size?: 'sm' | 'md';
  /**
   * Overrides the display-name element's `data-testid`. Defaults to
   * `profile-display-name`. Group member rows pass a per-member id
   * (`member-name-<pubkeyPrefix>`) so their existing test hooks survive the
   * migration onto this shared summary.
   */
  nameTestId?: string;
  /** Overrides the avatar wrapper's `data-testid` (default `profile-avatar-thumb`). */
  avatarTestId?: string;
  /**
   * Render the avatar alone, dropping the display-name element. Used by the
   * mobile header where the avatar is a compact shorthand for the profile and
   * there is no room for the name. `alt` still carries the name for a11y.
   */
  hideName?: boolean;
  truncateName?: boolean;
};

export default function ProfileSummary({
  profile,
  fallbackName,
  size = 'md',
  nameTestId = 'profile-display-name',
  avatarTestId = 'profile-avatar-thumb',
  hideName = false,
  truncateName = false,
}: ProfileSummaryProps) {
  const displayName = profile.nickname || fallbackName;
  const avatarSize = size === 'sm' ? '44px' : '64px';
  const nameSize = size === 'sm' ? 'sm' : 'lg';

  return (
    <HStack spacing={size === 'sm' ? 2 : 4} align="center">
      <ProfileAvatarThumb
        avatar={profile.avatar}
        displayName={displayName}
        size={avatarSize}
        fontSize={nameSize}
        testId={avatarTestId}
      />
      {!hideName && (
        <Text minW={0} isTruncated={truncateName} title={truncateName ? displayName : undefined} fontWeight="bold" fontSize={nameSize} overflowWrap="anywhere" data-testid={nameTestId}>
          {displayName}
        </Text>
      )}
    </HStack>
  );
}

export function ProfileAvatarThumb({
  avatar,
  displayName,
  size,
  fontSize = 'lg',
  testId = 'profile-avatar-thumb',
}: {
  avatar: UserProfile['avatar'];
  displayName: string;
  size: string;
  fontSize?: 'sm' | 'lg';
  testId?: string;
}) {
  return (
    <Box
      boxSize={size}
      borderRadius="full"
      overflow="hidden"
      bg="surfaceMutedBg"
      display="flex"
      alignItems="center"
      justifyContent="center"
      borderWidth="1px"
      borderColor="borderSubtle"
      flexShrink={0}
      data-testid={testId}
    >
      {avatar ? (
        <AvatarThumbnail src={avatar.imageUrl} sizes={size} alt={displayName} boxSize="full" objectFit="cover" />
      ) : (
        <Text fontWeight="bold" color="textMuted" fontSize={fontSize}>
          {displayName.slice(0, 1).toUpperCase()}
        </Text>
      )}
    </Box>
  );
}
