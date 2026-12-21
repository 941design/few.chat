import { trackedActions } from '@/src/lib/marmot/groupTabs';
/**
 * PollStoreContext — manages polls and votes for the active group.
 *
 * Mirrors ChatStoreContext: loads from IDB, re-reads when MarmotContext
 * bumps pollVersion, and provides create/vote/close actions.
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react';
import type { Poll, PollVote, PollOptionDef, PollResult } from '@/src/lib/marmot/pollPersistence';
import {
  loadPolls,
  loadVotes,
  loadPendingVotes,
  allocateVoteSeq,
} from '@/src/lib/marmot/pollPersistence';
import { createVoteCaster } from '@/src/lib/marmot/pollCast';
import {
  POLL_OPEN_KIND,
  POLL_VOTE_KIND,
  POLL_CLOSE_KIND,
  serialisePollOpen,
  serialisePollVote,
  serialisePollClose,
} from '@/src/lib/marmot/pollSync';
import type { PollOpenPayload, PollVotePayload, PollClosePayload } from '@/src/lib/marmot/pollSync';
import { assertGroupNotDeprecated, type DeprecatedGroupPredicate } from '@/src/lib/marmot/deprecatedGroupGuard';
import type { GroupRumorSender } from '@/src/lib/marmot/send';
import { useChatStore } from './ChatStoreContext';

import type { MarmotGroup as MarmotGroupType } from '@941design/marmot';
import { useMarmot } from './MarmotContext';

/**
 * Module-wide so casts on the same (group, poll) are serialised even across
 * provider remounts. A durable sequence reservation precedes each send.
 */
const castPollVote = createVoteCaster({
  loadVotes,
  loadPendingVotes,
  allocateVoteSeq,
});

/**
 * The poll actions below are exported so a unit test calls the REAL bodies (no React). Each refuses a deprecated
 * group (AC-VIEW-2) as its FIRST step: nothing is written (the vote's durable sequence reservation included) and
 * nothing is sent.
 */
interface PollActionDeps {
  groupId: string;
  group: MarmotGroupType;
  sender: GroupRumorSender;
  pubkey: string;
  isGroupDeprecated?: DeprecatedGroupPredicate;
}

export async function performCreatePoll(
  title: string,
  description: string | undefined,
  options: { label: string }[],
  pollType: 'singlechoice' | 'multiplechoice',
  deps: PollActionDeps & { sendChatMessage: (content: string) => Promise<void> },
): Promise<string> {
  const { group, sender: groupSender, pubkey, sendChatMessage } = deps;
  assertGroupNotDeprecated(deps.groupId, deps.isGroupDeprecated);

  const pollId = crypto.randomUUID();
  const optionDefs: PollOptionDef[] = options.map((o, i) => ({
    id: String.fromCharCode(65 + i), // A, B, C, ...
    label: o.label,
  }));

  const openPayload: PollOpenPayload = {
    id: pollId,
    title,
    description,
    options: optionDefs,
    pollType,
    creatorPubkey: pubkey,
  };

  // Send poll-open MLS message (kind 10)
  await groupSender.sendGroupRumor(group, POLL_OPEN_KIND, serialisePollOpen(openPayload), []);

  // Send chat announcement via ChatStoreContext (handles optimistic UI + MLS send)
  const chatContent = JSON.stringify({
    type: 'poll_open',
    pollId,
    title,
    creatorPubkey: pubkey,
  });
  await sendChatMessage(chatContent);

  return pollId;
}

export async function performCastVote(
  pollId: string,
  responses: string[],
  deps: PollActionDeps,
): Promise<void> {
  const { groupId, group, sender: groupSender, pubkey } = deps;
  assertGroupNotDeprecated(groupId, deps.isGroupDeprecated);

  // Derive the vote's seq, send the vote MLS message (kind 11) and
  // let the own history echo apply it through the same path as peers.
  await castPollVote({
    groupId,
    pollId,
    voterPubkey: pubkey,
    responses,
    send: async (votePayload: PollVotePayload) => {
      const prepared = groupSender.prepare(group, POLL_VOTE_KIND, serialisePollVote(votePayload), []);
      await prepared.send();
      return prepared.rumor;
    },
  });
}

