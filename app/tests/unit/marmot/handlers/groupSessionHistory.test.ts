import 'fake-indexeddb/auto';
import type { CleanupReference, MarmotGroup, PublicationOutcome } from '@941design/marmot';
import { finalizeEvent } from 'nostr-tools/pure';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGroupSessionHistory, type GroupSessionHistory } from '@/src/lib/marmot/groupSessionHistory';
import { loadMessages } from '@/src/lib/marmot/chatPersistence';
import { loadMemberProfiles } from '@/src/lib/marmot/groupStorage';
import { createSponsorDeclineMarkerStore } from '@/src/lib/marmot/pendingDirectInviteStorage';
import { getPoll, loadVotes, loadPendingCloseAnnouncements, queuePendingCloseAnnouncement } from '@/src/lib/marmot/pollPersistence';
import { buildImageMessageContent } from '@/src/lib/media/imageMessage';
import { loadReactions, prepareOwnReaction } from '@/src/lib/reactions/api';
import * as edits from '@/src/lib/messageEdits/api';
import * as dispatcher from '@/src/lib/marmot/handlers/groupRumorDispatch';
import { HISTORY_SETTLE_TIMEOUT_MS } from '@/src/lib/marmot/history';
import { OWN_SEND_CONFIRM_TIMEOUT_MS } from '@/src/lib/marmot/send';
import { _resetPendingOwnSends, ownRowStatusOf, pendingOwnSendsFor, registerPendingOwnSend } from '@/src/lib/pendingOwnSends';
import { makeTag } from '../../media/groupMediaFixtures';
import { BOB, ev, historyEntry, installLocalStorage, nextGroupId, SELF, unreadOf } from './realApp';

vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() }));

