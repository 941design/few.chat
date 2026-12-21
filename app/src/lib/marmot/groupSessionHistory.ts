import { reconcileTabTexts } from './send/tabText';
import type { MarmotClientEvents, MarmotGroup, PendingIntent, PublicationOutcome } from '@941design/marmot';
import { writeContactEntry } from '@/src/lib/contactCache';
import { rememberKnownPeer } from '@/src/lib/knownPeers';
import { pendingOwnSendsRecoveryPort, pendingOwnSendsStatusPort, registerPendingOwnSend } from '@/src/lib/pendingOwnSends';
import { incrementUnread, markAsRead, recomputeUnread } from '@/src/lib/unreadStore';
import * as edits from '@/src/lib/messageEdits/api';
import * as reactions from '@/src/lib/reactions/api';
import * as chat from './chatPersistence';
import { loadMemberProfiles, mergeMemberProfile } from './groupStorage';
import { createChatGroupHandler, createPollCloseAnnouncementReplayer, type ChatGroupHandlerDeps } from './handlers/chatHandler';
import { createDeleteEditGroupHandler } from './handlers/deleteEditHandler';
import { createGroupGates } from './handlers/groupGates';
import { assertPorts, createGroupRumorDispatch } from './handlers/groupRumorDispatch';
import { createHeldCloseSettler, createHeldPollStateSweeper, createPollCloseGroupHandler, createPollOpenGroupHandler, createPollVoteGroupHandler } from './handlers/pollHandler';
import { createProfileGroupHandler } from './handlers/profileHandler';
import { createProfileRequestGroupHandler } from './handlers/profileRequestHandler';
import { createReactionGroupHandler } from './handlers/reactionHandler';
import type { RecomputeSignal } from './handlers/types';
import { createHistoryBackend, type AppHistoryBackend } from './history';
import { noteForwardedInviteProfile, consumePendingDirectInviteMarker } from './pendingDirectInviteStorage';
import * as polls from './pollPersistence';
import { handleIncomingProfileRequest, notifyProfileObserved } from './profileRequestRunner';
import { recordRequestAnswered, recordRequestEmitted } from './profileRequestStorage';
import { PROFILE_RUMOR_KIND } from './profileSync';
import { isDeclinePublicationRef, isOrdinaryPublicationRef } from './publicationRefs';
import { forgetText, interruptedTexts, rememberText } from './send/interruptedText';
import { buildGroupRumor, createGroupRumorSender, createOwnRowTracker, type GroupRumorSender, type OwnRowTracker } from './send';

interface GroupSessionHistoryDeps {
  pubkey: string;
  leaseHeld: () => boolean;
  onLegacyPublications: (report: {
    groupId: string;
    awaitingConfirmation: number;
    awaitingHandoff: number;
    held: number;
    intents: readonly Pick<PendingIntent, 'intentId' | 'rumorId' | 'state' | 'handoffs'>[];
  }) => void;
  /** Cached library groups.get, safe inside a sink call as described by groupGates. */
  groupOf: (groupId: string) => Promise<MarmotGroup | undefined>;
  enqueue: (job: () => Promise<void>, groupId: string) => void;
  getActiveGroupId: () => string | null;
  sendOwnProfile: (groupId: string) => Promise<void>;
  onChatChanged: () => void;
  onReactionsChanged: () => void;
  onPollsChanged: () => void;
  onProfilesChanged: () => void;
  heldGroupIds: () => readonly string[];
  /** Whether a group is deprecated (read-only): the sender refuses it and it raises no unread counter (AC-VIEW-2/6). */
  isGroupDeprecated?: (groupId: string) => boolean;
}

export interface GroupSessionHistory {
  history: AppHistoryBackend;
  sender: GroupRumorSender;
  tracker: OwnRowTracker;
  onPublication: (event: MarmotClientEvents['publication']) => void;
  recoverPublications: (groupId: string) => void;
  dispose: () => Promise<void>;
}

// messageEdits uses an app-wide provider. An older teardown must leave a newer session's provider installed.
let sessionAdmins: edits.GroupAdminsProvider | undefined;

