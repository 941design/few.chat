import React from 'react';
import { Box, Flex, HStack, LinkBox, LinkOverlay, Text, VStack } from '@chakra-ui/react';
import NextLink from 'next/link';

export const CARD_THUMBNAIL_SIZE = '76px';

export type ThumbnailCardProps = {
  thumbnail: React.ReactNode;
  title: string;
  titleTestId?: string;
  titleBadge?: React.ReactNode;
  href?: string;
  headingTestId?: string;
  cardTestId?: string;
  opacity?: number;
  subline?: React.ReactNode;
  headerActions?: React.ReactNode;
  actions?: React.ReactNode;
  stackActions?: boolean;
  stackActionsOnMobile?: boolean;
  footer?: React.ReactNode;
};

export default function ThumbnailCard({
  thumbnail,
  title,
  titleTestId,
  titleBadge,
  href,
  headingTestId,
  cardTestId,
  opacity,
  subline,
  headerActions,
  actions,
  stackActions = false,
  stackActionsOnMobile = false,
  footer,
}: ThumbnailCardProps) {
  const stacked = stackActions || !!headerActions;
  const stackedOnMobile = stacked || stackActionsOnMobile;
  const heading = (
    <HStack minH={8} minW={0} spacing={2}>
      <Text minW={0} fontWeight="bold" fontSize="sm" overflowWrap="anywhere" data-testid={titleTestId}>
        {title}
      </Text>
      {titleBadge && <Box flexShrink={0}>{titleBadge}</Box>}
    </HStack>
  );
  const row = (
    <Flex align="start" gap={1}>
      {/* Reclaim 8px of padding and 4px of gap so the title stays in place. */}
      <Box flexShrink={0} ms="-8px" mt="-6px" mb={footer ? 0 : '-6px'}>
        {thumbnail}
      </Box>
      <Flex
        flex={1}
        minW={0}
        align={{ base: stackedOnMobile ? 'stretch' : 'start', md: stacked ? 'stretch' : 'start' }}
        direction={{ base: stackedOnMobile ? 'column' : 'row', md: stacked ? 'column' : 'row' }}
        columnGap={3}
        rowGap={stacked ? 2 : 5}
        wrap="wrap"
      >
        <Box flex={1} minW={stacked ? 0 : 'min(5rem, 100%)'}>
          <Flex align="start" justify="space-between" gap={2}>
            <Box flex={1} minW={0} data-testid={headingTestId}>
              {href ? (
                <NextLink href={href} passHref legacyBehavior>
                  <LinkOverlay>{heading}</LinkOverlay>
                </NextLink>
              ) : heading}
            </Box>
            {headerActions && (
              <Box flexShrink={0} position="relative" zIndex={1}>
                {headerActions}
              </Box>
            )}
          </Flex>
          {subline && (
            <VStack align="start" spacing={1} fontSize="xs" color="textMuted">
              {subline}
            </VStack>
          )}
        </Box>
        {actions && (
          // Keep the controls clickable above the full-card link overlay.
          <HStack
            spacing={2}
            flexShrink={0}
            flexWrap="wrap"
            maxW="full"
            ml="auto"
            justify="flex-end"
            position="relative"
            zIndex={1}
          >
            {actions}
          </HStack>
        )}
      </Flex>
    </Flex>
  );
  const surface = {
    p: 3,
    borderWidth: '1px',
    borderRadius: 'lg',
    borderColor: 'borderSubtle',
    bg: 'surfaceBg',
    'data-testid': cardTestId,
    opacity,
  } as const;

  if (href) {
    return (
      <LinkBox
        as="article"
        {...surface}
        cursor="pointer"
        _hover={{ borderColor: 'brand.400', bg: 'surfaceMutedBg' }}
        transition="all 0.15s"
      >
        {row}
        {footer}
      </LinkBox>
    );
  }
  return <Box {...surface}>{row}{footer}</Box>;
}