let sessions: GroupSessionHistory[];
beforeEach(() => {
  installLocalStorage();
  _resetPendingOwnSends();
  sessions = [];
});
afterEach(async () => {
  for (const session of sessions) await session.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function make(groupId = nextGroupId(), pubkey = SELF) {
  const jobs: (() => Promise<void>)[] = [];
  const send = vi.fn<MarmotGroup['send']>();
  const pendingIntents = vi.fn<MarmotGroup['pendingIntents']>().mockResolvedValue([]);
  const publicationOutcomes = vi.fn<() => Promise<readonly PublicationOutcome[]>>().mockResolvedValue([]);
  const acknowledgePublicationOutcomes = vi.fn(async (_ids: readonly string[]) => {});
  const onLegacyPublications = vi.fn();
  let lease = true;
  const group = {
    id: groupId,
    members: () => [SELF, BOB],
    admins: [SELF],
    pendingIntents,
    publicationOutcomes,
    acknowledgePublicationOutcomes,
    send,
  } as unknown as MarmotGroup;
  const sendOwnProfile = vi.fn(async (_groupId: string) => {});
  const onChatChanged = vi.fn();
  const onProfilesChanged = vi.fn();
  const session = createGroupSessionHistory({
    pubkey,
    leaseHeld: () => lease,
    onLegacyPublications,
    groupOf: async (id) => id === groupId ? group : undefined,
    enqueue: (job) => { jobs.push(job); },
    getActiveGroupId: () => null,
    sendOwnProfile,
    onChatChanged,
    onReactionsChanged: vi.fn(),
    onPollsChanged: vi.fn(),
    onProfilesChanged,
    heldGroupIds: () => [groupId],
  });
  sessions.push(session);
  return {
    ...session, group, groupId, jobs, send, sendOwnProfile, onChatChanged, onProfilesChanged,
    pendingIntents, publicationOutcomes, acknowledgePublicationOutcomes, onLegacyPublications, loseLease: () => { lease = false; },
  };
}

it.each(['live', 'recovered'] as const)('correlates a %s terminal outcome before the SDK intent ID is bound', async (arrival) => {
  const { sender, group, groupId, send, jobs, onPublication, recoverPublications, publicationOutcomes } = make();
  const prepared = sender.prepare(group, 9, 'optimistic', []);
  send.mockImplementationOnce(async (intent) => {
    if (intent.type !== 'application' || !intent.operationRef) throw new Error('Expected guarded application send');
    const failed = { groupId, intentId: 'already-ended', operationRef: intent.operationRef, outcome: 'failed' as const, handoffs: 0, at: 1 };
    if (arrival === 'live') onPublication(failed);
    else {
      publicationOutcomes.mockResolvedValueOnce([failed]);
      recoverPublications(groupId);
      await jobs.shift()!();
    }
    expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  });
  await prepared.send();
  expect(send).toHaveBeenCalledOnce();
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
});

it('recovers the current pending attempt into a replacement session and retries the original rumor', async () => {
  const first = make();
  const { groupId } = first;
  const prepared = first.sender.prepare(first.group, 9, 'pending across rebuild', [['t', 'original']]);
  registerPendingOwnSend(SELF, {
    id: prepared.id, content: prepared.rumor.content, senderPubkey: SELF, groupId, createdAt: prepared.rumor.created_at * 1000,
  });
  const outcomeFor = (call: number) => {
    const intent = first.send.mock.calls[call][0];
    if (intent.type !== 'application' || !intent.operationRef) throw new Error('Expected guarded application send');
    return { intentId: `attempt-${call}`, operationRef: intent.operationRef, outcome: 'failed' as const, handoffs: 0, at: 1 };
  };

  await prepared.send();
  const older = outcomeFor(0);
  first.onPublication({ ...older, groupId });
  await first.sender.retry(first.group, prepared.id);
  const current = outcomeFor(1);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  first.loseLease();
  await first.dispose();
  expect(first.tracker.statusOf(groupId, prepared.id)).toBeUndefined();

  const otherOwner = make(groupId, BOB);
  otherOwner.onPublication({ ...current, groupId });
  expect(otherOwner.tracker.statusOf(groupId, prepared.id)).toBeUndefined();
  await otherOwner.dispose();

  const replacement = make(groupId);
  expect(replacement.tracker).not.toBe(first.tracker);
  expect(replacement.tracker.attemptOf(groupId, prepared.id)).toBe(1);
  replacement.onPublication({ ...current, groupId: nextGroupId() });
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  replacement.publicationOutcomes.mockResolvedValueOnce([older]);
  replacement.recoverPublications(groupId);
  for (const job of replacement.jobs.splice(0)) await job();
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');

  replacement.publicationOutcomes.mockResolvedValueOnce([current]);
  replacement.acknowledgePublicationOutcomes.mockImplementationOnce(async () => {
    expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  });
  replacement.recoverPublications(groupId);
  for (const job of replacement.jobs.splice(0)) await job();
  expect(replacement.acknowledgePublicationOutcomes).toHaveBeenLastCalledWith([current.intentId]);
  expect(pendingOwnSendsFor(SELF, groupId).map(({ id }) => id)).toEqual([prepared.id]);

  await replacement.sender.retry(replacement.group, prepared.id);
  expect(replacement.send).toHaveBeenCalledExactlyOnceWith({
    type: 'application', rumor: prepared.rumor, operationRef: expect.any(String),
  });
  expect(replacement.send.mock.calls[0][0]).not.toHaveProperty('operationRef', current.operationRef);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
});

it('blocks captured sender writes after the session lease is revoked', async () => {
  const session = make();
  const { sender, group, send, tracker, groupId } = session;
  const failed = sender.prepare(group, 9, 'failed', []);
  send.mockRejectedValueOnce(new Error('send failed'));
  await expect(failed.send()).rejects.toThrow('send failed');
  const prepared = sender.prepare(group, 9, 'prepared', []);
  const reaction = async () => {
    let sendReaction: (() => Promise<unknown>) | undefined;
    await prepareOwnReaction({ kind: 'group', groupId }, {
      messageId: prepared.id, reactorPubkey: SELF, emoji: '+', isRemoval: false,
      build: () => {
        const reaction = sender.prepare(group, 7, '+', [['e', prepared.id]]);
        sendReaction = reaction.send;
        session.loseLease();
        return reaction.rumor;
      },
    });
    return sendReaction!();
  };

  await expect(reaction()).rejects.toMatchObject({ code: 'disposed' });
  await expect(prepared.send()).rejects.toMatchObject({ code: 'disposed' });
  await expect(sender.retry(group, failed.id)).rejects.toMatchObject({ code: 'disposed' });
  await expect(sender.sendGroupRumor(group, 9, 'declined', [], {
    publication: {
      operationRef: 'few:decline:candidate:notice',
      requiresCleanup: 'cleanup-reference' as CleanupReference,
    },
  })).rejects.toMatchObject({ code: 'disposed' });
  expect(send).toHaveBeenCalledOnce();
  expect(tracker.statusOf(groupId, failed.id)).toBe('failed');
  expect(tracker.statusOf(groupId, prepared.id)).toBe('failed');
});

it('keeps an already-started confirmation deadline on a replacement tracker', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const first = make();
  const { groupId } = first;
  const prepared = first.sender.prepare(first.group, 9, 'unconfirmed', []);
  registerPendingOwnSend(SELF, {
    id: prepared.id, content: prepared.rumor.content, senderPubkey: SELF, groupId, createdAt: prepared.rumor.created_at * 1000,
  });
  await prepared.send();
  await vi.advanceTimersByTimeAsync(OWN_SEND_CONFIRM_TIMEOUT_MS - 1);
  await first.dispose();
  make(groupId);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  await vi.advanceTimersByTimeAsync(1);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
});

it('starts the confirmation timeout when a replacement group completes its first sync', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const first = make();
  const { groupId } = first;
  first.group.synced = () => new Promise<void>(() => {});
  const prepared = first.sender.prepare(first.group, 9, 'waiting for sync', []);
  registerPendingOwnSend(SELF, {
    id: prepared.id, content: prepared.rumor.content, senderPubkey: SELF, groupId, createdAt: prepared.rumor.created_at * 1000,
  });
  await prepared.send();
  await first.dispose();

  const replacement = make(groupId);
  let finishSync!: () => void;
  const sync = new Promise<void>((resolve) => { finishSync = resolve; });
  replacement.group.synced = vi.fn(() => sync);
  replacement.recoverPublications(groupId);
  for (const job of replacement.jobs.splice(0)) await job();
  expect(replacement.group.synced).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(OWN_SEND_CONFIRM_TIMEOUT_MS);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  finishSync();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(OWN_SEND_CONFIRM_TIMEOUT_MS - 1);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  await vi.advanceTimersByTimeAsync(1);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  expect(replacement.send).not.toHaveBeenCalled();
});

