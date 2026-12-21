import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, keys, set } from 'idb-keyval';
import { connectGroupTabs, holdGroupSession, trackedActions } from '@/src/lib/marmot/groupTabs';
import { clearTabTexts, uncertainTexts, reconcileTabTexts, textMailbox, type ExecuteText } from '@/src/lib/marmot/send/tabText';
import type { Group } from '@/src/types';

class Bus {
  static peers = new Set<Bus>();
  onmessage?: (event: {data: unknown}) => void;
  constructor(readonly scope: string) { Bus.peers.add(this); }
  postMessage(data: unknown) {
    for (const peer of Bus.peers) if (peer !== this && peer.scope === this.scope) peer.onmessage?.({ data });
  }
  close() { Bus.peers.delete(this); }
}

beforeEach(() => {
  const values = new Map<string,string>();
  vi.stubGlobal('localStorage', {
    setItem: (key: string, value: string) => values.set(key, value),
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal('window', {});
  vi.stubGlobal('BroadcastChannel', Bus);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Bus.peers.clear();
});

const connect = (account = 'alice', refresh = vi.fn()) => connectGroupTabs(account, null, refresh, async () => 'refused')!;
it('prefers the requested tab across queued contenders only until the request expires', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const a = connect(), b = connect(), c = connect(), other = connect('bob');
  a.setOwner(true);
  other.setOwner(true);
  b.request!();
  expect(other.shouldYield()).toBe(false);
  expect(a.shouldYield()).toBe(true);
  a.setOwner(false);
  expect([a.defer(), b.defer(), c.defer(), other.defer()]).toEqual([true, false, true, false]);
  b.close();
  vi.advanceTimersByTime(9000);
  expect(c.defer()).toBe(false);
});
it('does not interrupt a draft or command and ignores an expired claim', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const a = connect(), b = connect();
  a.setOwner(true);
  const release = holdGroupSession();
  b.request!();
  expect(a.shouldYield()).toBe(false);
  release();
  const command = trackedActions({ run: () => new Promise(resolve => setTimeout(resolve, 9000)) }).run();
  expect(a.shouldYield()).toBe(false);
  await vi.advanceTimersByTimeAsync(9000);
  await command;
  expect(a.shouldYield()).toBe(false);
  b.request!();
  expect(a.shouldYield()).toBe(true);
});
it('invalidates only waiting views of this account and fails closed without a channel', () => {
  const match = vi.fn(), unrelated = vi.fn();
  const owner = connect();
  connect('alice', match);
  connect('bob', unrelated);
  owner.setOwner(true);
  owner.changed();
  expect(match).toHaveBeenCalledOnce();
  expect(unrelated).not.toHaveBeenCalled();
  vi.stubGlobal('BroadcastChannel', undefined);
  expect(connect()).toBeNull();
});

const group = { accountPubkey: 'alice', id: 'group', createdAt: 123 } as Group;
it.each(['confirmed', 'interrupted'] as const)('claims a duplicated notification once and reports %s', async mode => {
  const execute = vi.fn<ExecuteText>(async (intent, bind) => {
    expect(intent.content).toBe('hello');
    await bind({ rumorId: 'canonical', operationRef: 'ref' });
    const [key] = await keys();
    expect(await get(key)).toMatchObject({ rumorId: 'canonical', operationRef: 'ref', content: undefined });
    if (mode === 'interrupted') throw new Error('lost result');
    return 'confirmed';
  });
  const receiver = textMailbox('alice', () => true, message => sender.receive(message as Record<string, unknown>, ''), execute);
  const sender = textMailbox('alice', () => true, message => {
    expect(JSON.stringify(message)).not.toContain('hello');
    for (let i = 0; i < 3; i++) receiver.receive(message as Record<string, unknown>, 'session');
  }, execute);
  sender.receive({ type: 'owner', session: 'session' }, '');
  expect(await sender.send(group, 'hello')).toBe(mode === 'confirmed' ? 'confirmed' : 'unknown');
  expect(execute).toHaveBeenCalledOnce();
  expect(await uncertainTexts('alice', group.id, group.createdAt)).toHaveLength(mode === 'confirmed' ? 0 : 1);
  if (mode === 'interrupted') {
    await reconcileTabTexts('alice', group.id, { confirmed: new Set(['other']) }, async () => true);
    await reconcileTabTexts('alice', group.id, { confirmed: new Set(['ref']) }, async () => false);
    expect(await uncertainTexts('alice', group.id, group.createdAt)).toHaveLength(1);
    await reconcileTabTexts('alice', group.id, { confirmed: new Set(['ref']) }, async () => true);
    expect(await uncertainTexts('alice', group.id, group.createdAt)).toEqual([]);
  }
  await clearTabTexts('alice');
  expect(await keys()).toEqual([]);
});