export async function performClosePoll(
  pollId: string,
  polls: Poll[],
  votes: Record<string, PollVote[]>,
  deps: PollActionDeps & { sendChatMessage: (content: string) => Promise<void> },
): Promise<void> {
  const { group, sender: groupSender, pubkey, sendChatMessage } = deps;
  assertGroupNotDeprecated(deps.groupId, deps.isGroupDeprecated);

  const poll = polls.find((p) => p.id === pollId);
  if (!poll || poll.creatorPubkey !== pubkey) return;

  // Tally votes from state
  const pollVotes = votes[pollId] ?? [];
  const optionCounts = new Map<string, number>();
  for (const opt of poll.options) {
    optionCounts.set(opt.id, 0);
  }
  for (const v of pollVotes) {
    for (const r of v.responses) {
      optionCounts.set(r, (optionCounts.get(r) ?? 0) + 1);
    }
  }

  const results: PollResult[] = poll.options.map((opt) => ({
    optionId: opt.id,
    label: opt.label,
    count: optionCounts.get(opt.id) ?? 0,
  }));
  const totalVoters = pollVotes.length;

  const closePayload: PollClosePayload = { pollId, results, totalVoters };

  // Send close MLS message (kind 12)
  await groupSender.sendGroupRumor(group, POLL_CLOSE_KIND, serialisePollClose(closePayload), []);

  // Send chat results message via ChatStoreContext (handles optimistic UI + MLS send)
  const chatContent = JSON.stringify({
    type: 'poll_close',
    pollId,
    title: poll.title,
    results,
    totalVoters,
  });
  await sendChatMessage(chatContent);
}

/**
 * The stored polls of a group and their votes, read on the group id ALONE (a deprecated group has no live handle,
 * AC-VIEW-1).
 */
export async function loadGroupPollView(groupId: string): Promise<{ polls: Poll[]; votes: Record<string, PollVote[]> }> {
  const polls = await loadPolls(groupId);
  const entries = await Promise.all(polls.map(async ({ id }) => [id, await loadVotes(groupId, id)] as const));
  return { polls, votes: Object.fromEntries(entries) };
}

interface PollStoreContextValue {
  polls: Poll[];
  /** Votes keyed by pollId */
  votes: Record<string, PollVote[]>;
  createPoll: (
    title: string,
    description: string | undefined,
    options: { label: string }[],
    pollType: 'singlechoice' | 'multiplechoice',
  ) => Promise<string | null>;
  castVote: (pollId: string, responses: string[]) => Promise<void>;
  closePoll: (pollId: string) => Promise<void>;
  loading: boolean;
}

const PollStoreContext = createContext<PollStoreContextValue>({
  polls: [],
  votes: {},
  createPoll: async () => null,
  castVote: async () => {},
  closePoll: async () => {},
  loading: false,
});

interface PollStoreProviderProps {
  groupId: string | null;
  group: MarmotGroupType | null;
  pubkey: string;
  /** Bumped by MarmotContext when a poll message is persisted to IDB */
  pollVersion?: number;
  children: React.ReactNode;
}

export function PollStoreProvider({
  groupId,
  group,
  pubkey,
  pollVersion,
  children,
}: PollStoreProviderProps) {
  const { sendMessage: sendChatMessage } = useChatStore();
  const { groupSender, isGroupDeprecated } = useMarmot();
  const [polls, setPolls] = useState<Poll[]>([]);
  const [votes, setVotes] = useState<Record<string, PollVote[]>>({});
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!groupId) {
      setPolls([]);
      setVotes({});
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void loadGroupPollView(groupId)
      .then(({ polls: storedPolls, votes: storedVotes }) => {
        if (!active) return;
        setPolls(storedPolls);
        setVotes(storedVotes);
      })
      .catch((error) => {
        if (active) console.warn('[polls] could not load the current snapshot', error);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [groupId, pollVersion]);

  const createPoll = useCallback(
    async (
      title: string,
      description: string | undefined,
      options: { label: string }[],
      pollType: 'singlechoice' | 'multiplechoice',
    ): Promise<string | null> => {
      if (groupId) assertGroupNotDeprecated(groupId, isGroupDeprecated);
      if (!groupId || !group || !groupSender) return null;
      return performCreatePoll(title, description, options, pollType, {
        groupId, group, sender: groupSender, pubkey, sendChatMessage, isGroupDeprecated,
      });
    },
    [groupId, group, groupSender, pubkey, sendChatMessage, isGroupDeprecated],
  );

  const castVote = useCallback(
    async (pollId: string, responses: string[]) => {
      if (groupId) assertGroupNotDeprecated(groupId, isGroupDeprecated);
      if (!groupId || !group || !groupSender) return;
      await performCastVote(pollId, responses, { groupId, group, sender: groupSender, pubkey, isGroupDeprecated });
    },
    [groupId, group, groupSender, pubkey, isGroupDeprecated],
  );

  const closePoll = useCallback(
    async (pollId: string) => {
      if (groupId) assertGroupNotDeprecated(groupId, isGroupDeprecated);
      if (!groupId || !group || !groupSender) return;
      await performClosePoll(pollId, polls, votes, {
        groupId, group, sender: groupSender, pubkey, sendChatMessage, isGroupDeprecated,
      });
    },
    [groupId, group, groupSender, pubkey, polls, votes, sendChatMessage, isGroupDeprecated],
  );

  return (
    <PollStoreContext.Provider value={{ polls, votes, ...trackedActions({ createPoll, castVote, closePoll }), loading }}>
      {children}
    </PollStoreContext.Provider>
  );
}

export function usePollStore(): PollStoreContextValue {
  return useContext(PollStoreContext);
}