it.each(['prepared', 'queued in the old SDK'] as const)('makes a restored send retryable when %s before journaling', async (stage) => {
  const first = make();
  const { groupId } = first;
  const prepared = first.sender.prepare(first.group, 9, 'before journaling', [['t', 'keep']]);
  registerPendingOwnSend(SELF, {
    id: prepared.id, content: prepared.rumor.content, senderPubkey: SELF, groupId, createdAt: prepared.rumor.created_at * 1000,
  });
  let rejectSend!: (error: unknown) => void;
  first.send.mockImplementationOnce(() => new Promise((_, reject) => { rejectSend = reject; }));
  const oldSendRejected = stage === 'queued in the old SDK'
    ? expect(prepared.send()).rejects.toMatchObject({ code: 'disposed' })
    : undefined;
  first.loseLease();
  await first.dispose();
  if (oldSendRejected) {
    rejectSend(Object.assign(new Error('SDK closed before journaling'), { code: 'disposed' }));
    await oldSendRejected;
  }

  const replacement = make(groupId);
  replacement.pendingIntents.mockResolvedValue([{
    kind: 'application', state: 'queued', intentId: 'another-attempt', rumorId: prepared.id, operationRef: 'few:send:another-attempt',
  }]);
  replacement.recoverPublications(groupId);
  for (const job of replacement.jobs.splice(0)) await job();
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  expect(replacement.send).not.toHaveBeenCalled();

  await replacement.sender.retry(replacement.group, prepared.id);
  expect(replacement.send).toHaveBeenCalledExactlyOnceWith({
    type: 'application', rumor: prepared.rumor, operationRef: expect.any(String),
  });
  await replacement.history.append({ ...historyEntry(groupId, { eventId: 'late-echo', account: SELF }), rumor: prepared.rumor });
  expect(replacement.tracker.statusOf(groupId, prepared.id)).toBe('confirmed');
  expect(pendingOwnSendsFor(SELF, groupId)).toEqual([]);
});

async function restoreSendBeforeSdkReply() {
  const first = make();
  const { groupId } = first;
  const prepared = first.sender.prepare(first.group, 9, 'SDK reply interrupted', []);
  registerPendingOwnSend(SELF, {
    id: prepared.id, content: prepared.rumor.content, senderPubkey: SELF, groupId, createdAt: prepared.rumor.created_at * 1000,
  });
  let finishSend!: () => void;
  first.send.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSend = resolve; }));
  const send = prepared.send();
  const intent = first.send.mock.calls[0][0];
  if (intent.type !== 'application' || !intent.operationRef) throw new Error('Expected guarded application send');
  first.loseLease();
  await first.dispose();
  finishSend();
  await send;
  return { ...make(groupId), prepared, operationRef: intent.operationRef };
}