it('rejects a mailbox update aborted before the read and leaves the request available for reconciliation', async () => {
  const key = 'few:tab-text:alice:' + Date.now() + ':test';
  const row = { groupId: group.id, operationRef: 'ref', rumorId: 'message', outcome: 'unknown' };
  await set(key, row);
  const original = IDBObjectStore.prototype.get;
  const read = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, id) {
    const request = original.call(this, id);
    if (id === key && this.transaction.mode === 'readwrite') this.transaction.abort();
    return request;
  });
  const reconcile = () => reconcileTabTexts('alice', group.id, { echo: 'message' }, async () => true);
  try {
    await expect(reconcile()).rejects.toThrow('transaction aborted');
    expect(await get(key)).toEqual(row);
  } finally {
    read.mockRestore();
  }
  await reconcile();
  expect(await get(key)).toMatchObject({ outcome: 'confirmed' });
  await clearTabTexts('alice');
});

it('does not publish a queued handoff after a device reset', () => {
  const owner = connect(), follower = connect();
  owner.setOwner(true);
  follower.request!();
  localStorage.setItem('lp_deviceResetGeneration_v1', 'changed');
  expect(owner.shouldYield()).toBe(false);
  expect(localStorage.getItem('["few-groups-v1","alice",null]')).toBeNull();
  owner.close();
  follower.close();
});

it('requires a current owner approval and rechecks the device generation', async () => {
  let allowed = true;
  const owner = connectGroupTabs('alice', null, vi.fn(), async () => 'refused', vi.fn(), undefined,
    (id, createdAt) => allowed && id === group.id && createdAt === group.createdAt)!;
  owner.setOwner(true);
  const follower = connect();
  expect(await follower.verifyView(group.id, 1000)).toBe(false);
  expect(await follower.verifyView(group.id, group.createdAt)).toBe(true);
  allowed = false;
  expect(await follower.verifyView(group.id, group.createdAt)).toBe(false);
  allowed = true;
  localStorage.setItem('lp_deviceResetGeneration_v1', 'changed');
  expect(await follower.verifyView(group.id, group.createdAt)).toBe(false);
});

it('treats a channel reply without a committed outcome as a hint and expires an abandoned payload', async () => {
  const execute = vi.fn<ExecuteText>(async () => 'confirmed');
  let posted: Record<string, unknown> | undefined;
  const tab = textMailbox('alice', () => true, event => { posted = event as Record<string, unknown>; }, execute);
  tab.receive({ type: 'owner', session: 'owner' }, '');
  const pending = tab.send(group, 'abandoned');
  await vi.waitFor(() => expect(posted).toBeDefined());
  tab.receive({ ...posted, type: 'result', outcome: 'confirmed' }, '');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 11_000);
  await clearTabTexts('alice', Date.now());
  expect(await uncertainTexts('alice', group.id, group.createdAt)).toHaveLength(1);
  expect((await get((await keys())[0])).content).toBeUndefined();
  tab.receive(posted!, 'owner');
  tab.close();
  expect(await pending).toBe('unknown');
  await clearTabTexts('alice');
  expect(await keys()).toEqual([]);
  expect(execute).not.toHaveBeenCalled();
});