/** Composes the production history handlers and sender for one lease-holding account session. */
export function createGroupSessionHistory(deps: GroupSessionHistoryDeps): GroupSessionHistory {
  assertPorts('createGroupSessionHistory', deps, [
    'groupOf', 'leaseHeld', 'onLegacyPublications', 'enqueue', 'getActiveGroupId', 'sendOwnProfile',
    'onChatChanged', 'onReactionsChanged', 'onPollsChanged', 'onProfilesChanged', 'heldGroupIds',
  ]);
  const { pubkey, groupOf } = deps;
  const gates = createGroupGates(groupOf);
  const tracker = createOwnRowTracker({
    ports: pendingOwnSendsStatusPort(pubkey), recovery: pendingOwnSendsRecoveryPort(pubkey),
  });
  let disposed = false;
  const publicationActive = () => !disposed && deps.leaseHeld();
  const sender = createGroupRumorSender({
    ownPubkey: pubkey, tracker, guardApplicationPublications: true,
    isGroupDeprecated: deps.isGroupDeprecated,
    assertLease: () => {
      if (!publicationActive()) throw Object.assign(new Error('Group session is not writable'), { code: 'disposed' as const });
    },
  });
  const enqueue = (job: () => Promise<void>, groupId: string) => {
    if (!disposed) deps.enqueue(async () => {
      if (!disposed) await job();
    }, groupId);
  };

  const reportedLegacyGroups = new Set<string>();
  const inspectLegacyPublications = (groupId: string, heldIntentId?: string) => enqueue(async () => {
    if (!publicationActive() || reportedLegacyGroups.has(groupId)) return;
    const group = await groupOf(groupId);
    if (!group || !publicationActive()) return;
    const legacy = (await group.pendingIntents()).filter((intent) =>
      intent.kind === 'application' && intent.operationRef === undefined);
    if (!publicationActive()) return;
    const held = legacy.filter((intent) =>
      intent.state !== 'pending-confirm' &&
      (intent.hold?.reason === 'missing-reference' || intent.intentId === heldIntentId));
    if (!held.length) return;
    const awaitingConfirmation = legacy.filter((intent) => intent.state === 'pending-confirm').length;
    reportedLegacyGroups.add(groupId);
    deps.onLegacyPublications({
      groupId,
      awaitingConfirmation,
      awaitingHandoff: legacy.length - awaitingConfirmation,
      held: held.length,
      intents: held.slice(0, 20).map(({ intentId, rumorId, state, handoffs }) => ({ intentId, rumorId, state, handoffs })),
    });
  }, groupId);

  const restoreTextRow = (group: MarmotGroup, text: ReturnType<typeof interruptedTexts>[number]) => {
    const { id, content, createdAt, operationRef } = text;
    const rumor = buildGroupRumor(pubkey, chat.CHAT_MESSAGE_KIND, content, [], createdAt);
    if (rumor.id !== id) return;
    const prepared = sender.prepare(group, rumor.kind, content, [], { createdAt, operationRef, userText: true });
    registerPendingOwnSend(pubkey, { groupId: group.id, id, content, senderPubkey: pubkey, createdAt: createdAt * 1000 });
    deps.onChatChanged();
    return prepared;
  };

  // A terminal record can be the only durable evidence of a send while its history echo
  // is still being written. Drop its browser marker before allowing Marmot to prune it.
  const acknowledge = async (group: MarmotGroup, outcomes: readonly Pick<PublicationOutcome, 'operationRef' | 'intentId' | 'outcome'>[]) => {
    if (!outcomes.length || !publicationActive()) return;
    // Acknowledgement permits SDK pruning. Retain the publication outcome
    // until its matching mailbox entry records the same evidence, including
    // when a new build has disabled admissions.
    const confirmed = new Set(outcomes.flatMap(event =>
      event.outcome === 'confirmed' && event.operationRef ? [event.operationRef] : []));
    if (confirmed.size && typeof indexedDB !== 'undefined') {
      await reconcileTabTexts(pubkey, group.id, { confirmed }, chat.hasMessage);
      if (!publicationActive()) return;
    }
    const byRef = new Map(outcomes.map(event => [event.operationRef, event]));
    const retain = new Set<string>();
    for (const text of interruptedTexts(pubkey, group.id, true)) {
      if (!text.operationRef) continue;
      const event = byRef.get(text.operationRef);
      if (!event) continue;
      // A cold browser has no tracker row on which to report a terminal failure.
      if (event.outcome !== 'confirmed' && !deps.isGroupDeprecated?.(group.id)) {
        if (tracker.statusOf(group.id, text.id) === undefined && restoreTextRow(group, text)) {
          tracker.bindOperationRef(group.id, text.id, text.operationRef);
        }
        tracker.onIntentFailed({ ...event, groupId: group.id });
      }
      if (!forgetText(pubkey, group.id, text.id, text.operationRef)) retain.add(event.intentId);
    }
    const ids = outcomes.map(event => event.intentId).filter(id => !retain.has(id));
    if (ids.length) await group.acknowledgePublicationOutcomes(ids);
  };

  const onPublication: GroupSessionHistory['onPublication'] = (event) => {
    if (!publicationActive() || isDeclinePublicationRef(event.operationRef)) return;
    if (event.outcome === 'held') {
      if (event.reason === 'missing-reference' && !reportedLegacyGroups.has(event.groupId)) {
        inspectLegacyPublications(event.groupId, event.intentId);
      }
      return;
    }
    if (event.outcome === 'relay-accepted') return;
    if (event.outcome === 'confirmed') tracker.onPublicationConfirmed(event.groupId, event.operationRef);
    else tracker.onIntentFailed(event);
    const terminal = { intentId: event.intentId, operationRef: event.operationRef, outcome: event.outcome };
    // Confirmation of the optimistic row still comes from its persisted history echo.
    enqueue(async () => {
      const group = await groupOf(event.groupId);
      if (group) await acknowledge(group, [terminal]);
    }, event.groupId);
  };
  const recoverInterruptedText = async (
    group: MarmotGroup, text: ReturnType<typeof interruptedTexts>[number],
    pending?: { intentId: string; operationRef?: string },
  ) => {
    const { id, operationRef } = text;
    const groupId = group.id;
    // An explicit retry may re-send a failed row which is already present in local history.
    const stored = !text.retry && await chat.hasMessage(groupId, id, pubkey);
    if (!publicationActive()) return;
    const status = tracker.statusOf(groupId, id);
    if (pending) {
      if (!stored && status === undefined && restoreTextRow(group, text)) {
        if (pending.operationRef) tracker.bindOperationRef(groupId, id, pending.operationRef);
        tracker.bindIntent(groupId, id, pending.intentId);
      }
      // Legacy markers only have a rumor id. Upgrade the marker once the SDK identifies its attempt.
      if (!operationRef && pending.operationRef && status === undefined) {
        rememberText(pubkey, groupId, id, text.content, text.createdAt, pending.operationRef, text.retry);
      }
      // Keep the body until the terminal outcome so a cold reload can still show a retryable failure.
      return;
    }
    if (stored || status === 'confirmed' || status === 'failed') {
      forgetText(pubkey, groupId, id, operationRef);
      return;
    }
    if (status !== undefined) return; // The live send still owns this marker.
    const prepared = restoreTextRow(group, text);
    if (!prepared) return;
    if (text.remote || !isOrdinaryPublicationRef(operationRef)) {
      // Never replay an ambiguous cross-tab request or an uncorrelated legacy marker.
      tracker.sendRejected(groupId, id);
      forgetText(pubkey, groupId, id, operationRef);
      return;
    }
    // A queued SDK send can wait for another commit. Keep the account FIFO available
    // while it settles. The tracker owns a failed row and exposes an explicit retry.
    const settled = () => { if (publicationActive()) forgetText(pubkey, groupId, id, operationRef); };
    void prepared.send().then(settled, settled);
  };

  const recoverGroupPublications = (groupId: string, retry: boolean) => enqueue(async () => {
    if (!publicationActive()) return;
    try {
      const group = await groupOf(groupId);
      if (!group || !publicationActive()) return;
      if (typeof group.synced === 'function') tracker.resumeConfirmationSync(groupId, group.synced.bind(group));
      if (!publicationActive()) return;
      tracker.reconcileRestoredSends(groupId);
      if (!publicationActive()) return;
      const texts = interruptedTexts(pubkey, groupId);
      const pendingByRumor = new Map<string, PendingIntent>();
      let pendingByRef: Map<string, string> | undefined;
      let pendingFailure: { error: unknown } | undefined;
      if (texts.length || tracker.hasRestoredUnsettledSends(groupId)) {
        try {
          // The SDK reads pending and queued stores separately. A queue promotion can slip between
          // those reads, so collect a second view before reading terminal outcomes.
          const first = await group.pendingIntents();
          if (!publicationActive()) return;
          const second = await group.pendingIntents();
          pendingByRef = new Map();
          for (const intent of [...first, ...second]) {
            if (intent.kind !== 'application') continue;
            if (intent.operationRef !== undefined) pendingByRef.set(intent.operationRef, intent.intentId);
            if (intent.rumorId) pendingByRumor.set(intent.rumorId, intent);
          }
        } catch (error) {
          pendingFailure = { error };
        }
      }
      if (!publicationActive()) return;
      const outcomes = await group.publicationOutcomes();
      if (!publicationActive()) return;
      const ordinary = outcomes.filter(({ operationRef }) => !isDeclinePublicationRef(operationRef));
      for (const event of ordinary) {
        if (!publicationActive()) return;
        if (event.outcome === 'confirmed') tracker.onPublicationConfirmed(groupId, event.operationRef);
        else tracker.onIntentFailed({ ...event, groupId });
      }
      if (pendingByRef && publicationActive()) tracker.reconcileRestoredSends(groupId, pendingByRef);
      await acknowledge(group, ordinary);
      if (pendingFailure) throw pendingFailure.error;

      const terminalRefs = new Set(ordinary.map(event => event.operationRef));
      for (const text of texts) {
        const { id, operationRef } = text;
        if (!publicationActive() || deps.isGroupDeprecated?.(groupId)) return;
        if (operationRef && terminalRefs.has(operationRef)) continue;
        const intentId = operationRef && pendingByRef?.get(operationRef);
        const legacy = operationRef ? undefined : pendingByRumor.get(id);
        await recoverInterruptedText(group, text, intentId ? { intentId, operationRef } : legacy);
      }
    } catch (error) {
      if (!publicationActive()) return;
      if (retry && (tracker.hasRestoredUnsettledSends(groupId) || interruptedTexts(pubkey, groupId).length)) {
        recoverGroupPublications(groupId, false);
      }
      throw error;
    }
  }, groupId);
  const recoverPublications = (groupId: string) => {
    recoverGroupPublications(groupId, true);
    inspectLegacyPublications(groupId);
  };

  const send = async (groupId: string, kind: number, content: string): Promise<void> => {
    const group = await groupOf(groupId);
    if (group && !disposed) await sender.sendGroupRumor(group, kind, content, []);
  };

  // Fold surviving durable rows first, then own signals still awaiting an echo. The stores
  // select the signals for their aggregate. The local rumor ID identifies a pending signal
  // until the sink provides a carrier, and its creation time keeps its fold clock stable.
  function withPendingSignals(groupId: string, signals: readonly RecomputeSignal[]): RecomputeSignal[] {
    const echoed = new Set(signals.filter((signal) => signal.sender.toLowerCase() === pubkey).map((signal) => signal.rumor.id));
    let seq = signals.reduce((max, signal) => Math.max(max, signal.seq), 0);
    let reactionOrder = signals.reduce((max, signal) => Math.max(max, signal.reactionDispatch?.order ?? 0), 0);
    return [
      ...signals,
      ...tracker.pendingSignals(groupId).filter((rumor) => !echoed.has(rumor.id)).map((rumor) => ({
        rumor,
        sender: pubkey,
        eventId: rumor.id,
        seq: ++seq,
        // Local pending signals follow the durable fold. A pending edit never releases the held queue.
        reactionDispatch: { kind: rumor.kind === 7 ? 'direct' as const : 'noop' as const, order: ++reactionOrder },
        receivedAt: rumor.created_at * 1000,
      })),
    ];
  }

  const recomputeSlot: typeof edits.recomputeSlot = (thread, slots, signals, options) =>
    edits.recomputeSlot(thread, slots, thread.kind === 'group' ? withPendingSignals(thread.groupId, signals) : signals, options);
  const recomputeMessageReactions: typeof reactions.recomputeMessageReactions = (thread, id, signals, cancelled, otherTargets) =>
    reactions.recomputeMessageReactions(thread, id, thread.kind === 'group' ? withPendingSignals(thread.groupId, signals) : signals, cancelled, otherTargets);

  const pollDeps = {
    savePoll: polls.savePoll,
    saveVoteIfNewer: polls.saveVoteIfNewer,
    getPoll: polls.getPoll,
    loadVotes: polls.loadVotes,
    queuePendingVote: polls.queuePendingVote,
    loadPendingVotes: polls.loadPendingVotes,
    removePendingVotes: polls.removePendingVotes,
    queuePendingClose: polls.queuePendingClose,
    loadPendingCloses: polls.loadPendingCloses,
    removePendingCloses: polls.removePendingCloses,
    setPollVersion: deps.onPollsChanged,
    receiptNow: polls.receiptNow,
    recomputePoll: (groupId: string, pollId: string, signals: readonly RecomputeSignal[], _self?: string, cancelled?: () => boolean) =>
      polls.recomputePoll(groupId, pollId, withPendingSignals(groupId, signals), pubkey, cancelled),
  };
  const chatDeps: ChatGroupHandlerDeps = {
    appendMessage: chat.appendMessage,
    appendOrAddCarrier: chat.appendOrAddCarrier,
    retractMessageCarrier: chat.retractMessageCarrier,
    removeMessages: chat.removeMessages,
    hasMessage: chat.hasMessage,
    incrementUnread: (groupId) => { if (!deps.isGroupDeprecated?.(groupId)) incrementUnread(groupId); },
    markAsRead,
    recomputeUnread: (groupId) => recomputeUnread(groupId, pubkey),
    setChatVersion: deps.onChatChanged,
    applyDeleteEditSignal: edits.applyDeleteEditSignal,
    resolvePendingSignalsForSlot: edits.resolvePendingSignalsForSlot,
    recomputeSlot,
    groupOf,
    getPoll: polls.getPoll,
    loadVotes: polls.loadVotes,
    saveVoteIfNewer: polls.saveVoteIfNewer,
    loadPendingVotes: polls.loadPendingVotes,
    removePendingVotes: polls.removePendingVotes,
    queuePendingCloseAnnouncement: polls.queuePendingCloseAnnouncement,
    loadPendingCloseAnnouncements: polls.loadPendingCloseAnnouncements,
    removePendingCloseAnnouncements: polls.removePendingCloseAnnouncements,
    settleHeldCloses: createHeldCloseSettler(pollDeps),
    rememberKnownPeer,
    onOwnEcho: (groupId: string, rumorId: string, eventId?: string) => {
      tracker.onOwnEcho(groupId, rumorId, eventId);
      if (typeof indexedDB !== 'undefined') void reconcileTabTexts(pubkey, groupId, { echo: rumorId }, chat.hasMessage).catch(() => {});
    },
    onOwnWithdrawn: tracker.onOwnWithdrawn,
    recomputeMessageReactions,
    releaseHeldReactions: (groupId, id, releasedAt) => reactions.releaseHeldReactions({ kind: 'group', groupId }, id, releasedAt),
    setReactionsVersion: deps.onReactionsChanged,
  };
  const pollHandlerDeps = {
    ...pollDeps,
    replayHeldCloseAnnouncements: createPollCloseAnnouncementReplayer({ ...chatDeps, ...gates }),
  };
  const sweepHeldPolls = createHeldPollStateSweeper({ ...pollHandlerDeps, listHeldPollIds: polls.listHeldPollIds });

  const dispatch = createGroupRumorDispatch({
    env: { selfPubkeyHex: pubkey, getActiveGroupId: deps.getActiveGroupId },
    handlers: [
      createChatGroupHandler(chatDeps),
      createReactionGroupHandler({
        loadMessages: chat.loadMessages,
        applyInboundRumor: reactions.applyInboundRumor,
        setReactionsVersion: deps.onReactionsChanged,
        recomputeMessageReactions,
        holdReaction: reactions.holdReaction,
        releaseHeldReactions: reactions.releaseHeldReactions,
      }),
      createDeleteEditGroupHandler({
        applyDeleteEditSignal: edits.applyDeleteEditSignal,
        setChatVersion: deps.onChatChanged,
        recomputeSlot,
      }),
      createPollOpenGroupHandler(pollHandlerDeps),
      createPollVoteGroupHandler(pollHandlerDeps),
      createPollCloseGroupHandler(pollHandlerDeps),
      createProfileGroupHandler({
        mergeMemberProfile,
        noteForwardedInviteProfile: (groupId, invitee) => noteForwardedInviteProfile(groupId, invitee, pubkey),
        consumePendingDirectInviteMarker: (groupId, invitee) => consumePendingDirectInviteMarker(groupId, invitee, pubkey),
        notifyProfileObserved,
        recordRequestAnswered,
        writeContactEntry,
        setProfileVersion: deps.onProfilesChanged,
        sendAnnouncement: (content, groupId) => send(groupId, chat.CHAT_MESSAGE_KIND, content),
        enqueue,
      }),
      createProfileRequestGroupHandler({
        recordRequestEmitted,
        sendSelfProfile: deps.sendOwnProfile,
        handleIncomingProfileRequest: ({ groupId, payload }) => handleIncomingProfileRequest({
          groupId,
          payload,
          selfPubkeyHex: pubkey,
          now: Date.now(),
          loadProfile: async (id, target) => (await loadMemberProfiles(id)).find((profile) => profile.pubkeyHex === target),
          // The runner invokes this from its backoff timer. Use the same owned queue for the relay write.
          sendRumor: async (id, content) => enqueue(() => send(id, PROFILE_RUMOR_KIND, content), id),
        }),
        groupOf,
        enqueue,
      }),
    ],
  });

  const backend = createHistoryBackend({
    accountPubkey: pubkey,
    handlers: {
      retract: dispatch.retract,
      async dispatch(input) {
        if (process.env.NODE_ENV !== 'production' && typeof window !== 'undefined') {
          const { beforeGroupDispatch } = await import('../testHooks/marmotSession');
          await beforeGroupDispatch(input);
        }
        await dispatch.dispatch(input);
        // Kind 9 confirms through its handler after the chat write. Other kinds also need
        // confirmation so their pending signals stop participating in future folds.
        if (input.rumor.kind !== chat.CHAT_MESSAGE_KIND && input.sender.toLowerCase() === pubkey) {
          tracker.onOwnEcho(input.groupId, input.rumor.id, input.eventId);
        }
      },
    },
  });
  sessionAdmins = gates.adminsOf;
  edits.registerGroupAdminsProvider(gates.adminsOf);

  let disposal: Promise<void> | undefined;
  const dispose = () => {
    disposed = true;
    disposal ??= backend.dispose().finally(() => {
      tracker.dispose();
      if (sessionAdmins === gates.adminsOf) {
        edits.registerGroupAdminsProvider(null);
        sessionAdmins = undefined;
      }
    });
    return disposal;
  };
  // Bootstrap disposes the structural history port, which also owns the tracker and provider.
  const history = {
    ...backend,
    async sweep() {
      const result = await backend.sweep();
      for (const groupId of deps.heldGroupIds()) {
        if (disposed) break;
        await backend.maintainGroup(groupId, (cancelled) => sweepHeldPolls({
          groupId, selfPubkeyHex: pubkey, getActiveGroupId: deps.getActiveGroupId,
        }, cancelled)).catch((error) => {
          if (!disposed) console.warn('[marmot] held poll recovery failed', error);
        });
      }
      return result;
    },
    dispose,
  };
  return { history, sender, tracker, onPublication, recoverPublications, dispose };
}
