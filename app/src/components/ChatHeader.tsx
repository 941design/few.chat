import React from 'react';
import { Flex, Heading, HStack } from '@chakra-ui/react';

type ChatHeaderProps = {
  avatar: React.ReactNode;
  avatarTestId: string;
  title: React.ReactNode;
  children: React.ReactNode;
};

export default function ChatHeader({ avatar, avatarTestId, title, children }: ChatHeaderProps) {
  return (
    <Flex align="center" gap={3} flexShrink={0}>
      <Flex
        boxSize="56px"
        flexShrink={0}
        align="center"
        justify="center"
        borderRadius="full"
        overflow="hidden"
        bg="surfaceMutedBg"
        color="textMuted"
        borderWidth="1px"
        borderColor="borderSubtle"
        data-testid={avatarTestId}
      >
        {avatar}
      </Flex>
      <Heading as="h1" size="xl" noOfLines={1} minW={0} flex="1">
        {title}
      </Heading>
      <HStack spacing={2} flexShrink={0}>
        {children}
      </HStack>
    </Flex>
  );
}
