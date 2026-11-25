import React from 'react';
import {
  Box,
  Flex,
  Heading,
  Text,
  VStack,
} from '@chakra-ui/react';
import { usePollStore } from '@/src/context/PollStoreContext';
import { useCopy } from '@/src/context/LanguageContext';
import type { MemberProfile } from '@/src/types';
import type { Poll } from '@/src/lib/marmot/pollPersistence';
import PollCard from './PollCard';
import PollResultsCard from './PollResultsCard';

type PollPanelProps = {
  pubkey: string;
  profileMap: Record<string, MemberProfile>;
  /** Deprecated group: polls are shown without vote or close controls (AC-VIEW-2). */
  readOnly?: boolean;
};

/** An open poll in a read-only group: title, creator and options only. */
function PollHistoryCard({ poll, profileMap }: { poll: Poll; profileMap: Record<string, MemberProfile> }) {
  const copy = useCopy();
  const creatorName = profileMap[poll.creatorPubkey]?.nickname ?? poll.creatorPubkey.slice(0, 8);
  return (
    <Box borderWidth="1px" borderColor="borderSubtle" borderRadius="md" p={3} data-testid={`poll-history-card-${poll.id}`}>
      <Heading as="h4" size="xs" mb={1} noOfLines={2}>{poll.title}</Heading>
      <Text fontSize="xs" color="textMuted" mb={2}>{copy.polls.byCreator(creatorName)}</Text>
      <VStack spacing={1} align="stretch">
        {poll.options.map((opt) => (
          <Text key={opt.id} fontSize="sm" noOfLines={1} title={opt.label}>{opt.label}</Text>
        ))}
      </VStack>
    </Box>
  );
}

export default function PollPanel({ pubkey, profileMap, readOnly = false }: PollPanelProps) {
  const { polls, votes } = usePollStore();
  const copy = useCopy();

  const activePolls = polls.filter((p) => !p.closed);
  const closedPolls = polls.filter((p) => p.closed);

  return (
    <Box
      borderWidth="1px"
      borderColor="borderSubtle"
      borderRadius="md"
      p={3}
      h="400px"
      overflowY="auto"
      data-testid="poll-panel"
    >
      <Heading as="h3" size="sm" mb={3}>
        {copy.polls.heading(activePolls.length)}
      </Heading>

      {polls.length === 0 ? (
        <Flex align="center" justify="center" py={6}>
          <Text fontSize="sm" color="textMuted">
            {copy.polls.noPolls}
          </Text>
        </Flex>
      ) : (
        <VStack spacing={3} align="stretch">
          {/* Active polls */}
          {activePolls.map((poll) => readOnly ? (
            <PollHistoryCard key={poll.id} poll={poll} profileMap={profileMap} />
          ) : (
            <PollCard
              key={poll.id}
              poll={poll}
              votes={votes[poll.id] ?? []}
              pubkey={pubkey}
              profileMap={profileMap}
            />
          ))}

          {/* Closed polls — always shown inline */}
          {closedPolls.map((poll) => (
            <PollResultsCard
              key={poll.id}
              poll={poll}
              profileMap={profileMap}
            />
          ))}
        </VStack>
      )}
    </Box>
  );
}
