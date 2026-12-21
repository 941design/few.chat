/**
 * Bug dm-arrival-during-wipe-persists: nothing the app writes after a device wipe began may outlive it.
 *
 * Behaviour under test: while the wipe checkpoint is present, an inbound DM (and the contact / unread /
 * relay / call-config / message-store writes it triggers) is dropped; once no wipe is pending the very same
 * calls persist as before. The wipe's own clears (del/delMany) must keep working while fenced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store: Record<string, string> = {};
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => { store[k] = v; },
    removeItem: (k: string) => { delete store[k]; },
    clear: () => { Object.keys(store).forEach((k) => delete store[k]); },
  },
  writable: true,
});

const idb = new Map<string, unknown>();
vi.mock('idb-keyval', async (importOriginal) => ({
  ...(await importOriginal<typeof import('idb-keyval')>()),
  get: async (k: string) => idb.get(k),
  set: async (k: string, v: unknown) => { idb.set(k, v); },
  del: async (k: string) => { idb.delete(k); },
  delMany: async (ks: string[]) => { ks.forEach((k) => idb.delete(k)); },
  keys: async () => [...idb.keys()],
}));

const openDmPlaneRumor = vi.hoisted(() => vi.fn());
vi.mock('@/src/lib/dmPlaneRumor', () => ({ openDmPlaneRumor }));

vi.mock('@/src/lib/directMessages', async () => {
  const mod = await vi.importActual<typeof import('@/src/lib/directMessages')>('@/src/lib/directMessages');
  return { ...mod, decryptDirectPayload: vi.fn(async () => ({ type: 'text', content: 'hello' })) };
});

const { DEVICE_WIPE_KEY, isDeviceWipeFenced, fencedSetItem } = await import('@/src/lib/deviceWipeLock');
const { suspendBackups, resetBackupSuspensionForTests } = await import('@/src/lib/backup/suspension');
const { DEVICE_WIPE_STARTED_EVENT } = await import('@/src/lib/storage');
const { rememberContact, rememberPendingContact, readStoredContacts } = await import('@/src/lib/contacts');
const { appendMessage, loadMessages, clearAllMessages } = await import('@/src/lib/marmot/chatPersistence');
const { markDirectMessagesRead } = await import('@/src/lib/unreadStore');
const { saveRelays } = await import('@/src/lib/relay');
const { setTurnServer, getStoredTurnServer } = await import('@/src/lib/calls/turnConfig');
const { rememberKnownPeer, loadKnownPeers } = await import('@/src/lib/knownPeers');
const { subscribeDirectMessageNotifications } = await import('@/src/lib/directMessageNotifications');
const { directConversationId } = await import('@/src/lib/directMessages');
const { STORAGE_KEYS } = await import('@/src/types');

const OWN = 'a'.repeat(64);
const PEER = 'b'.repeat(64);
const startWipe = () => { store[DEVICE_WIPE_KEY] = JSON.stringify({ generation: 'g', pending: ['local'], credentials: {} }); };
const message = { id: 'm1', content: 'hi', senderPubkey: PEER, groupId: directConversationId(PEER), createdAt: 1 };

beforeEach(() => {
  resetBackupSuspensionForTests();
  localStorage.clear();
  idb.clear();
});

describe('the fence predicate', () => {
  it('is up exactly while the wipe checkpoint exists', () => {
    expect(isDeviceWipeFenced()).toBe(false);
    startWipe();
    expect(isDeviceWipeFenced()).toBe(true);
    delete store[DEVICE_WIPE_KEY];
    expect(isDeviceWipeFenced()).toBe(false);
  });

  it('fencedSetItem writes when idle and drops while fenced', () => {
    expect(fencedSetItem('k', 'v')).toBe(true);
    expect(store.k).toBe('v');
    startWipe();
    expect(fencedSetItem('k2', 'v')).toBe(false);
    expect(store.k2).toBeUndefined();
  });
});

describe('app writers during a pending wipe', () => {
  it('persist when no wipe is pending', async () => {
    rememberContact(PEER);
    saveRelays(['wss://r.example']);
    setTurnServer({ url: 'turn:t.example' });
    rememberKnownPeer(PEER);
    markDirectMessagesRead(PEER);
    await appendMessage(message.groupId, message);
    expect(Object.keys(readStoredContacts())).toContain(PEER);
    expect(store[STORAGE_KEYS.relays]).toBeDefined();
    expect(getStoredTurnServer()).not.toBeNull();
    expect(loadKnownPeers().has(PEER)).toBe(true);
    expect((await loadMessages(message.groupId)).messages).toHaveLength(1);
  });

  it('persist nothing once a wipe is pending', async () => {
    startWipe();
    const before = { ...store };
    rememberContact(PEER);
    rememberPendingContact(PEER, '2021-01-01T00:00:00.000Z');
    saveRelays(['wss://r.example']);
    setTurnServer({ url: 'turn:t.example' });
    rememberKnownPeer(PEER);
    markDirectMessagesRead(PEER);
    await appendMessage(message.groupId, message);
    expect(store).toEqual(before);
    expect(idb.size).toBe(0);
  });

  it('persist nothing after the marker is gone while backups stay suspended (post-finishWipe window)', async () => {
    suspendBackups();
    expect(store[DEVICE_WIPE_KEY]).toBeUndefined();
    rememberContact(PEER);
    saveRelays(['wss://r.example']);
    setTurnServer({ url: 'turn:t.example' });
    rememberKnownPeer(PEER);
    markDirectMessagesRead(PEER);
    expect(await appendMessage(message.groupId, message)).toBe(false);
    expect(store).toEqual({});
    expect(idb.size).toBe(0);
  });

  it('reports a fenced append as not inserted', async () => {
    startWipe();
    expect(await appendMessage(message.groupId, message)).toBe(false);
    delete store[DEVICE_WIPE_KEY];
    expect(await appendMessage(message.groupId, message)).toBe(true);
  });

  it('still lets the wipe clear the message store while fenced', async () => {
    await appendMessage(message.groupId, message);
    expect(idb.size).toBe(1);
    startWipe();
    await clearAllMessages();
    expect(idb.size).toBe(0);
  });
});

type Handler = (ev: object) => Promise<void> | void;
function fakeNdk() {
  const subs: { filter: any; handlers: Handler[]; stop: ReturnType<typeof vi.fn> }[] = [];
  return {
    subs,
    subscribe(filter: object) {
      const sub = { filter, handlers: [] as Handler[], stop: vi.fn(), on(_e: string, h: Handler) { this.handlers.push(h); } };
      subs.push(sub);
      return sub;
    },
  };
}

describe('inbound DM during a device wipe', () => {
  const kind4 = (ndk: ReturnType<typeof fakeNdk>) => ndk.subs.find((s) => s.filter.kinds[0] === 4)!;
  const dm = { id: 'e'.repeat(64), pubkey: PEER, created_at: 1_800_000_000, content: 'cipher' };
  const subscribe = (ndk: ReturnType<typeof fakeNdk>, onContactChanged?: () => void) =>
    subscribeDirectMessageNotifications({
      ndk: ndk as never, ownPubkeyHex: OWN, privateKeyHex: 'c'.repeat(64),
      isAllowedSender: () => true, onContactChanged,
    });

  it('remembers the contact when no wipe is pending (control)', async () => {
    const ndk = fakeNdk();
    subscribe(ndk);
    await Promise.all(kind4(ndk).handlers.map((h) => h(dm)));
    expect(Object.keys(readStoredContacts())).toContain(PEER);
  });

  it('is dropped with no contact, message or notification once the wipe is pending', async () => {
    const ndk = fakeNdk();
    const changed = vi.fn();
    subscribe(ndk, changed);
    startWipe();
    const before = { ...store };
    await Promise.all(kind4(ndk).handlers.map((h) => h(dm)));
    expect(store).toEqual(before);
    expect(idb.size).toBe(0);
    expect(changed).not.toHaveBeenCalled();
  });

  it('is dropped after backups were suspended even though the marker is already gone', async () => {
    const ndk = fakeNdk();
    subscribe(ndk);
    suspendBackups();
    await Promise.all(kind4(ndk).handlers.map((h) => h(dm)));
    expect(store).toEqual({});
    expect(idb.size).toBe(0);
  });

  it('drops an edit queued behind another tab when the device resets before the lock is granted', async () => {
    const ndk = fakeNdk();
    subscribe(ndk);
    const wrap = ndk.subs.find(s => s.filter.kinds[0] === 1059)!;
    openDmPlaneRumor.mockResolvedValueOnce({
      ...dm, kind: 14, tags: [['e', message.id, '', 'edit'], ['rev', String(dm.created_at)]],
    });
    const request = vi.fn(async (_key: string, run: () => Promise<unknown>) => {
      store.lp_deviceResetGeneration_v1 = 'next';
      return run();
    });
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      await Promise.all(wrap.handlers.map(h => h({ id: 'wrap' })));
      expect(request).toHaveBeenCalledWith('few-message-edits', expect.any(Function));
      expect(idb.size).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it('drops a gift-wrapped DM whose unwrap resolves after the wipe started', async () => {
    const ndk = fakeNdk();
    const changed = vi.fn();
    subscribe(ndk, changed);
    openDmPlaneRumor.mockImplementationOnce(async () => {
      startWipe();
      return { id: 'r'.repeat(64), pubkey: PEER, kind: 14, content: JSON.stringify({ type: 'text', text: 'x' }), tags: [], created_at: 1_800_000_000 };
    });
    const wrap = ndk.subs.find((s) => s.filter.kinds[0] === 1059)!;
    const before = { ...store };
    await Promise.all(wrap.handlers.map((h) => h({ id: 'w'.repeat(64), created_at: 1_800_000_000 })));
    expect(openDmPlaneRumor).toHaveBeenCalled();
    expect(store).toEqual({ ...before, [DEVICE_WIPE_KEY]: store[DEVICE_WIPE_KEY] });
    expect(Object.keys(store)).toEqual([DEVICE_WIPE_KEY]);
    expect(idb.size).toBe(0);
    expect(changed).not.toHaveBeenCalled();
  });

  it('retains nothing for a pending peer once the wipe is pending', async () => {
    rememberPendingContact(PEER, '2021-01-01T00:00:00.000Z');
    const ndk = fakeNdk();
    subscribe(ndk);
    startWipe();
    await Promise.all(kind4(ndk).handlers.map((h) => h(dm)));
    expect(idb.size).toBe(0);
  });

  it('releases its relay subscriptions when the wipe starts', () => {
    const target = new EventTarget();
    (globalThis as any).window = target;
    try {
      const ndk = fakeNdk();
      const stop = subscribe(ndk);
      target.dispatchEvent(new Event(DEVICE_WIPE_STARTED_EVENT));
      expect(ndk.subs.every((s) => s.stop.mock.calls.length === 1)).toBe(true);
      stop();
    } finally { delete (globalThis as any).window; }
  });
});