it('keeps an explicitly queued rejection sending across a rebuild until a terminal outcome or echo', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const first = make();
  const { groupId } = first;
  const prepared = first.sender.prepare(first.group, 9, 'queued after rejection', []);
  registerPendingOwnSend(SELF, {
    id: prepared.id, content: prepared.rumor.content, senderPubkey: SELF, groupId, createdAt: prepared.rumor.created_at * 1000,
  });
  first.send.mockRejectedValueOnce(Object.assign(new Error('commit was rejected'), { code: 'send-rejected' }));
  const send = prepared.send();
  const attempt = first.send.mock.calls[0][0];
  if (attempt.type !== 'application' || !attempt.operationRef) throw new Error('Expected guarded application send');
  const { operationRef } = attempt;
  const queued = { kind: 'application', state: 'queued', intentId: 'queued', operationRef } as const;
  first.pendingIntents.mockResolvedValue([queued]);
  await expect(send).rejects.toMatchObject({ code: 'send-rejected' });
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  await first.dispose();

  const replacement = make(groupId);
  replacement.group.synced = vi.fn(async () => {});
  replacement.pendingIntents.mockResolvedValue([queued]);
  replacement.recoverPublications(groupId);
  for (const job of replacement.jobs.splice(0)) await job();
  await vi.advanceTimersByTimeAsync(2 * OWN_SEND_CONFIRM_TIMEOUT_MS);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  await expect(replacement.sender.retry(replacement.group, prepared.id)).rejects.toThrow('not failed');
  expect(replacement.send).not.toHaveBeenCalled();

  const failed = { groupId, intentId: queued.intentId, operationRef, outcome: 'failed', handoffs: 0, at: 1 } as const;
  replacement.onPublication(failed);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  await replacement.sender.retry(replacement.group, prepared.id);
  expect(replacement.send).toHaveBeenCalledExactlyOnceWith({ type: 'application', rumor: prepared.rumor, operationRef: expect.any(String) });
  expect(replacement.send.mock.calls[0][0]).not.toHaveProperty('operationRef', operationRef);
  replacement.onPublication(failed);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  await replacement.history.append({ ...historyEntry(groupId, { eventId: 'queued echo', account: SELF }), rumor: prepared.rumor });
  await vi.advanceTimersByTimeAsync(2 * OWN_SEND_CONFIRM_TIMEOUT_MS);
  expect(replacement.tracker.statusOf(groupId, prepared.id)).toBe('confirmed');
});

it.each(['pending', 'failed', 'confirmed'] as const)('reconciles exact %s evidence for an interrupted SDK reply', async (result) => {
  const session = await restoreSendBeforeSdkReply();
  const { groupId, operationRef, prepared, pendingIntents, publicationOutcomes, jobs } = session;
  const intentId = 'durable-intent';
  if (result !== 'confirmed') {
    pendingIntents.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { kind: 'application', state: 'pending-publish', intentId, operationRef },
    ]);
  }
  if (result !== 'pending') {
    publicationOutcomes.mockResolvedValueOnce([{ intentId, operationRef, outcome: result, handoffs: 1, at: 1 }]);
  }
  session.recoverPublications(groupId);
  for (const job of jobs.splice(0)) await job();
  expect(ownRowStatusOf(SELF, prepared.id)).toBe(result === 'failed' ? 'failed' : 'sending');
  expect(session.send).not.toHaveBeenCalled();
  if (result === 'pending') {
    session.tracker.onIntentFailed({ groupId, intentId });
    expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  } else {
    expect(session.acknowledgePublicationOutcomes).toHaveBeenCalledExactlyOnceWith([intentId]);
  }
});

it.each(['pendingIntents', 'publicationOutcomes'] as const)('preserves the row on a %s error and reconciles after a successful reread', async (read) => {
  const session = await restoreSendBeforeSdkReply();
  session[read].mockRejectedValueOnce(new Error('SDK read failed'));
  session.recoverPublications(session.groupId);
  await expect(session.jobs.shift()!()).rejects.toThrow('SDK read failed');
  expect(ownRowStatusOf(SELF, session.prepared.id)).toBe('sending');
  expect(session.jobs).toHaveLength(2); // Legacy inspection and one recovery retry.
  for (const job of session.jobs.splice(0)) await job();
  expect(ownRowStatusOf(SELF, session.prepared.id)).toBe('failed');
  expect(session.jobs).toHaveLength(0);
  expect(session.send).not.toHaveBeenCalled();
});

it.each(['pending-confirm', 'exhausted journal reads'] as const)('bounds restored %s after replacement first sync', async (state) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const session = await restoreSendBeforeSdkReply();
  const { groupId, operationRef, prepared, jobs } = session;
  let finishSync!: () => void;
  const sync = new Promise<void>((resolve) => { finishSync = resolve; });
  session.group.synced = vi.fn(() => sync);
  const live = session.sender.prepare(session.group, 9, 'prepared in this session', []);
  if (state === 'pending-confirm') {
    session.pendingIntents.mockResolvedValue([{ kind: 'application', state: 'pending-confirm', intentId: 'pending', operationRef }]);
  } else {
    session.publicationOutcomes
      .mockRejectedValueOnce(new Error('first journal read failed'))
      .mockRejectedValueOnce(new Error('second journal read failed'));
  }

  session.recoverPublications(groupId);
  if (state === 'pending-confirm') {
    for (const job of jobs.splice(0)) await job();
  } else {
    await expect(jobs.shift()!()).rejects.toThrow('first journal read failed');
    await jobs.shift()!(); // Legacy inspection.
    await expect(jobs.shift()!()).rejects.toThrow('second journal read failed');
  }
  expect(jobs).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(2 * OWN_SEND_CONFIRM_TIMEOUT_MS);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  finishSync();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(OWN_SEND_CONFIRM_TIMEOUT_MS - 1);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  await vi.advanceTimersByTimeAsync(1);
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  expect(session.group.synced).toHaveBeenCalledOnce();
  expect(session.tracker.statusOf(groupId, live.id)).toBe('sending');
  expect(session.send).not.toHaveBeenCalled();

  await session.history.append({ ...historyEntry(groupId, { eventId: 'late confirmation', account: SELF }), rumor: prepared.rumor });
  expect(session.tracker.statusOf(groupId, prepared.id)).toBe('confirmed');
});

