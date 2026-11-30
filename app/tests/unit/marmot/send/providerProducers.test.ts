import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { getPublicKey } from 'nostr-tools/pure';
import React, { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatStoreProvider, useChatStore } from '@/src/context/ChatStoreContext';
import { PollStoreProvider, usePollStore } from '@/src/context/PollStoreContext';
import { useMarmot } from '@/src/context/MarmotContext';
import type { Poll } from '@/src/lib/marmot/pollPersistence';
import { loadMessages } from '@/src/lib/marmot/chatPersistence';
import { interruptedTexts } from '@/src/lib/marmot/send/interruptedText';
import { createGroupRumorSender, createOwnRowTracker, type SendableGroup } from '@/src/lib/marmot/send';
import { installLocalStorage } from '../handlers/realApp';
import { _resetPendingOwnSends } from '@/src/lib/pendingOwnSends';

vi.mock('@/src/context/MarmotContext', () => ({ useMarmot: vi.fn() }));
vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>();
  return { ...react, useState: vi.fn(react.useState) };
});

const privateKeyHex = '01'.repeat(32);
const pubkey = getPublicKey(Buffer.from(privateKeyHex, 'hex'));

function setup(id: string) {
  const tracker = createOwnRowTracker({ ports: { setStatus: () => {} } });
  const groupSender = createGroupRumorSender({ ownPubkey: pubkey, tracker, guardApplicationPublications: true });
  vi.mocked(useMarmot).mockReturnValue({ groupSender } as ReturnType<typeof useMarmot>);
  const send = vi.fn<SendableGroup['send']>().mockResolvedValue(undefined);
  const group = { id, send, pendingIntents: async () => [] } as unknown as MarmotGroup;
  return { tracker, send, props: { groupId: id, group, pubkey } };
}

function readProvider<T>(render: (child: React.ReactElement) => React.ReactElement, useStore: () => T): T {
  let store!: T;
  function Probe() {
    store = useStore();
    return null;
  }
  renderToStaticMarkup(render(createElement(Probe)));
  return store;
}

afterEach(() => {
  vi.mocked(useState).mockReset();
  _resetPendingOwnSends();
  vi.unstubAllGlobals();
});

describe('AC-SEND-3 provider producers', () => {
  it('sends chat and reactions through the group application sender', async () => {
    installLocalStorage();
    const { tracker, send, props } = setup('producer-chat');
    try {
      const chat = readProvider(
        (child) => createElement(ChatStoreProvider, { ...props, privateKeyHex, children: child }),
        useChatStore,
      );
      let journalAtDispatch: ReturnType<typeof interruptedTexts> = [];
      send.mockImplementationOnce(async () => { journalAtDispatch = interruptedTexts(pubkey, props.groupId); });
      await chat.sendMessage('Hello group');
      expect(interruptedTexts(pubkey, props.groupId)).toEqual([]);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type: 'application', rumor: expect.objectContaining({ kind: 9, content: 'Hello group' }),
      }));
      const [{ rumor, operationRef }] = send.mock.calls[0];
      expect(operationRef).toEqual(expect.any(String));
      expect(journalAtDispatch).toEqual([{
        id: rumor.id, content: rumor.content, createdAt: rumor.created_at, operationRef,
      }]);
      send.mockClear();

      await chat.sendReaction('👍', {
        id: rumor.id, content: rumor.content, createdAt: rumor.created_at * 1000,
        senderPubkey: pubkey, groupId: props.groupId,
      });
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type: 'application', rumor: expect.objectContaining({
          kind: 7, content: '👍', tags: [['e', rumor.id], ['k', '9']],
        }),
      }));
    } finally {
      tracker.dispose();
    }
  });

  it('records the new text operation before an explicit chat Retry reaches the SDK', async () => {
    installLocalStorage();
    const { tracker, send, props } = setup('composer-text-retry');
    try {
      const chat = readProvider(child => createElement(ChatStoreProvider, { ...props, privateKeyHex, children: child }), useChatStore);
      send.mockRejectedValueOnce(new Error('failed'));
      await chat.sendMessage('Please retry this');
      const [{ rumor, operationRef: original }] = send.mock.calls[0];
      send.mockImplementationOnce(async intent => {
        expect(intent.operationRef).not.toBe(original);
        expect(interruptedTexts(pubkey, props.groupId)).toEqual([{
          id: rumor.id, content: rumor.content, createdAt: rumor.created_at, operationRef: intent.operationRef, retry: true,
        }]);
      });
      await chat.retryMessage(rumor.id);
      expect(interruptedTexts(pubkey, props.groupId)).toEqual([]);
    } finally {
      tracker.dispose();
    }
  });

  it.each(['setItem', 'removeItem'] as const)('still publishes and persists the chat row when localStorage.%s throws', async (method) => {
    installLocalStorage();
    vi.spyOn(localStorage, method).mockImplementation(() => {
      throw new DOMException('Storage unavailable', method === 'setItem' ? 'QuotaExceededError' : 'SecurityError');
    });
    const { tracker, send, props } = setup(`storage-denied-${method}`);
    try {
      const chat = readProvider(
        (child) => createElement(ChatStoreProvider, { ...props, privateKeyHex, children: child }),
        useChatStore,
      );
      await chat.sendMessage('Still deliver this');
      expect(send).toHaveBeenCalledTimes(1);
      const [{ rumor }] = send.mock.calls[0];
      await expect.poll(async () => (await loadMessages(props.groupId)).messages.map(row => row.id)).toEqual([rumor.id]);
    } finally {
      tracker.dispose();
    }
  });

  it('sends poll open, vote and close as kinds 10, 11 and 12', async () => {
    const { tracker, send, props } = setup('producer-poll');
    try {
      const render = (child: React.ReactElement) => createElement(PollStoreProvider, { ...props, children: child });
      const polls = readProvider(render, usePollStore);
      const title = 'Lunch?';
      const options = [{ id: 'A', label: 'Soup' }, { id: 'B', label: 'Salad' }];
      const pollId = await polls.createPoll(title, undefined, options, 'singlechoice');
      expect(pollId).toEqual(expect.any(String));
      await polls.castVote(pollId!, ['A']);

      // Server rendering skips effects. Seed the poll state that the provider loads after the open rumor echoes.
      const poll: Poll = {
        id: pollId!, groupId: props.groupId, title, options, pollType: 'singlechoice',
        creatorPubkey: pubkey, createdAt: Date.now(), closed: false,
      };
      vi.mocked(useState).mockImplementationOnce(() => React.useState<unknown>([poll]));
      await readProvider(render, usePollStore).closePoll(poll.id);

      expect(send.mock.calls.map(([{ type, rumor }]) => [type, rumor.kind, JSON.parse(rumor.content)])).toEqual([
        ['application', 10, { id: pollId, title, options, pollType: 'singlechoice', creatorPubkey: pubkey }],
        ['application', 11, { pollId, responses: ['A'], seq: 1 }],
        ['application', 12, { pollId, results: options.map(({ id, label }) => ({ optionId: id, label, count: 0 })), totalVoters: 0 }],
      ]);
    } finally {
      tracker.dispose();
    }
  });
});
