import React from 'react';
import { Box, Divider, Flex, Heading } from '@chakra-ui/react';

export function OverviewHeader({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Box mb={6}>
      <Heading as="h1" size="xl" mb={6}>{title}</Heading>
      {children}
      <Divider mt={6} />
    </Box>
  );
}

export function OverviewActions({ children }: { children: React.ReactNode }) {
  return (
    <Flex gap={3} wrap="wrap" direction={{ base: 'column', sm: 'row' }} align="start">
      {children}
    </Flex>
  );
}
