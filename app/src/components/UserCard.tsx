import React from 'react';
import { Button, type ButtonProps } from '@chakra-ui/react';
import ThumbnailCard, { CARD_THUMBNAIL_SIZE, type ThumbnailCardProps } from '@/src/components/ThumbnailCard';
import { ProfileAvatarThumb } from '@/src/components/ProfileSummary';
import type { UserProfile } from '@/src/types';

/**
 * The single card used to present a person across the app — contacts, group
 * members, and pending join requests. The avatar has its own column, with
 * the person's name, metadata, and actions alongside it.
 *
 * Action buttons must be one of two categories so the affordance reads
 * consistently everywhere: {@link ConfirmButton} for confirming/affirmative
 * actions (Connect, Make admin, Approve) and {@link RejectButton} for
 * rejecting/destructive ones (Cancel invite, Deny, Remove member). Navigation-
 * only affordances (the view-profile icon) stay neutral ghost buttons and are
 * exempt.
 *
 * The two categories are deliberately asymmetric: affirmative actions are
 * filled (solid) so they read as the encouraged path, while negative actions
 * are a danger *outline* — clearly destructive (red) yet visually secondary,
 * so a reject/remove never competes with the affirmative action for the eye.
 * This danger-outline treatment for negative actions is the app-wide standard
 * (see also `BlockContactButton`'s `danger` reject variant).
 */

/** Filled success (green) button — the "confirming / affirmative" action category. */
export function ConfirmButton(props: ButtonProps) {
  return <Button size="sm" variant="solid" colorScheme="success" {...props} />;
}

/** Danger outline (red) button — the "rejecting / destructive" action category. */
export function RejectButton(props: ButtonProps) {
  return <Button size="sm" variant="outline" colorScheme="danger" {...props} />;
}

type UserCardProps = Pick<
  ThumbnailCardProps,
  'href' | 'cardTestId' | 'subline' | 'headerActions' | 'actions' | 'stackActionsOnMobile' | 'footer'
> & {
  profile: UserProfile;
  fallbackName: string;
  nameTestId?: string;
  nameBadge?: React.ReactNode;
  avatarTestId?: string;
};

export default function UserCard({
  profile,
  fallbackName,
  nameTestId = 'profile-display-name',
  nameBadge,
  avatarTestId,
  ...cardProps
}: UserCardProps) {
  const title = profile.nickname || fallbackName;
  return (
    <ThumbnailCard
      {...cardProps}
      thumbnail={<ProfileAvatarThumb avatar={profile.avatar} displayName={title} size={CARD_THUMBNAIL_SIZE} testId={avatarTestId} />}
      title={title}
      titleTestId={nameTestId}
      titleBadge={nameBadge}
    />
  );
}