it.each(['pendingIntents', 'publicationOutcomes'] as const)('stops recovery if the lease ends during %s', async (read) => {
  const session = await restoreSendBeforeSdkReply();
  const { groupId, operationRef, prepared } = session;
  const outcome = { intentId: 'terminal', operationRef, outcome: 'failed' as const, handoffs: 0, at: 1 };
  if (read === 'pendingIntents') {
    session.pendingIntents.mockImplementationOnce(async () => { session.loseLease(); return []; });
    session.publicationOutcomes.mockResolvedValueOnce([outcome]);
  } else {
    session.publicationOutcomes.mockImplementationOnce(async () => { session.loseLease(); return [outcome]; });
  }
  session.recoverPublications(groupId);
  for (const job of session.jobs.splice(0)) await job();
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('sending');
  expect(session.acknowledgePublicationOutcomes).not.toHaveBeenCalled();
  expect(session.send).not.toHaveBeenCalled();
  if (read === 'pendingIntents') expect(session.publicationOutcomes).not.toHaveBeenCalled();
});

it('acknowledges live and recovered ordinary outcomes without consuming decline outcomes', async () => {
  const session = make();
  const { groupId, jobs, onPublication, publicationOutcomes, acknowledgePublicationOutcomes } = session;
  const ordinary = { groupId, operationRef: 'few:send:ordinary', handoffs: 1, at: 1 };
  const decline = { ...ordinary, operationRef: 'few:decline:candidate:notice' };
  onPublication({ ...ordinary, intentId: 'held', outcome: 'held' });
  onPublication({ ...ordinary, intentId: 'waiting', outcome: 'relay-accepted' });
  onPublication({ ...decline, intentId: 'decline', outcome: 'confirmed' });
  expect(jobs).toHaveLength(0);
  onPublication({ ...ordinary, intentId: 'live', outcome: 'confirmed' });
  await jobs.shift()!();
  expect(acknowledgePublicationOutcomes).toHaveBeenLastCalledWith(['live']);

  publicationOutcomes.mockResolvedValue([
    { ...decline, intentId: 'decline', outcome: 'confirmed' },
    { ...ordinary, intentId: 'missed', outcome: 'failed' },
    { intentId: 'legacy', outcome: 'revoked', handoffs: 0, at: 1 },
  ]);
  session.recoverPublications(groupId);
  for (const job of jobs.splice(0)) await job();
  expect(acknowledgePublicationOutcomes).toHaveBeenLastCalledWith(['missed', 'legacy']);

  onPublication({ ...ordinary, intentId: 'stale', outcome: 'failed' });
  session.loseLease();
  await jobs.shift()!();
  expect(acknowledgePublicationOutcomes).toHaveBeenCalledTimes(2);
});

it('reports legacy pending applications once with a bounded sample and no journal mutations', async () => {
  const session = make();
  const { groupId, jobs, onPublication, pendingIntents, onLegacyPublications, acknowledgePublicationOutcomes } = session;
  pendingIntents.mockResolvedValue([
    { intentId: 'awaiting-confirmation', kind: 'application', state: 'pending-confirm', handoffs: 1 },
    { intentId: 'proposal', kind: 'proposal', state: 'queued' },
    { intentId: 'guarded', kind: 'application', state: 'queued', operationRef: 'few:send:ordinary' },
    ...Array.from({ length: 22 }, (_, index) => ({
      intentId: `legacy-${index}`, rumorId: `rumor-${index}`, kind: 'application' as const,
      state: 'pending-publish' as const, hold: { reason: 'missing-reference' as const, at: 1 },
    })),
  ]);
  session.recoverPublications(groupId);
  const event = { groupId, intentId: 'legacy-0', outcome: 'held', reason: 'missing-reference', handoffs: 0, at: 1 } as const;
  onPublication(event);
  for (const job of jobs.splice(0)) await job();
  onPublication(event);
  expect(jobs).toHaveLength(0);
  expect(pendingIntents).toHaveBeenCalledTimes(1);
  expect(onLegacyPublications).toHaveBeenCalledExactlyOnceWith({
    groupId, awaitingConfirmation: 1, awaitingHandoff: 22, held: 22,
    intents: expect.arrayContaining([expect.objectContaining({ intentId: 'legacy-0', rumorId: 'rumor-0' })]),
  });
  expect(onLegacyPublications.mock.calls[0][0].intents).toHaveLength(20);
  expect(acknowledgePublicationOutcomes).not.toHaveBeenCalled();
});

