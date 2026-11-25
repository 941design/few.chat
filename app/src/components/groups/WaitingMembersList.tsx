import React, { useState } from 'react';
import { Box, Button, Heading, HStack, Text, VStack, useToast } from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';
import { pubkeyToNpub, truncateNpub } from '@/src/lib/nostrKeys';
import type { Group, MemberProfile } from '@/src/types';
import { waitingMembersOf, type WaitingInviteOutcome } from './deprecatedGroupView';

/**
 * Members of a recreated group that are still "waiting for an update" (AC-REC-4): their app could not be invited yet
 * (no usable key package). Each row carries an explicit "Invite" action, which looks the key package up again at
 * that moment; nothing invites them automatically. Presentational: the handler arrives by prop (AC-BOUND-2).
 */
export default function WaitingMembersList({ group, isAdmin, profiles, onInvite }: {
  group: Pick<Group, 'waitingMemberPubkeys' | 'memberPubkeys'>;
  /** Only an admin sees (and can use) the list: inviting is an admin action. */
  isAdmin: boolean;
  profiles: Record<string, MemberProfile>;
  onInvite?: (pubkey: string) => Promise<WaitingInviteOutcome>;
}) {
  const copy = useCopy();
  const toast = useToast();
  const [inviting, setInviting] = useState<string | null>(null);
  const pubkeys = waitingMembersOf(group);
  if (!isAdmin || pubkeys.length === 0) return null;

  async function invite(pubkey: string) {
    if (!onInvite || inviting) return;
    setInviting(pubkey);
    try {
      const outcome = await onInvite(pubkey);
      if (outcome === 'undelivered') toast({ title: copy.groups.waitingInviteUndelivered, status: 'warning', duration: 5000, isClosable: true });
      else if (outcome === 'needs-update') toast({ title: copy.groups.waitingInviteNeedsUpdate, status: 'warning', duration: 5000, isClosable: true });
      else if (outcome === 'failed') toast({ title: copy.groups.waitingInviteFailed, status: 'warning', duration: 5000, isClosable: true });
    } finally {
      setInviting(null);
    }
  }

  return (
    <Box mt={4} data-testid="waiting-members">
      <Heading as="h3" size="sm" mb={2}>{copy.groups.waitingHeading}</Heading>
      <VStack align="stretch" spacing={2}>
        {pubkeys.map((pubkey) => (
          <HStack key={pubkey} justify="space-between" data-testid={`waiting-member-${pubkey}`}>
            <Text noOfLines={1}>{profiles[pubkey]?.nickname || truncateNpub(pubkeyToNpub(pubkey))}</Text>
            {onInvite && (
              <Button size="xs" onClick={() => void invite(pubkey)} isLoading={inviting === pubkey} isDisabled={!!inviting && inviting !== pubkey} data-testid={`waiting-invite-${pubkey}`}>
                {copy.groups.waitingInvite}
              </Button>
            )}
          </HStack>
        ))}
      </VStack>
    </Box>
  );
}
