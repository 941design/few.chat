import React from 'react';
import { IconButton } from '@chakra-ui/react';
import NextLink from 'next/link';
import ThemeIcon from '@/src/components/ThemeIcon';
import { useCopy } from '@/src/context/LanguageContext';

export function groupSettingsHref(groupId: string) {
  return `/groups?id=${encodeURIComponent(groupId)}&settings=1`;
}

export default function GroupSettingsButton({ groupId }: { groupId: string }) {
  const copy = useCopy();
  return (
    <NextLink href={groupSettingsHref(groupId)} passHref legacyBehavior>
      <IconButton
        as="a"
        aria-label={copy.groups.settings}
        icon={<ThemeIcon name="settings" size={18} />}
        variant="ghost"
        size="sm"
        flexShrink={0}
        data-testid="group-settings-btn"
      />
    </NextLink>
  );
}