it('reports a live legacy hold when the SDK could not persist the hold marker', async () => {
  const session = make();
  const { groupId, jobs, onPublication, pendingIntents, onLegacyPublications } = session;
  pendingIntents.mockResolvedValue([{ intentId: 'legacy', kind: 'application', state: 'pending-publish' }]);
  session.recoverPublications(groupId);
  for (const job of jobs.splice(0)) await job();
  expect(onLegacyPublications).not.toHaveBeenCalled();

  onPublication({ groupId, intentId: 'legacy', outcome: 'held', reason: 'missing-reference', handoffs: 0, at: 1 });
  await jobs.shift()!();
  expect(onLegacyPublications).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ groupId, held: 1 }));
});

it('connects the persisted own echo and carrier withdrawals to the same sender tracker and row status port', async () => {
  const session = make();
  const { group, groupId, history, sender, tracker } = session;
  const prepared = sender.prepare(group, 9, 'my message', []);
  registerPendingOwnSend(SELF, {
    id: prepared.id, content: 'my message', senderPubkey: SELF, groupId, createdAt: prepared.rumor.created_at * 1000,
  });
  const echo = (eventId: string) => history.append({
    ...historyEntry(groupId, { eventId, account: SELF }),
    rumor: prepared.rumor,
  });

  await echo('first');
  await echo('second');
  expect(session.onChatChanged).toHaveBeenCalled();
  expect(unreadOf(groupId)).toBe(0);
  await history.withdraw(groupId, ev('second'));
  expect(tracker.statusOf(groupId, prepared.id)).toBe('confirmed');
  await history.withdraw(groupId, ev('first'));
  expect(ownRowStatusOf(SELF, prepared.id)).toBe('failed');
  expect((await loadMessages(groupId)).messages.map((row) => row.id)).toEqual([prepared.id]);
  expect(session.send).not.toHaveBeenCalled();

  const disposing = history.dispose();
  expect(session.dispose()).toBe(disposing);
  await disposing;
  expect(tracker.statusOf(groupId, prepared.id)).toBeUndefined();
});

it('renders one decline when the authenticated sponsor republishes after an interrupted cleanup', async () => {
  const { groupId, history } = make();
  const content = JSON.stringify({
    type: 'invite_lifecycle', event: 'declined', pubkey: BOB, id: `${groupId}:invitee-ref`,
  });
  await history.append(historyEntry(groupId, { eventId: 'decline-one', account: SELF, content }));
  await history.append(historyEntry(groupId, { eventId: 'decline-two', account: SELF, content, at: 1_700_000_001 }));
  const messages = () => loadMessages(groupId).then((result) => result.messages);
  expect(await messages()).toEqual([expect.objectContaining({ content, carrierEventIds: ev('decline-one', 'decline-two') })]);
  await history.withdraw(groupId, ev('decline-one'));
  expect(await messages()).toEqual([expect.objectContaining({ content, carrierEventIds: ev('decline-two') })]);
  await history.withdraw(groupId, ev('decline-two'));
  expect(await messages()).toEqual([]);
});

it('reapplies only sending own reactions during a fold and drops a withdrawn own echo', async () => {
  const { group, groupId, history, sender, tracker } = make();
  const thread = { kind: 'group' as const, groupId };
  const target = 'rumor-target';
  const tags = [['e', target]];
  await history.append(historyEntry(groupId, { eventId: 'target', account: BOB }));
  await history.append(historyEntry(groupId, { eventId: 'peer-reaction', kind: 7, account: BOB, content: '+', tags }));
  const pending = sender.prepare(group, 7, '+', tags);

  await history.withdraw(groupId, ev('peer-reaction'));
  expect((await loadReactions(thread)).map((reaction) => reaction.reactorPubkey)).toEqual([SELF]);
  await history.append({
    ...historyEntry(groupId, { eventId: 'own-reaction', account: SELF }),
    rumor: pending.rumor,
  });
  expect(tracker.pendingSignals(groupId)).toEqual([]);
  await history.withdraw(groupId, ev('own-reaction'));
  expect(await loadReactions(thread)).toEqual([]);
});

