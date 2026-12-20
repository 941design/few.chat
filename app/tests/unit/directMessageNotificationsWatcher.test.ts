import { afterEach, expect, it, vi } from 'vitest';
import DirectMessageNotificationsWatcher from '@/src/components/DirectMessageNotificationsWatcher';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  connectInbox: vi.fn(),
  hydrated: true,
  subscribe: vi.fn(),
  inbox: { subscribe: vi.fn() },
  cleanup: [] as Array<() => void>,
}));
vi.mock('react', () => ({
  useRef: (current: unknown) => ({ current }),
  useEffect: (run: () => void | (() => void)) => {
    const stop = run();
    if (stop) mocks.cleanup.push(stop);
  },
}));
vi.mock('@/src/context/NostrIdentityContext', () => ({
  useNostrIdentity: () => ({ hydrated: mocks.hydrated, pubkeyHex: 'a'.repeat(64), privateKeyHex: 'b'.repeat(64) }),
}));
vi.mock('@/src/context/MarmotContext', () => ({
  useSessionSignals: () => ({ whenDmGroupsReady: async () => {}, notifyContactsChanged: vi.fn() }),
}));
vi.mock('@/src/context/PeerAccess', () => ({
  useAccountLifetime: () => ({ current: new AbortController() }),
  usePeerAccess: () => ({}),
}));
vi.mock('@/src/lib/ndkClient', () => ({
  useInboxRevision: () => 0,
  connectInboxNdk: mocks.connectInbox,
  connectNdk: mocks.connect,
}));
vi.mock('@/src/lib/unreadStore', () => ({
  initDirectMessageCounts: async () => {},
  initPendingContactCounts: async () => {},
}));
vi.mock('@/src/lib/contacts', () => ({ readStoredContacts: () => ({}) }));
vi.mock('@/src/lib/blockedPeers', () => ({ isAllowedDmSenderComposite: vi.fn() }));
vi.mock('@/src/lib/directMessageNotifications', () => ({ subscribeDirectMessageNotifications: mocks.subscribe }));
vi.mock('@/src/lib/messagingStartup', () => ({ markMessagingStartup: vi.fn() }));

afterEach(() => {
  for (const stop of mocks.cleanup.splice(0)) stop();
  mocks.hydrated = true;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('registers without starting outbox discovery and unsubscribes on cleanup', async () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('isSecureContext', true);
  const stop = vi.fn();
  mocks.connectInbox.mockResolvedValue(mocks.inbox);
  mocks.subscribe.mockReturnValue(stop);
  DirectMessageNotificationsWatcher();
  await vi.waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
  const { inbox, getPublisher } = mocks.subscribe.mock.calls[0][0];
  expect(inbox).toBe(mocks.inbox);
  expect(mocks.connect).not.toHaveBeenCalled();
  mocks.connect.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('connected');
  await expect(getPublisher()).rejects.toThrow('offline');
  await expect(getPublisher()).resolves.toBe('connected');
  mocks.cleanup.pop()!();
  expect(stop).toHaveBeenCalledOnce();
});

it('waits for identity hydration before opening either pool', () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('isSecureContext', true);
  mocks.hydrated = false;
  DirectMessageNotificationsWatcher();
  expect(mocks.connectInbox).not.toHaveBeenCalled();
  expect(mocks.connect).not.toHaveBeenCalled();
});
