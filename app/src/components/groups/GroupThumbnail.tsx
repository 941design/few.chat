import React from 'react';
import { Flex } from '@chakra-ui/react';
import ThemeIcon from '@/src/components/ThemeIcon';
import { CARD_THUMBNAIL_SIZE } from '@/src/components/ThumbnailCard';

export default function GroupThumbnail({ size = CARD_THUMBNAIL_SIZE }: { size?: string }) {
  return (
    <Flex
      align="center"
      justify="center"
      boxSize={size}
      flexShrink={0}
      borderWidth="1px"
      borderColor="borderSubtle"
      borderRadius="full"
      bg="surfaceMutedBg"
      color="textMuted"
      data-testid="group-thumbnail"
    >
      <ThemeIcon name="groups" size={33} />
    </Flex>
  );
}