it('does not restore withdrawn reactions when a timed-out chat retract resumes with an old snapshot', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let enter!: () => void;
  let resume!: () => void;
  let complete!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const pausedWork = new Promise<void>((resolve) => { resume = resolve; });
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  const recomputeSlot = edits.recomputeSlot;
  let paused = false;
  vi.spyOn(edits, 'recomputeSlot').mockImplementation(async (...args) => {
    if (!paused) {
      paused = true;
      enter();
      await pausedWork;
    }
    return recomputeSlot(...args);
  });
  const createDispatch = dispatcher.createGroupRumorDispatch;
  let first = true;
  vi.spyOn(dispatcher, 'createGroupRumorDispatch').mockImplementation((options) => {
    const handlers = createDispatch(options);
    return {
      ...handlers,
      async retract(input) {
        if (!first) return handlers.retract(input);
        first = false;
        try {
          await handlers.retract(input);
        } finally {
          complete();
        }
      },
    };
  });

  const { groupId, history } = make();
  const thread = { kind: 'group' as const, groupId };
  const target = historyEntry(groupId, { eventId: 'target', account: BOB });
  const reaction = (eventId: string, content: string) => historyEntry(groupId, {
    eventId, kind: 7, account: BOB, content, tags: [['e', target.rumor.id]],
  });
  await history.append(target);
  await history.append(reaction('old', '👍'));
  const timedOut = expect(history.withdraw(groupId, [target.eventId])).rejects.toMatchObject({ name: 'HistorySettleTimeoutError' });
  try {
    await entered;
    await vi.advanceTimersByTimeAsync(HISTORY_SETTLE_TIMEOUT_MS);
    await timedOut;

    await history.withdraw(groupId, ev('old'));
    await history.append(target);
    await history.append(reaction('new', '🎉'));
    expect((await loadReactions(thread)).map((row) => row.emoji)).toEqual(['🎉']);
  } finally {
    resume();
  }
  await completed;
  expect((await loadReactions(thread)).map((row) => row.emoji)).toEqual(['🎉']);
});

it('stores the original imeta alongside the parsed group image attachment for decryption', async () => {
  const { groupId, history } = make();
  const full = makeTag({}, ['role full']);
  const thumb = makeTag({ filename: 'thumb.webp' }, ['role thumb']);
  await history.append(historyEntry(groupId, {
    eventId: 'image', account: BOB, content: buildImageMessageContent('image'), tags: [full, thumb],
  }));

  const [row] = (await loadMessages(groupId)).messages;
  expect(row.attachments).toMatchObject({ full: { imeta: full }, thumb: { imeta: thumb } });
});

it('persists delete and poll signals and preserves a pending vote when the poll is recomputed', async () => {
  const { group, groupId, history, sender } = make();
  const append = (input: Omit<Parameters<typeof historyEntry>[1], 'account'>) =>
    history.append(historyEntry(groupId, { ...input, account: BOB }));
  await append({ eventId: 'message' });
  await append({ eventId: 'delete', kind: 5, content: '', tags: [['e', 'rumor-message']] });
  expect((await loadMessages(groupId)).messages[0].tombstoned).toBe(true);
  await history.withdraw(groupId, ev('delete'));
  expect((await loadMessages(groupId)).messages[0].tombstoned).toBeFalsy();

  const pollId = 'poll';
  const vote = JSON.stringify({ pollId, responses: ['a'], seq: 1 });
  await append({
    eventId: 'open', kind: 10,
    content: JSON.stringify({
      id: pollId, title: 'Choose', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
      pollType: 'singlechoice', creatorPubkey: BOB,
    }),
  });
  await append({ eventId: 'peer-vote', kind: 11, content: vote });
  await append({ eventId: 'close', kind: 12, content: JSON.stringify({ pollId, results: [], totalVoters: 0 }) });
  expect(await getPoll(groupId, pollId)).toMatchObject({ closed: true });

  sender.prepare(group, 11, vote, []);
  await history.withdraw(groupId, ev('close', 'peer-vote'));
  expect(await getPoll(groupId, pollId)).toMatchObject({ closed: false });
  expect(await loadVotes(groupId, pollId)).toEqual([expect.objectContaining({ voterPubkey: SELF, responses: ['a'] })]);
});

