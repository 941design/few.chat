import React from 'react';
import { Flex } from '@chakra-ui/react';

export default function ProfileActions({ children }: { children: React.ReactNode }) {
  return (
    <Flex
      w="full"
      align="center"
      wrap="wrap"
      gap={{ base: 2, sm: 3 }}
      sx={{ '@media (max-width: 30em)': { '& .chakra-button': { px: 2 } } }}
    >
      {children}
    </Flex>
  );
}
