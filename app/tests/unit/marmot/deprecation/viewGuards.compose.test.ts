// @vitest-environment node
/**
 * AC-VIEW-2 (message half): each compose action, called directly for a DEPRECATED group, is refused with the
 * typed `GroupDeprecatedError` at the function boundary and leaves no storage write, no optimistic row and no
 * publish on the recording transport. Every test fails when its guard is removed.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { clear, createStore } from 'idb-keyval';
import { getPublicKey, generateSecretKey } from 'nostr-tools/pure';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { GroupDeprecatedError } from '@/src/lib/marmot/deprecatedGroupGuard';
import {
  performGroupDeleteMessage, performGroupEditMessage, performGroupReaction, performGroupSendImage, performGroupSendMessage,
} from '@/src/context/ChatStoreContext';
import { performCastVote, performClosePoll, performCreatePoll } from '@/src/context/PollStoreContext';
import { loadMessages, appendMessage, type ChatMessage } from '@/src/lib/marmot/chatPersistence';
import { loadPendingVotes, loadVotes, savePoll } from '@/src/lib/marmot/pollPersistence';
import { loadReactions } from '@/src/lib/reactions/api';
import { snapshotHistory } from './legacySeed';
import { createRecordingGroup } from '../../helpers/recordingGroup';

vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, snapshot: () => unknown) => snapshot() }));

const secret = generateSecretKey();
const OWN = getPublicKey(secret);
const PRIV = Buffer.from(secret).toString('hex');
const GROUP_ID = 'de'.repeat(32);
const deprecated = () => true;

let recording: ReturnType<typeof createRecordingGroup>;
let sender: ReturnType<typeof createGroupRumorSender>;
let tracker: ReturnType<typeof createOwnRowTracker>;
let setMessages: Mock<(updater: (prev: ChatMessage[]) => ChatMessage[]) => void>;

beforeEach(async () => {
  for (const [db, name] of [['keyval-store', 'keyval'], ['few-member-profiles', 'profiles']] as const) await clear(createStore(db, name));
  recording = createRecordingGroup(GROUP_ID, OWN);
  tracker = createOwnRowTracker({ ports: { setStatus: () => undefined } });
  // The sender deliberately has NO deprecation predicate here: these tests pin the guard of each action itself.
  sender = createGroupRumorSender({ ownPubkey: OWN, tracker });
  setMessages = vi.fn<(updater: (prev: ChatMessage[]) => ChatMessage[]) => void>();
});
afterEach(() => tracker.dispose());

const message = (over: Partial<ChatMessage> = {}): ChatMessage => ({ id: 'a1'.repeat(32), content: 'old history', senderPubkey: OWN, groupId: GROUP_ID, createdAt: 1_700_000_000_000, ...over });

async function expectRefusedUntouched(action: () => Promise<unknown>) {
  const before = await snapshotHistory();
  await expect(action()).rejects.toBeInstanceOf(GroupDeprecatedError);
  await expect(action()).rejects.toMatchObject({ code: 'group-deprecated', groupId: GROUP_ID });
  expect(recording.published).toEqual([]);
  expect(setMessages).not.toHaveBeenCalled();
  expect(tracker.statusOf(GROUP_ID, 'any')).toBeUndefined();
  expect(await snapshotHistory()).toEqual(before);
}

describe('compose actions refuse a deprecated group at the function boundary', () => {
  it('send text', async () => {
    await expectRefusedUntouched(() => performGroupSendMessage('hello', { group: recording.group, sender, groupId: GROUP_ID, pubkey: OWN, setMessages, isGroupDeprecated: deprecated }));
  });

  it('send image (button, paste and drop all call this action)', async () => {
    const groupImages = { sendImage: vi.fn(async () => { recording.published.push('blossom.upload'); throw new Error('must not run'); }), loadImage: vi.fn() };
    await expectRefusedUntouched(() => performGroupSendImage(new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }), 'cap', {
      group: recording.group, groupImages: groupImages as never, groupId: GROUP_ID, pubkey: OWN, setMessages, isGroupDeprecated: deprecated,
    }));
    expect(groupImages.sendImage).not.toHaveBeenCalled();
  });

  it.each([{ isRemoval: false }, { isRemoval: true }])('react (removal: $isRemoval)', async ({ isRemoval }) => {
    await appendMessage(GROUP_ID, message());
    await expectRefusedUntouched(() => performGroupReaction('+', message(), isRemoval, { group: recording.group, sender, groupId: GROUP_ID, pubkey: OWN, privateKeyHex: PRIV, isGroupDeprecated: deprecated }));
    expect(await loadReactions({ kind: 'group', groupId: GROUP_ID })).toEqual([]);
  });

  it('edit own message', async () => {
    await appendMessage(GROUP_ID, message());
    await expectRefusedUntouched(() => performGroupEditMessage(message().id, 'changed', {
      group: recording.group, sender, groupId: GROUP_ID, privateKeyHex: PRIV, pubkey: OWN, setMessages, isGroupDeprecated: deprecated,
      resolveAuthoritativeGroupRev: async () => 0, getSnapshot: () => message(),
    }));
    expect((await loadMessages(GROUP_ID)).messages[0].content).toBe('old history');
  });

  it('delete own message', async () => {
    await appendMessage(GROUP_ID, message());
    await expectRefusedUntouched(() => performGroupDeleteMessage(message().id, {
      group: recording.group, sender, groupId: GROUP_ID, privateKeyHex: PRIV, pubkey: OWN, setMessages, isGroupDeprecated: deprecated,
      resolveAuthoritativeGroupRev: async () => 0, getSnapshot: () => message(),
    }));
    expect((await loadMessages(GROUP_ID)).messages[0].tombstoned).toBeUndefined();
  });

  it('vote (no durable vote sequence is reserved)', async () => {
    await expectRefusedUntouched(() => performCastVote('poll-1', ['A'], { groupId: GROUP_ID, group: recording.group, sender, pubkey: OWN, isGroupDeprecated: deprecated }));
    expect(await loadPendingVotes(GROUP_ID, 'poll-1')).toEqual([]);
    expect(await loadVotes(GROUP_ID, 'poll-1')).toEqual([]);
  });

  it('create poll', async () => {
    const sendChatMessage = vi.fn(async () => undefined);
    await expectRefusedUntouched(() => performCreatePoll('Q', undefined, [{ label: 'x' }, { label: 'y' }], 'singlechoice', {
      groupId: GROUP_ID, group: recording.group, sender, pubkey: OWN, sendChatMessage, isGroupDeprecated: deprecated,
    }));
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it('close poll', async () => {
    const poll = { id: 'poll-1', groupId: GROUP_ID, title: 'Q', options: [{ id: 'A', label: 'x' }], pollType: 'singlechoice' as const, creatorPubkey: OWN, createdAt: 1, closed: false };
    await savePoll(poll);
    const sendChatMessage = vi.fn(async () => undefined);
    await expectRefusedUntouched(() => performClosePoll('poll-1', [poll], {}, {
      groupId: GROUP_ID, group: recording.group, sender, pubkey: OWN, sendChatMessage, isGroupDeprecated: deprecated,
    }));
    expect(sendChatMessage).not.toHaveBeenCalled();
  });
});

describe('the sender is the backstop for every send path', () => {
  const guarded = () => createGroupRumorSender({ ownPubkey: OWN, tracker, isGroupDeprecated: (id) => id === GROUP_ID });

  it.each([
    ['prepare', async (s: ReturnType<typeof guarded>) => s.prepare(recording.group, 9, 'x', [])],
    ['sendGroupRumor', async (s: ReturnType<typeof guarded>) => s.sendGroupRumor(recording.group, 9, 'x', [])],
    ['sendGroupRumor (conditioned notice)', async (s: ReturnType<typeof guarded>) => s.sendGroupRumor(recording.group, 9, 'x', [], { publication: { operationRef: 'op', requiresCleanup: {} as never } })],
    ['retry', async (s: ReturnType<typeof guarded>) => s.retry(recording.group, 'a'.repeat(64))],
  ])('%s refuses before registering a row or sending', async (_name, run) => {
    await expect(run(guarded())).rejects.toMatchObject({ code: 'group-deprecated', groupId: GROUP_ID });
    expect(recording.published).toEqual([]);
    expect(tracker.statusOf(GROUP_ID, 'a'.repeat(64))).toBeUndefined();
  });

  it('still sends to a group that is not deprecated', async () => {
    const live = createRecordingGroup('ff'.repeat(32), OWN);
    await guarded().sendGroupRumor(live.group, 9, 'x', []);
    expect(live.published).toEqual(['group.send']);
  });
});
