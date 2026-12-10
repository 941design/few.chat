import React from 'react';
import { Flex } from '@chakra-ui/react';
import ThemeIcon from '@/src/components/ThemeIcon';

export default function GroupThumbnail() {
  return (
    <Flex
      align="center"
      justify="center"
      boxSize={16}
      flexShrink={0}
      borderWidth="1px"
      borderColor="borderSubtle"
      borderRadius="full"
      bg="surfaceMutedBg"
      color="textMuted"
      data-testid="group-thumbnail"
    >
      <ThemeIcon name="groups" size={28} />
    </Flex>
  );
}
