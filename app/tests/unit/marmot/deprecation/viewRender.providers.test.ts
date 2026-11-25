// @vitest-environment node
/**
 * H1: the chat and poll providers, RUN (effects included) for a deprecated group (group = null), load the stored
 * history. Any phrasing of a "no handle, no history" gate in the providers' load effects fails here.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore } from 'idb-keyval';
import type { ReactElement } from 'react';
import { appendMessage } from '@/src/lib/marmot/chatPersistence';
import { savePoll } from '@/src/lib/marmot/pollPersistence';
import { HookRuntime } from '../../helpers/hookRuntime';

vi.mock('react', async (importOriginal) => {
  const real = await importOriginal<typeof import('react')>();
  const { dispatchedHooks } = await import('../../helpers/hookRuntime');
  const hooks = { ...dispatchedHooks, useContext: () => ({ sendMessage: async () => undefined }) };
  return { ...real, ...hooks, default: { ...real, ...hooks } };
});
vi.mock('@/src/context/MarmotContext', () => ({
  useMarmot: () => ({ groupSender: null, groupImages: null, isGroupDeprecated: () => true }),
}));

const { ChatStoreProvider } = await import('@/src/context/ChatStoreContext');
const { PollStoreProvider } = await import('@/src/context/PollStoreContext');

const GROUP_ID = 'ef'.repeat(32);
const OWN = 'aa'.repeat(32);
const PEER = 'bb'.repeat(32);

beforeEach(async () => {
  vi.stubGlobal('window', {}); // the dev-only message-edit bridge
  for (const [db, name] of [['keyval-store', 'keyval']] as const) await clear(createStore(db, name));
});

const valueOf = (runtime: HookRuntime) => (runtime.output as ReactElement<{ value: Record<string, unknown> }>).props.value;

describe('providers of a group without a live handle', () => {
  it('ChatStoreProvider loads the stored messages', async () => {
    await appendMessage(GROUP_ID, { id: 'm1', content: 'history line', senderPubkey: PEER, groupId: GROUP_ID, createdAt: 1 });
    const runtime = new HookRuntime(ChatStoreProvider as never, { groupId: GROUP_ID, group: null, pubkey: OWN, chatVersion: 0, children: null });
    runtime.render();
    await runtime.settle();
    expect((valueOf(runtime).messages as Array<{ content: string }>).map((m) => m.content)).toEqual(['history line']);
    expect(valueOf(runtime).loading).toBe(false);
    runtime.unmount();
  });

  it('PollStoreProvider loads the stored polls', async () => {
    await savePoll({ id: 'p1', groupId: GROUP_ID, title: 'Question', options: [{ id: 'A', label: 'x' }], pollType: 'singlechoice', creatorPubkey: PEER, createdAt: 1, closed: false });
    const runtime = new HookRuntime(PollStoreProvider as never, { groupId: GROUP_ID, group: null, pubkey: OWN, pollVersion: 0, children: null });
    runtime.render();
    await runtime.settle();
    expect((valueOf(runtime).polls as Array<{ id: string }>).map((p) => p.id)).toEqual(['p1']);
    runtime.unmount();
  });

  it('a different group id resets the view (no history of the previous thread)', async () => {
    await appendMessage(GROUP_ID, { id: 'm1', content: 'history line', senderPubkey: PEER, groupId: GROUP_ID, createdAt: 1 });
    const runtime = new HookRuntime(ChatStoreProvider as never, { groupId: GROUP_ID, group: null, pubkey: OWN, chatVersion: 0, children: null });
    runtime.render();
    await runtime.settle();
    runtime.props = { ...runtime.props, groupId: 'other' };
    runtime.render();
    await runtime.settle();
    expect(valueOf(runtime).messages).toEqual([]);
    runtime.unmount();
  });
});