it.each([SELF, BOB])('announces a join only for its sponsor and still replies to profile requests', async (sponsor) => {
  const session = make();
  const { groupId, history, jobs } = session;
  const signed = finalizeEvent({
    kind: 0, created_at: 1_700_000_000, tags: [],
    content: JSON.stringify({ nickname: 'Invitee', avatar: null, updatedAt: '2026-01-01T00:00:00.000Z' }),
  }, new Uint8Array(32).fill(7));
  const markers = createSponsorDeclineMarkerStore(sponsor);
  await markers.record(groupId, signed.pubkey, 'invite-ref');
  await history.append(historyEntry(groupId, { eventId: 'profile', kind: 0, account: signed.pubkey, content: JSON.stringify(signed) }));
  await history.append(historyEntry(groupId, {
    eventId: 'request', kind: 30, account: BOB,
    content: JSON.stringify({ type: 'profile_request', targetPubkey: SELF, nonce: 'nonce' }),
  }));

  expect(await loadMemberProfiles(groupId)).toEqual([expect.objectContaining({ pubkeyHex: signed.pubkey, nickname: 'Invitee' })]);
  expect(session.onProfilesChanged).toHaveBeenCalled();
  expect(session.send).not.toHaveBeenCalled();
  expect(session.sendOwnProfile).not.toHaveBeenCalled();
  for (const job of jobs) await job();
  if (sponsor === SELF) {
    expect(session.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'application',
      rumor: expect.objectContaining({
        kind: 9,
        content: JSON.stringify({ type: 'invite_lifecycle', event: 'accepted', pubkey: signed.pubkey }),
      }),
    }));
    expect(await markers.get(groupId, signed.pubkey)).toBeUndefined();
  } else {
    expect(session.send).not.toHaveBeenCalled();
    expect(await markers.get(groupId, signed.pubkey)).toMatchObject({ inviteeRef: 'invite-ref' });
  }
  expect(session.sendOwnProfile).toHaveBeenCalledExactlyOnceWith(groupId);
});


it.each([true, false])('keeps surviving held poll-close carriers across replay (withdraw before open: %s)', async (withdrawBeforeOpen) => {
  const { groupId, history } = make();
  const pollId = 'held-poll';
  const rumorId = 'shared-close';
  const content = JSON.stringify({ type: 'poll_close', pollId, title: 'ignored', results: [], totalVoters: 0 });
  for (const eventId of ['E1', 'E2']) {
    await history.append(historyEntry(groupId, { eventId, rumorId, account: BOB, content }));
  }
  const pending = () => loadPendingCloseAnnouncements(groupId, pollId);
  expect((await pending()).map((row) => row.carrierEventId)).toEqual(ev('E1', 'E2'));
  if (withdrawBeforeOpen) {
    await history.withdraw(groupId, ev('E1'));
    expect((await pending()).map((row) => row.carrierEventId)).toEqual(ev('E2'));
  }
  await history.append(historyEntry(groupId, {
    eventId: 'open', kind: 10, account: BOB,
    content: JSON.stringify({ id: pollId, title: 'Choose', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], pollType: 'singlechoice', creatorPubkey: BOB }),
  }));
  const messages = async () => (await loadMessages(groupId)).messages.filter((row) => row.id === rumorId);
  expect(await pending()).toEqual([]);
  expect(await messages()).toEqual([expect.objectContaining({ carrierEventIds: ev(...(withdrawBeforeOpen ? ['E2'] : ['E1', 'E2'])) })]);
  if (!withdrawBeforeOpen) {
    await history.withdraw(groupId, ev('E1'));
    expect(await messages()).toEqual([expect.objectContaining({ carrierEventIds: ev('E2') })]);
  }
  await history.withdraw(groupId, ev('E2'));
  expect(await messages()).toEqual([]);
});

it('replays legacy held poll-close announcements without a carrier', async () => {
  const { groupId, history } = make();
  const pollId = 'legacy-held-poll';
  await queuePendingCloseAnnouncement({ groupId, pollId, senderPubkey: BOB, rumorId: 'legacy-close', createdAt: 1_700_000_000 });
  await history.append(historyEntry(groupId, {
    eventId: 'open', kind: 10, account: BOB,
    content: JSON.stringify({ id: pollId, title: 'Choose', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], pollType: 'singlechoice', creatorPubkey: BOB }),
  }));
  expect((await loadMessages(groupId)).messages).toEqual([expect.objectContaining({ id: 'legacy-close' })]);
  expect(await loadPendingCloseAnnouncements(groupId, pollId)).toEqual([]);
});


it('upgrades a legacy held announcement when the same rumor is redelivered with carriers', async () => {
  const { groupId, history } = make();
  const pollId = 'upgrade-held-poll';
  const rumorId = 'upgrade-close';
  await queuePendingCloseAnnouncement({ groupId, pollId, senderPubkey: BOB, rumorId, createdAt: 1_700_000_000 });
  const content = JSON.stringify({ type: 'poll_close', pollId, title: 'ignored', results: [], totalVoters: 0 });
  for (const eventId of ['E1', 'E2']) await history.append(historyEntry(groupId, { eventId, rumorId, account: BOB, content }));
  expect((await loadPendingCloseAnnouncements(groupId, pollId)).map((row) => row.carrierEventId)).toEqual(ev('E1', 'E2'));
  await history.append(historyEntry(groupId, {
    eventId: 'open', kind: 10, account: BOB,
    content: JSON.stringify({ id: pollId, title: 'Choose', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], pollType: 'singlechoice', creatorPubkey: BOB }),
  }));
  await history.withdraw(groupId, ev('E1'));
  expect((await loadMessages(groupId)).messages).toEqual([expect.objectContaining({ id: rumorId, carrierEventIds: ev('E2') })]);
});
