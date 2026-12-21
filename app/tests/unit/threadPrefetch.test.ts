import { afterEach, expect, it, vi } from 'vitest';
import { mirroredThread } from '@/src/lib/marmot/mirroredThread';
import { get } from 'idb-keyval';
import { loadMessages, prefetchMessages, clearMessages } from '@/src/lib/marmot/chatPersistence';
import { fetchDmHistory, invalidateGiftHistory, prefetchDmHistory } from '@/src/lib/dmHistory';
import { connectInboxNdk, fetchEventsWithTimeout, type FetchResult } from '@/src/lib/ndkClient';

vi.mock('idb-keyval', () => ({ get: vi.fn(), del: vi.fn(), set: vi.fn(), keys: vi.fn(async () => []) }));
vi.mock('@/src/lib/ndkClient', () => ({ connectInboxNdk: vi.fn(), fetchEventsWithTimeout: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it('reads group and DM rows before opening, preserving the DM repair request', async () => {
  const tokens = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => tokens.get(key) ?? null,
    setItem: (key: string, value: string) => tokens.set(key, value),
    removeItem: (key: string) => tokens.delete(key),
  });
  const read = vi.mocked(get).mockResolvedValue([{ id: 'legacy', content: 'hello' }]);
  prefetchMessages('alice', ['garden', 'dm:bob']);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(read.mock.calls).toEqual([['few:messages:garden'], ['few:messages:dm:bob']]);
  expect((await mirroredThread('garden', 'alice')).cursor).toBe('legacy');
  expect((await loadMessages('dm:bob', 'alice')).refetchIds).toEqual(['legacy']);
  expect(read).toHaveBeenCalledTimes(2);
  read.mockResolvedValue([]);
  expect((await mirroredThread('garden')).messages).toEqual([]);
  expect((await loadMessages('garden', 'other')).messages).toEqual([]);
});

it('retries failed reads and discards an in-flight snapshot cleared during open', async () => {
  let finish!: (messages: unknown[]) => void;
  vi.mocked(get).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new Error('busy')).mockResolvedValue([]);
  prefetchMessages('alice', ['old', 'failed']);
  const opening = loadMessages('old', 'alice');
  await Promise.resolve();
  await clearMessages('old');
  finish([{ id: 'removed' }]);
  expect((await opening).messages).toEqual([]);
  expect((await loadMessages('failed', 'alice')).messages).toEqual([]);
});

it('shares account history without sending peer filters, isolates legacy events and retries incomplete batches', async () => {
  const inbox = { subscribe: vi.fn() };
  vi.mocked(connectInboxNdk).mockResolvedValue(inbox);
  function result(...events: unknown[]): FetchResult {
    return { events: new Set(events), timedOut: false } as FetchResult;
  }
  const fetch = vi.mocked(fetchEventsWithTimeout).mockResolvedValue(result())
    .mockResolvedValueOnce(result({ pubkey: 'bob' }, { pubkey: 'carol' }))
    .mockResolvedValueOnce(result({ tags: [['p', 'bob']] }, { tags: [['p', 'carol']] }))
    .mockResolvedValueOnce(result({ id: 'wrap' }));
  prefetchDmHistory('key', 'alice');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  expect(JSON.stringify(fetch.mock.calls)).not.toContain('bob');
  for (const peer of ['bob', 'carol']) {
    const [incoming, outgoing, gifts] = await fetchDmHistory(inbox, 'alice', peer, false);
    expect([...incoming.events]).toEqual([{ pubkey: peer }]);
    expect([...outgoing.events]).toEqual([{ tags: [['p', peer]] }]);
    expect([...gifts.events]).toEqual([{ id: 'wrap' }]);
  }
  expect(fetch).toHaveBeenCalledTimes(3);
  fetch.mockResolvedValueOnce(result(...Array.from({ length: 200 }, () => ({}))))
    .mockResolvedValueOnce({ ...result(), failure: { issue: 'unavailable' } });
  prefetchDmHistory('key', 'another');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(6));
  await fetchDmHistory(inbox, 'another', 'bob', false);
  expect(fetch).toHaveBeenCalledTimes(8);
  await fetchDmHistory(inbox, 'another', 'bob', true);
  expect(fetch).toHaveBeenCalledTimes(11);

  invalidateGiftHistory(inbox, 'alice');
  fetch.mockResolvedValueOnce(result({ id: 'later-reaction' }));
  const [, , updated] = await fetchDmHistory(inbox, 'alice', 'bob', false);
  expect([...updated.events]).toEqual([{ id: 'later-reaction' }]);
  expect(fetch).toHaveBeenCalledTimes(12);
});
