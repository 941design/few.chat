import { POLLS_ENABLED } from '@/src/config/features';
import React, { useEffect, useState } from 'react';
import { Alert, AlertIcon, Badge, Box, Button, Flex, Heading, HStack, Text, VStack } from '@chakra-ui/react';
import Head from 'next/head';
import NextLink from 'next/link';
import type { Group, MemberProfile } from '@/src/types';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { useProfile } from '@/src/context/ProfileContext';
import { readContactCache } from '@/src/lib/contactCache';
import { buildMemberProfileMap } from '@/src/lib/marmot/memberProfileMap';
import { ChatStoreProvider } from '@/src/context/ChatStoreContext';
import { PollStoreProvider } from '@/src/context/PollStoreContext';
import GroupChat from './GroupChat';
import PollPanel from './PollPanel';
import DeleteDeprecatedGroupButton from './DeleteDeprecatedGroupButton';
import RecreateGroupButton from './RecreateGroupButton';
import type { DeprecatedGroupViewModel } from './deprecatedGroupView';

/**
 * Read-only detail of a deprecated group (AC-VIEW-1/2/3/7): one short notice, the chat and poll history, and the
 * lease-holder-only local delete. No composer, reactions, edits, polls to create, invites, admin or leave actions;
 * the action layer refuses all of them as well. History reads need neither the library nor the lease.
 */
export default function DeprecatedGroupDetail({ group, view }: { group: Group; view: DeprecatedGroupViewModel }) {
  const copy = useCopy();
  const { accountPubkey, getMemberProfiles, chatVersion, pollVersion, waitingForLease, groups } = useMarmot();
  const { profile: ownProfile } = useProfile();
  const [profileMap, setProfileMap] = useState<Record<string, MemberProfile>>({});

  useEffect(() => {
    let cancelled = false;
    void getMemberProfiles(group.id).then((profiles) => {
      if (cancelled) return;
      setProfileMap(buildMemberProfileMap({
        profiles, memberPubkeys: group.memberPubkeys, contactCache: readContactCache(), ownPubkey: accountPubkey, ownProfile,
      }).map);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [group.id, group.memberPubkeys, getMemberProfiles, accountPubkey, ownProfile]);

  // Where this group continues (AC-REC-9, AC-REC-7): the group on this device, or the pending invitation to it.
  const linkedGroup = view.link?.kind === 'group' ? groups.find((candidate) => candidate.id === view.link!.groupId) : undefined;

  return (
    <>
      <Head>
        <title>{`${group.name} - ${copy.groups.pageTitle} - ${copy.appName}`}</title>
      </Head>
      <Box data-testid="deprecated-group-detail">
        <HStack mb={4} justify="space-between" flexWrap="wrap" gap={3}>
          <Box>
            <NextLink href="/groups" passHref legacyBehavior>
              <Button as="a" variant="ghost" size="sm" mb={2} display={{ base: 'none', md: 'inline-flex' }}>
                ← {copy.groups.navLabel}
              </Button>
            </NextLink>
            <HStack spacing={2} align="center">
              <Heading as="h1" size="xl">{group.name}</Heading>
              <Badge colorScheme="gray" variant="subtle" data-testid="deprecated-group-badge">{copy.groups.deprecatedBadge}</Badge>
            </HStack>
          </Box>
          <HStack spacing={2}>
            {view.recreate && <RecreateGroupButton groupId={group.id} offer={view.recreate} body={view.anywayBody} />}
            {view.deleteOffered && <DeleteDeprecatedGroupButton groupId={group.id} />}
          </HStack>
        </HStack>

        <Alert status="info" borderRadius="md" mb={4} data-testid="deprecated-group-notice">
          <AlertIcon />
          <Text>
            {view.sentences.map((sentence) => sentence === 'unavailable' ? copy.groups.deprecatedNotice : copy.groups.deprecatedNoticeRecreatable).join(' ')}
          </Text>
        </Alert>
        {linkedGroup && (
          <Text mb={4} data-testid="deprecated-group-successor-link">
            <NextLink href={`/groups?id=${encodeURIComponent(linkedGroup.id)}`} passHref legacyBehavior>
              <Button as="a" variant="link" size="sm">{copy.groups.recreatedLink}: {linkedGroup.name}</Button>
            </NextLink>
          </Text>
        )}
        {view.link?.kind === 'invitation' && (
          <Text mb={4} data-testid="deprecated-group-invitation-link">
            <NextLink href={`/groups?invite=${encodeURIComponent(view.link.invitationId)}`} passHref legacyBehavior>
              <Button as="a" variant="link" size="sm">{copy.groups.invitedToNewGroup}</Button>
            </NextLink>
          </Text>
        )}
        {!view.deleteOffered && waitingForLease && (
          <Text fontSize="sm" color="textMuted" mb={4} data-testid="deprecated-group-lease-held">{copy.groups.leaseHeldElsewhere}</Text>
        )}

        <VStack spacing={6} align="stretch">
          <Box>
            <Heading as="h2" size="md" mb={3}>{copy.groups.chatHeading}</Heading>
            <ChatStoreProvider groupId={group.id} group={null} pubkey={accountPubkey ?? ''} chatVersion={chatVersion}>
              <Flex gap={4} direction={{ base: 'column', md: 'row' }}>
                <Box flex="1" minW={0}>
                  <GroupChat threadId={group.id} pubkey={accountPubkey ?? ''} profileMap={profileMap} readOnly />
                </Box>
                {POLLS_ENABLED && (
                  <PollStoreProvider groupId={group.id} group={null} pubkey={accountPubkey ?? ''} pollVersion={pollVersion}>
                    <Box w={{ base: '100%', md: '280px' }} flexShrink={0}>
                      <PollPanel pubkey={accountPubkey ?? ''} profileMap={profileMap} readOnly />
                    </Box>
                  </PollStoreProvider>
                )}
              </Flex>
            </ChatStoreProvider>
          </Box>
        </VStack>
      </Box>
    </>
  );
}
