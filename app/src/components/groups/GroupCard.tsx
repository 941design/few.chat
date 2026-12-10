import React, { useEffect, useState } from 'react';
import {
  HStack,
  Text,
  Badge,
} from '@chakra-ui/react';
import type { Group } from '@/src/types';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { loadMessages } from '@/src/lib/marmot/chatPersistence';
import { formatThreadPreviewText } from '@/src/lib/messageEdits/messageActionUi';
import { useUnreadCounts } from '@/src/lib/unreadStore';
import UnreadCountBadge from '@/src/components/UnreadCountBadge';
import ThumbnailCard from '@/src/components/ThumbnailCard';
import GroupThumbnail from '@/src/components/groups/GroupThumbnail';
import { groupCardTotal } from '@/src/lib/notificationCounts';
import { BADGE_ACCENT } from '@/src/lib/badgeAccent';
import { isDeprecated } from '@/src/lib/marmot/deprecatedRow';

type GroupCardProps = {
  group: Group;
};

export default function GroupCard({ group }: GroupCardProps) {
  const copy = useCopy();
  const { chatVersion } = useMarmot();
  // Group card pill = unread messages + pending join requests + invite-link
  // expiries for this group (epic: obsolete-notification-bell, AC-CARD-3). This
  // is a net-new aggregate — the card previously showed only the `counts`
  // (unread messages) slice. The clear semantics per slice are unchanged
  // (opening the chat clears only messages; approving a request / opening
  // manage-links clears those), so opening a group with unread messages AND
  // pending requests drops the pill by only the message count (AC-CLEAR-7).
  const slices = useUnreadCounts();
  // A deprecated group is read-only history and never raises a counter (AC-VIEW-6).
  const deprecated = isDeprecated(group);
  const unreadCount = deprecated ? 0 : groupCardTotal(slices, group.id);
  const memberCount = group.memberPubkeys.length;
  const nearLimit = memberCount >= 45;

  // The session increments chatVersion after persisting group chat changes.
  // Reread the preview even while the list is already open.
  const [previewText, setPreviewText] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadMessages(group.id)
      .then(({ messages }) => {
        if (cancelled) return;
        setPreviewText(formatThreadPreviewText(messages, {
          emptyText: copy.groups.listPreviewEmpty,
          photoText: copy.groups.listPreviewPhoto,
          structuredText: copy.groups.listPreviewStructured,
        }));
      })
      .catch(() => {
        if (!cancelled) setPreviewText(null);
      });
    return () => {
      cancelled = true;
    };
  }, [group.id, chatVersion, copy.groups.listPreviewEmpty, copy.groups.listPreviewPhoto, copy.groups.listPreviewStructured]);

  return (
    <ThumbnailCard
      thumbnail={<GroupThumbnail />}
      title={group.name}
      href={`/groups?id=${group.id}`}
      cardTestId={`group-card-${group.id}`}
      opacity={deprecated ? 0.7 : undefined}
      titleBadge={unreadCount > 0 ? (
        <UnreadCountBadge count={unreadCount} testId={`group-unread-badge-${group.id}`} />
      ) : undefined}
      subline={(
        <>
          <HStack spacing={2} maxW="full" flexWrap="wrap">
            {deprecated && (
              <Badge colorScheme="gray" variant="subtle" data-testid={`group-deprecated-badge-${group.id}`}>
                {copy.groups.deprecatedBadge}
              </Badge>
            )}
            <Badge
              colorScheme={BADGE_ACCENT.memberCount}
              variant="subtle"
              data-testid={`group-member-count-${group.id}`}
            >
              {copy.groups.memberCount(memberCount)}
            </Badge>
            {nearLimit && (
              <Text>
                {copy.groups.softLimitWarning}
              </Text>
            )}
          </HStack>
          {previewText !== null && (
            <Text
              noOfLines={1}
              data-testid={`group-card-preview-${group.id}`}
            >
              {previewText}
            </Text>
          )}
        </>
      )}
    />
  );
}
