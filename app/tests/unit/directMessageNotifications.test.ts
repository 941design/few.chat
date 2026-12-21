/**
 * Unit tests for directMessageNotifications.ts — story-02, AC-15 through AC-19, AC-21.
 *
 * Tests the bell watcher's two-subscription model (kind-4 + kind-1059) and the
 * kind-1059 handler's silent-skip, dedup, and attribution logic.
 *
 * AC-15: subscribeDirectMessageNotifications opens two subscriptions.
 * AC-16: kind-1059 event whose rumor has kind===14, pubkey!==own, created_at>lastRead
 *        → rememberContact + incrementDirectMessage exactly once.
 * AC-17: kind-1059 event whose unwrap throws → no side effects, no unhandled rejection.
 * AC-18: kind-1059 event whose rumor has kind!==14 → no unread notification.
 * AC-19: kind-1059 event re-delivered with different outer id but same inner rumor id
 *        → incrementDirectMessage called exactly once (seenRumorIds dedup).
 * AC-21: unit test file exists and covers AC-15 through AC-19.
 */

import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_INBOX_KINDS, RESERVED_KINDS } from '@/src/lib/marmot/kinds';

// ── Fake NDK subscription infrastructure ──────────────────────────────────────

type FakeSub = {
  id: string;
  filter: object;
  handlers: Array<(ev: object) => void | Promise<void>>;
  stop: () => void;
  /** Mirrors NDKSubscription.on() — registers an event handler. */
  on: (event: string, handler: (ev: object) => void | Promise<void>) => void;
};

type FakeNdk = {
  subscribe: (filter: object) => FakeSub;
};

function makeFakeNdk(): FakeNdk & { subs: FakeSub[] } {
  const subs: FakeSub[] = [];
  const ndk = {
    subs,
    subscribe: (filter: object) => {
      const sub: FakeSub = {
        id: `sub-${subs.length}`,
        filter,
        handlers: [],
        stop: vi.fn(),
        // Mirrors NDKSubscription.on — handlers are stored in `handlers` array
        // and emitted by emitEvent(). The `on` method also registers handlers.
        on(event: string, handler: (ev: object) => void | Promise<void>) {
          this.handlers.push(handler);
        },
      };
      subs.push(sub);
      return sub;
    },
  } as FakeNdk & { subs: FakeSub[] };
  return ndk;
}

/**
 * Emit an event through a fake subscription's handlers.
 * Awaits async handlers so callers can assert on post-handler state synchronously.
 */
async function emitEvent(sub: FakeSub, event: object) {
  await Promise.all(sub.handlers.map(handler => handler(event)));
}

// ── Shared test keypair (from architecture.md) ────────────────────────────────

const OWN_PRIV = 'bceef655b5a034911f1c3718ce056531b45ef03b4c7b1f15629e867294011a7d';
const OWN_PUB = 'a'.repeat(64); // not a real pubkey — used as-is for filtering
const PEER_PUB = 'b'.repeat(64);

/** Whitelist accessor that allows PEER_PUB and rejects everything else. */
const allowPeerOnly = (peer: string) => peer === PEER_PUB.toLowerCase();
/** Whitelist accessor that allows any non-empty peer (used for tests that don't exercise the gate). */
const allowAll = (_peer: string) => true;

// ── Mock targets ───────────────────────────────────────────────────────────────

// Capture the logger returned by createLogger('dm') in the SUT module scope
let capturedLoggerInfo: ReturnType<typeof vi.fn>;
let capturedLoggerWarn: ReturnType<typeof vi.fn>;
let capturedLoggerError: ReturnType<typeof vi.fn>;

vi.mock('@/src/lib/directMessages', async () => {
  const mod = await vi.importActual<typeof import('@/src/lib/directMessages')>('@/src/lib/directMessages');
  return {
    ...mod,
    unwrapAndOpen: vi.fn<() => Promise<import('@/src/lib/directMessages').UnsignedRumor>>(),
    // shouldIngestRumor is intentionally NOT mocked — the bell watcher must accept
    // DMs from any peer (it has no peer-pubkey to filter against). A previous version
    // mocked it to true by default, hiding a bug where shouldIngestRumor(rumor, '')
    // was being called and rejecting every rumor in production.
  };
});

vi.mock('@/src/lib/unreadStore', () => ({
  getDirectMessageLastReadAt: vi.fn(() => 0),  // 0 = never read, so any event bumps bell
  incrementDirectMessage: vi.fn(),
  incrementPendingContact: vi.fn(),
}));

vi.mock('@/src/lib/pairing/pairingAck', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/src/lib/pairing/pairingAck')>(),
  handleAuthenticatedPairingAck: vi.fn(),
}));

vi.mock('@/src/lib/crossTab', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/src/lib/crossTab')>(),
  notifyStoreChangedLocally: vi.fn(),
}));

// isPendingConfirmation defaults to false so every pre-existing test in this
// file (authored before the pending-contact-confirmation epic) keeps ringing
// the bell exactly as before; individual AC-OBS-1 tests below override it.
vi.mock('@/src/lib/contacts', () => ({
  rememberContact: vi.fn(),
  isPendingConfirmation: vi.fn(() => false),
}));

vi.mock('@/src/lib/logger', () => {
  const infoSpy = vi.fn();
  capturedLoggerInfo = infoSpy;
  capturedLoggerWarn = vi.fn();
  capturedLoggerError = vi.fn();
  return {
    createLogger: () => ({ info: infoSpy, debug: vi.fn(), warn: capturedLoggerWarn, error: capturedLoggerError }),
  };
});

const { unwrapAndOpen } = await import('@/src/lib/directMessages');
const { getDirectMessageLastReadAt, incrementDirectMessage, incrementPendingContact } = await import('@/src/lib/unreadStore');
const { rememberContact, isPendingConfirmation } = await import('@/src/lib/contacts');

// ── Import SUT after mocks ─────────────────────────────────────────────────────

const { subscribeDirectMessageNotifications } = await import('@/src/lib/directMessageNotifications');
const { PAIRING_ACK_KIND, handleAuthenticatedPairingAck } = await import('@/src/lib/pairing/pairingAck');
const { notifyStoreChangedLocally } = await import('@/src/lib/crossTab');
const {
  DM_PROFILE_REQUEST_KIND,
  DM_PROFILE_ANNOUNCE_KIND,
  encodeProfileRequest,
  encodeProfileAnnounce,
} = await import('@/src/lib/dmProfile/kinds');

// ── Test suite ─────────────────────────────────────────────────────────────────

describe('subscribeDirectMessageNotifications', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(unwrapAndOpen).mockReset();
    vi.mocked(incrementDirectMessage).mockReset();
    vi.mocked(rememberContact).mockReset();
    vi.mocked(isPendingConfirmation).mockReset();
    vi.mocked(isPendingConfirmation).mockReturnValue(false);
    if (capturedLoggerInfo) capturedLoggerInfo.mockClear();
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  // ── AC-15 ────────────────────────────────────────────────────────────────────

  it('AC-15: opens two subscriptions with different filter objects', () => {
    const ndk = makeFakeNdk();

    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });

    // Two subscriptions must have been created
    expect(ndk.subs).toHaveLength(2);

    // Subscription 1 must filter for kind-4 + '#p': [ownPubkey]
    const kind4Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[4]'),
    );
    expect(kind4Sub).toBeDefined();
    expect(kind4Sub!.filter).toMatchObject({ kinds: [4], '#p': [OWN_PUB] });

    // Subscription 2 must filter for kind-1059 + '#p': [ownPubkey]
    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    );
    expect(kind1059Sub).toBeDefined();
    expect(kind1059Sub!.filter).toMatchObject({ kinds: [1059], '#p': [OWN_PUB] });
  });

  it.each([
    ['delete', true], ['delete', false], ['edit', true], ['edit', false],
  ] as const)('retains the reconciled %s in a closed thread (signal first: %s)', async (action, signalFirst) => {
    const { buildDeleteRumor, buildEditReplacementRumor } = await import('@/src/lib/messageEdits/rumor');
    const { directConversationId } = await import('@/src/lib/directMessages');
    const { loadMessages } = await import('@/src/lib/marmot/chatPersistence');
    const id = crypto.randomUUID().replaceAll('-', '').repeat(2);
    const now = Math.floor(Date.now() / 1000);
    const peerSecret = '12'.repeat(32);
    const signal = action === 'delete' ? buildDeleteRumor(id, [], 14, now, peerSecret)
      : buildEditReplacementRumor(id, now - 1, 'corrected', 14, now, peerSecret);
    const original = {
      id, kind: 14, pubkey: signal.pubkey, tags: [['p', OWN_PUB]], created_at: now - 1,
      content: JSON.stringify({ type: 'text', text: 'original' }),
    };
    const ndk = makeFakeNdk();
    const stop = subscribeDirectMessageNotifications({
      ndk: ndk as never, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll,
    });
    try {
      const sub = ndk.subs.find(s => JSON.stringify(s.filter).includes('[1059]'))!;
      for (const rumor of signalFirst ? [signal, original] : [original, signal]) {
        if (!signalFirst && rumor === signal) vi.mocked(getDirectMessageLastReadAt).mockReturnValue(now * 1000);
        vi.mocked(unwrapAndOpen).mockResolvedValueOnce(rumor);
        await emitEvent(sub, { id: crypto.randomUUID(), kind: 1059 });
      }
      const { messages } = await loadMessages(directConversationId(signal.pubkey));
      expect(messages.find(m => m.id === id)).toMatchObject(
        action === 'delete' ? { tombstoned: true } : { content: 'corrected', edited: true },
      );
      expect(incrementDirectMessage).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(getDirectMessageLastReadAt).mockReturnValue(0);
      stop();
    }
  });

  it('handles a gift-wrapped DM without requesting a publisher', async () => {
    const inbox = makeFakeNdk();
    const getPublisher = vi.fn();
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'early', pubkey: PEER_PUB, kind: 14, content: 'hello',
      tags: [['p', OWN_PUB]], created_at: 1_700_000_000,
    });
    const stop = subscribeDirectMessageNotifications({
      inbox: inbox as never, getPublisher, accountSignal: new AbortController().signal,
      ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV,
      isAllowedSender: allowPeerOnly,
    });
    const sub = inbox.subs.find(s => JSON.stringify(s.filter).includes('[1059]'))!;
    await emitEvent(sub, { id: 'early-wrap', kind: 1059 });
    expect(incrementDirectMessage).toHaveBeenCalledWith(PEER_PUB, 'early');
    expect(getPublisher).not.toHaveBeenCalled();
    stop();
  });

  // ── AC-16 ────────────────────────────────────────────────────────────────────

  it('AC-16: kind-1059 event with kind===14, pubkey!==own, created_at>lastRead calls rememberContact and incrementDirectMessage exactly once', async () => {
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'rumor-id-abc',
      pubkey: PEER_PUB,          // not own
      kind: 14,                   // NIP-17 chat message
      content: 'hello',
      tags: [['p', OWN_PUB]],
      created_at: 1_700_000_000,  // far in the future vs lastRead=0
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowPeerOnly });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    await emitEvent(kind1059Sub, {
      id: 'wrap-id-outer',
      kind: 1059,
      pubkey: 'ephemeral-key',
      created_at: { getTime: () => 1_700_000_000 * 1000 },
    });

    expect(rememberContact).toHaveBeenCalledTimes(1);
    expect(rememberContact).toHaveBeenCalledWith(PEER_PUB);
    expect(incrementDirectMessage).toHaveBeenCalledTimes(1);
    expect(incrementDirectMessage).toHaveBeenCalledWith(PEER_PUB, 'rumor-id-abc');
  });

  // ── contacts-live-updates: onContactChanged fires the live signal ──────────

  it('calls onContactChanged after an allowed inbound DM writes the contact (epic: contacts-live-updates)', async () => {
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'rumor-id-live',
      pubkey: PEER_PUB,
      kind: 14,
      content: 'hi',
      tags: [['p', OWN_PUB]],
      created_at: 1_700_000_000,
    });
    const onContactChanged = vi.fn();
    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({
      ndk: ndk as unknown as any,
      ownPubkeyHex: OWN_PUB,
      privateKeyHex: OWN_PRIV,
      isAllowedSender: allowPeerOnly,
      onContactChanged,
    });
    const kind1059Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[1059]'))!;
    await emitEvent(kind1059Sub, {
      id: 'wrap-live',
      kind: 1059,
      pubkey: 'ephemeral-key',
      created_at: { getTime: () => 1_700_000_000 * 1000 },
    });
    expect(rememberContact).toHaveBeenCalledTimes(1);
    expect(onContactChanged).toHaveBeenCalledTimes(1);
  });

  it('does NOT call onContactChanged when the sender is dropped at the walled garden', async () => {
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'rumor-id-stranger',
      pubkey: PEER_PUB,
      kind: 14,
      content: 'hi',
      tags: [['p', OWN_PUB]],
      created_at: 1_700_000_000,
    });
    const onContactChanged = vi.fn();
    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({
      ndk: ndk as unknown as any,
      ownPubkeyHex: OWN_PUB,
      privateKeyHex: OWN_PRIV,
      isAllowedSender: () => false,
      onContactChanged,
    });
    const kind1059Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[1059]'))!;
    await emitEvent(kind1059Sub, {
      id: 'wrap-stranger',
      kind: 1059,
      pubkey: 'ephemeral-key',
      created_at: { getTime: () => 1_700_000_000 * 1000 },
    });
    expect(rememberContact).not.toHaveBeenCalled();
    expect(onContactChanged).not.toHaveBeenCalled();
  });

  // ── AC-17 ────────────────────────────────────────────────────────────────────

  it('AC-17: kind-1059 event whose unwrap throws does not call rememberContact/incrementDirectMessage; no unhandled rejection', async () => {
    vi.mocked(unwrapAndOpen).mockRejectedValue(new Error('decrypt failed'));

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    // Must not throw — the handler must catch all errors internally
    await expect(
      emitEvent(kind1059Sub, {
        id: 'malformed-wrap',
        kind: 1059,
        pubkey: 'attacker-key',
      }),
    ).resolves.not.toThrow();

    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  // ── AC-18 ────────────────────────────────────────────────────────────────────

  it('AC-18: kind-1059 event whose rumor has kind!==14 does not call rememberContact or incrementDirectMessage', async () => {
    // Simulate a kind-7 reaction rumor (from emoji epic story-07)
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'reaction-rumor-id',
      pubkey: PEER_PUB,
      kind: 7,      // not kind-14
      content: '+',
      tags: [],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    await emitEvent(kind1059Sub, {
      id: 'reaction-wrap',
      kind: 1059,
      pubkey: 'any-key',
    });

    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  it.each([...RESERVED_KINDS, APP_INBOX_KINDS.joinRequest, APP_INBOX_KINDS.inviteContext, APP_INBOX_KINDS.adminChannel, APP_INBOX_KINDS.admissionProof])('AC-INBOX-1 silently skips kind %i', async (kind) => {
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'group-rumor-id',
      pubkey: PEER_PUB,
      kind,
      content: '',
      tags: [],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    const onContactChanged = vi.fn();
    const isAllowedSender = vi.fn(allowAll);
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender, onContactChanged });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    await emitEvent(kind1059Sub, { id: 'group-wrap', kind: 1059, pubkey: 'any-key' });

    expect(handleAuthenticatedPairingAck).not.toHaveBeenCalled();
    expect(isAllowedSender).not.toHaveBeenCalled();
    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();
    expect(incrementPendingContact).not.toHaveBeenCalled();
    expect(onContactChanged).not.toHaveBeenCalled();
    expect(capturedLoggerInfo).not.toHaveBeenCalled();
    expect(capturedLoggerWarn).not.toHaveBeenCalled();
    expect(capturedLoggerError).not.toHaveBeenCalled();
  });

  it('AC-CHAN-7: an admin-channel (21065) gift wrap addressed to us raises no bell, changes no unread count and logs no content', async () => {
    const secretKey = 'e1'.repeat(32);
    const content = JSON.stringify({ type: 'link-created', groupId: 'g-1', link: { nonce: 'nnnnnnnn', privateKey: secretKey } });
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'admin-rumor-id',
      pubkey: PEER_PUB,
      kind: APP_INBOX_KINDS.adminChannel,
      content,
      tags: [['p', OWN_PUB]],
      created_at: 4_102_444_800, // far in the future: any "newer than last read" check would count it
    });

    const ndk = makeFakeNdk();
    const onContactChanged = vi.fn();
    const isAllowedSender = vi.fn(allowPeerOnly);
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender, onContactChanged });
    const kind1059Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[1059]'))!;

    // delivered twice (outer ids differ, as on a relay redelivery)
    await emitEvent(kind1059Sub, { id: 'admin-wrap-1', kind: 1059, pubkey: 'ephemeral-1' });
    await emitEvent(kind1059Sub, { id: 'admin-wrap-2', kind: 1059, pubkey: 'ephemeral-2' });

    expect(incrementDirectMessage).not.toHaveBeenCalled();
    expect(incrementPendingContact).not.toHaveBeenCalled();
    expect(rememberContact).not.toHaveBeenCalled();
    expect(handleAuthenticatedPairingAck).not.toHaveBeenCalled();
    expect(isAllowedSender).not.toHaveBeenCalled();
    expect(onContactChanged).not.toHaveBeenCalled();
    for (const logger of [capturedLoggerInfo, capturedLoggerWarn, capturedLoggerError]) expect(logger).not.toHaveBeenCalled();
    expect(JSON.stringify([capturedLoggerInfo.mock.calls, capturedLoggerWarn.mock.calls, capturedLoggerError.mock.calls])).not.toContain(secretKey);
  });

  it('S7: an admission-proof (21066) gift wrap addressed to us raises no bell, changes no unread count and logs no content', async () => {
    const signature = 'ab'.repeat(64);
    const content = JSON.stringify({ nonce: 'nnnnnnnn', requester: OWN_PUB, approver: PEER_PUB, groupId: 'g-1', sig: signature });
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'proof-rumor-id',
      pubkey: PEER_PUB,
      kind: APP_INBOX_KINDS.admissionProof,
      content,
      tags: [['p', OWN_PUB]],
      created_at: 4_102_444_800,
    });

    const ndk = makeFakeNdk();
    const onContactChanged = vi.fn();
    const isAllowedSender = vi.fn(allowPeerOnly);
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender, onContactChanged });
    const kind1059Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[1059]'))!;

    await emitEvent(kind1059Sub, { id: 'proof-wrap-1', kind: 1059, pubkey: 'ephemeral-1' });
    await emitEvent(kind1059Sub, { id: 'proof-wrap-2', kind: 1059, pubkey: 'ephemeral-2' });

    expect(incrementDirectMessage).not.toHaveBeenCalled();
    expect(incrementPendingContact).not.toHaveBeenCalled();
    expect(rememberContact).not.toHaveBeenCalled();
    expect(handleAuthenticatedPairingAck).not.toHaveBeenCalled();
    expect(isAllowedSender).not.toHaveBeenCalled();
    expect(onContactChanged).not.toHaveBeenCalled();
    for (const logger of [capturedLoggerInfo, capturedLoggerWarn, capturedLoggerError]) expect(logger).not.toHaveBeenCalled();
    expect(JSON.stringify([capturedLoggerInfo.mock.calls, capturedLoggerWarn.mock.calls, capturedLoggerError.mock.calls])).not.toContain(signature);
  });

  it.each([true, false])('finishes in-flight deliveries only for the same owner (account changed: %s)', async (changed) => {
    const owner = new AbortController();
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'late', pubkey: PEER_PUB, kind: 14, content: 'late', tags: [], created_at: 1700000000,
    });
    const ndk = makeFakeNdk();
    const isAllowedSender = vi.fn(() => true);
    const stop = subscribeDirectMessageNotifications({
      ndk: ndk as never, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender, accountSignal: owner.signal,
    });
    const pending = emitEvent(ndk.subs.find(s => JSON.stringify(s.filter).includes('[1059]'))!, { id: 'wrap' });
    stop();
    if (changed) owner.abort();
    await pending;
    expect(unwrapAndOpen).toHaveBeenCalledOnce();
    if (!changed) {
      expect(incrementDirectMessage).toHaveBeenCalledWith(PEER_PUB, 'late');
      return;
    }
    expect(isAllowedSender).not.toHaveBeenCalled();
    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  it('AC-INBOX-1 unwraps pairing acknowledgements once and notifies only on fresh admission', async () => {
    vi.mocked(handleAuthenticatedPairingAck)
      .mockResolvedValueOnce({ status: 'admitted', senderPubkeyHex: PEER_PUB })
      .mockResolvedValueOnce({ status: 'already-admitted', senderPubkeyHex: PEER_PUB });
    const rumor = {
      id: 'pairing-ack-rumor-id',
      pubkey: PEER_PUB,
      kind: PAIRING_ACK_KIND, // 21060 — not CHAT_MESSAGE_KIND (14)
      content: JSON.stringify({ type: 'pairing-ack', nonce: 'ab'.repeat(16), card: 'irrelevant' }),
      tags: [],
      created_at: 1_700_000_000,
    };
    vi.mocked(unwrapAndOpen).mockResolvedValue(rumor);

    const ndk = makeFakeNdk();
    const onContactChanged = vi.fn();
    const isAllowedSender = vi.fn(() => false);
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender, onContactChanged });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    const wrap = { id: 'pairing-ack-wrap', kind: 1059, pubkey: 'any-key', content: 'ciphertext', tags: [] };
    await emitEvent(kind1059Sub, wrap);

    expect(unwrapAndOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(wrap), OWN_PRIV);
    expect(handleAuthenticatedPairingAck).toHaveBeenCalledExactlyOnceWith(rumor, OWN_PRIV, { ndk, signal: undefined });
    expect(notifyStoreChangedLocally).toHaveBeenCalledExactlyOnceWith('known');
    expect(incrementPendingContact).toHaveBeenCalledExactlyOnceWith(PEER_PUB);
    expect(onContactChanged).toHaveBeenCalledOnce();

    await emitEvent(kind1059Sub, { ...wrap, id: 'replayed-wrap' });
    expect(unwrapAndOpen).toHaveBeenCalledTimes(2);
    expect(handleAuthenticatedPairingAck).toHaveBeenCalledTimes(2);
    expect(notifyStoreChangedLocally).toHaveBeenCalledTimes(1);
    expect(isAllowedSender).not.toHaveBeenCalled();
    expect(incrementPendingContact).toHaveBeenCalledTimes(1);
    expect(onContactChanged).toHaveBeenCalledOnce();
    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  // ── AC-PROF-9 (epic: direct-contact-profile-exchange, story S08) ────────
  //
  // A delivered profile-request/profile-announce MUST raise no bell
  // notification, for both new kinds and both inbound directions. Per
  // architecture.md this is satisfied by the EXISTING kind!==CHAT_MESSAGE_KIND
  // (14) guard already exercised above for other foreign kinds — these two
  // cases close the specific gap (both DM_PROFILE_REQUEST_KIND and
  // DM_PROFILE_ANNOUNCE_KIND, both inbound directions) without any source
  // change to directMessageNotifications.ts.

  it('AC-PROF-9: a DM_PROFILE_REQUEST_KIND rumor is silently skipped — no bell, no rememberContact (proof test; directMessageNotifications.ts is not modified for this)', async () => {
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'profile-request-rumor-id',
      pubkey: PEER_PUB,
      kind: DM_PROFILE_REQUEST_KIND, // 21061 — not CHAT_MESSAGE_KIND (14)
      content: encodeProfileRequest(),
      tags: [],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    await emitEvent(kind1059Sub, { id: 'profile-request-wrap', kind: 1059, pubkey: 'any-key' });

    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  it('AC-PROF-9: a DM_PROFILE_ANNOUNCE_KIND rumor is silently skipped — no bell, no rememberContact (proof test; directMessageNotifications.ts is not modified for this)', async () => {
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'profile-announce-rumor-id',
      pubkey: PEER_PUB,
      kind: DM_PROFILE_ANNOUNCE_KIND, // 21062 — not CHAT_MESSAGE_KIND (14)
      content: encodeProfileAnnounce({ nickname: 'Peer', avatar: { imageUrl: 'https://example.com/a.png' } }),
      tags: [],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    await emitEvent(kind1059Sub, { id: 'profile-announce-wrap', kind: 1059, pubkey: 'any-key' });

    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  // ── AC-19 ────────────────────────────────────────────────────────────────────

  it('AC-19: kind-1059 event re-delivered with different outer id but same inner rumor id increments bell exactly once (seenRumorIds dedup)', async () => {
    // isAllowedSender: PEER_PUB is the sender — allow it so we can test dedup behaviour
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'stable-rumor-id',   // same inner id
      pubkey: PEER_PUB,
      kind: 14,
      content: 'hello again',
      tags: [['p', OWN_PUB]],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowPeerOnly });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    // First delivery — outer id "wrap-v1"
    await emitEvent(kind1059Sub, { id: 'wrap-v1', kind: 1059, pubkey: 'ephemeral-1' });
    expect(incrementDirectMessage).toHaveBeenCalledTimes(1);

    // Second delivery — same rumor id, different outer id (relay redelivery)
    await emitEvent(kind1059Sub, { id: 'wrap-v2', kind: 1059, pubkey: 'ephemeral-2' });
    expect(incrementDirectMessage).toHaveBeenCalledTimes(1); // still 1 — deduped by rumor id
  });

  // ── AC-30 / AC-31 logging ────────────────────────────────────────────────────

  it('AC-30: info-level logger is called when unwrap throws', async () => {
    vi.mocked(unwrapAndOpen).mockRejectedValue(new Error('decrypt failed'));

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    await emitEvent(kind1059Sub, { id: 'wrap-malformed', kind: 1059, pubkey: 'attacker-key' });

    expect(capturedLoggerInfo).toHaveBeenCalledWith(
      'dm:unwrap-failed',
      expect.objectContaining({ eventId: 'wrap-malformed' }),
    );
  });

  it('AC-31: no console.warn or console.error from any silent-skip path', async () => {
    // unwrap throws
    vi.mocked(unwrapAndOpen).mockRejectedValue(new Error('bad'));
    const ndk1 = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk1 as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });
    const sub1 = ndk1.subs.find((s) => JSON.stringify(s.filter).includes('1059'))!;
    await emitEvent(sub1, { id: 'wrap-1', kind: 1059, pubkey: 'x' });

    // rumor kind!==14
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'r2', pubkey: PEER_PUB, kind: 7, content: '+', tags: [], created_at: 1,
    });
    const ndk2 = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk2 as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });
    const sub2 = ndk2.subs.find((s) => JSON.stringify(s.filter).includes('1059'))!;
    await emitEvent(sub2, { id: 'wrap-2', kind: 1059, pubkey: 'x' });

    // self-authored rumor (own pubkey)
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'r3', pubkey: OWN_PUB, kind: 14, content: 'self', tags: [], created_at: 1,
    });
    const ndk3 = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk3 as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });
    const sub3 = ndk3.subs.find((s) => JSON.stringify(s.filter).includes('1059'))!;
    await emitEvent(sub3, { id: 'wrap-3', kind: 1059, pubkey: 'x' });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // ── Walled-garden gate tests ──────────────────────────────────────────────────
  // S2 (AC-SEC-3/4/5): isAllowedSender gates the bell. Stranger events must NOT
  // ring the bell and must NOT be added to the dedup sets.

  it('AC-SEC-5 (kind-1059): stranger rumor does NOT ring the bell and does NOT populate seenRumorIds', async () => {
    const STRANGER = 'c'.repeat(64);
    const MEMBER = PEER_PUB;
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'shared-rumor-id',  // same rumor id for both stranger and member delivery
      pubkey: STRANGER,
      kind: 14,
      content: 'stranger message',
      tags: [['p', OWN_PUB]],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    // Only MEMBER is in the whitelist; STRANGER is not.
    subscribeDirectMessageNotifications({
      ndk: ndk as unknown as any,
      ownPubkeyHex: OWN_PUB,
      privateKeyHex: OWN_PRIV,
      isAllowedSender: (peer) => peer === MEMBER.toLowerCase(),
    });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    // Stranger delivery — must be dropped, seenRumorIds must NOT be populated.
    await emitEvent(kind1059Sub, { id: 'wrap-stranger', kind: 1059, pubkey: 'ephemeral' });
    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();

    // Now the same rumor id arrives from a MEMBER — it must be processed because
    // the stranger delivery did NOT occupy the seenRumorIds slot.
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'shared-rumor-id',  // same rumor id
      pubkey: MEMBER,
      kind: 14,
      content: 'member message',
      tags: [['p', OWN_PUB]],
      created_at: 1_700_000_000,
    });
    await emitEvent(kind1059Sub, { id: 'wrap-member', kind: 1059, pubkey: 'ephemeral2' });
    expect(incrementDirectMessage).toHaveBeenCalledTimes(1);
    expect(incrementDirectMessage).toHaveBeenCalledWith(MEMBER.toLowerCase(), 'shared-rumor-id');
  });

  it('AC-SEC-3/4 (kind-4): stranger kind-4 does NOT ring the bell and does NOT populate seenMessageIds', async () => {
    const STRANGER = 'c'.repeat(64);
    const MEMBER = PEER_PUB;

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({
      ndk: ndk as unknown as any,
      ownPubkeyHex: OWN_PUB,
      privateKeyHex: OWN_PRIV,
      isAllowedSender: (peer) => peer === MEMBER.toLowerCase(),
    });

    const kind4Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[4]'),
    )!;

    // Stranger delivery — must be dropped, seenMessageIds must NOT be populated.
    await emitEvent(kind4Sub, { id: 'shared-event-id', pubkey: STRANGER, created_at: 1_700_000_000 });
    expect(rememberContact).not.toHaveBeenCalled();
    expect(incrementDirectMessage).not.toHaveBeenCalled();

    // Same event id from a MEMBER — must be accepted because the stranger delivery
    // did NOT occupy the seenMessageIds slot.
    await emitEvent(kind4Sub, { id: 'shared-event-id', pubkey: MEMBER, created_at: 1_700_000_000 });
    expect(incrementDirectMessage).toHaveBeenCalledTimes(1);
    expect(incrementDirectMessage).toHaveBeenCalledWith(MEMBER.toLowerCase(), 'shared-event-id');
  });

  it('AC-OBS-1 (kind-1059): stranger drop emits INFO log with pubkey prefix and kind, no message content', async () => {
    const STRANGER = 'd'.repeat(64);
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'stranger-rumor',
      pubkey: STRANGER,
      kind: 14,
      content: 'SECRET CONTENT — must not appear in logs',
      tags: [],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({
      ndk: ndk as unknown as any,
      ownPubkeyHex: OWN_PUB,
      privateKeyHex: OWN_PRIV,
      isAllowedSender: () => false,  // all strangers
    });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;
    await emitEvent(kind1059Sub, { id: 'wrap-s', kind: 1059, pubkey: 'eph' });

    // Logger must have been called with the drop tag.
    expect(capturedLoggerInfo).toHaveBeenCalledWith(
      'dm:walled-garden-drop',
      expect.objectContaining({ pubkey: STRANGER.slice(0, 8), kind: 1059 }),
    );
    // Log must NOT include message content.
    const logArg = capturedLoggerInfo.mock.calls[0][1];
    expect(JSON.stringify(logArg)).not.toContain('SECRET CONTENT');
  });

  it('AC-OBS-1 (kind-4): stranger drop emits INFO log, no message content', async () => {
    const STRANGER = 'e'.repeat(64);

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({
      ndk: ndk as unknown as any,
      ownPubkeyHex: OWN_PUB,
      privateKeyHex: OWN_PRIV,
      isAllowedSender: () => false,
    });

    const kind4Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[4]'),
    )!;
    // The content field of kind-4 is encrypted ciphertext — the handler never
    // decrypts it for bell purposes, so there is nothing to leak. We confirm
    // the log does not include it.
    await emitEvent(kind4Sub, { id: 'event-s', pubkey: STRANGER, content: 'ENCRYPTED', created_at: 1_700_000_000 });

    expect(capturedLoggerInfo).toHaveBeenCalledWith(
      'dm:walled-garden-drop',
      expect.objectContaining({ pubkey: STRANGER.slice(0, 8), kind: 4 }),
    );
  });

  it('bug-1 regression: rumor pubkey casing differences do not break self-detection', async () => {
    // Self-authored rumor whose pubkey casing differs from ownPubkeyHex.
    // The bell handler must lowercase before comparing, otherwise self-DMs would
    // ring the bell.
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'self-rumor',
      pubkey: OWN_PUB.toUpperCase(),
      kind: 14,
      content: 'self note',
      tags: [],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowAll });

    const kind1059Sub = ndk.subs.find(
      (s) => JSON.stringify(s.filter).includes('"kinds":[1059]'),
    )!;

    await emitEvent(kind1059Sub, { id: 'wrap-self', kind: 1059, pubkey: 'ephemeral' });

    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  // ── AC-OBS-1 (epic: pending-contact-confirmation, story S2) ────────────────
  // A message from a pending contact must not bump the bell; rememberContact
  // still fires unconditionally (spec.md §"Technical Approach" —
  // directMessageNotifications.ts).

  it('AC-OBS-1 (kind-4): a message from a pending contact calls rememberContact but not incrementDirectMessage', async () => {
    vi.mocked(isPendingConfirmation).mockImplementation((peer: string) => peer === PEER_PUB.toLowerCase());

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowPeerOnly });

    const kind4Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[4]'))!;
    await emitEvent(kind4Sub, { id: 'pending-e1', pubkey: PEER_PUB, created_at: 1_700_000_000 });

    expect(rememberContact).toHaveBeenCalledTimes(1);
    expect(rememberContact).toHaveBeenCalledWith(PEER_PUB);
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  it('AC-OBS-1 (kind-1059): a rumor from a pending contact calls rememberContact but not incrementDirectMessage', async () => {
    vi.mocked(isPendingConfirmation).mockImplementation((peer: string) => peer === PEER_PUB.toLowerCase());
    vi.mocked(unwrapAndOpen).mockResolvedValue({
      id: 'pending-rumor-id',
      pubkey: PEER_PUB,
      kind: 14,
      content: 'held while pending',
      tags: [['p', OWN_PUB]],
      created_at: 1_700_000_000,
    });

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowPeerOnly });

    const kind1059Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[1059]'))!;
    await emitEvent(kind1059Sub, { id: 'pending-wrap', kind: 1059, pubkey: 'ephemeral' });

    expect(rememberContact).toHaveBeenCalledTimes(1);
    expect(rememberContact).toHaveBeenCalledWith(PEER_PUB);
    expect(incrementDirectMessage).not.toHaveBeenCalled();
  });

  it('AC-OBS-1: once a contact is no longer pending, the same peer rings the bell normally (kind-4)', async () => {
    vi.mocked(isPendingConfirmation).mockReturnValue(false);

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowPeerOnly });

    const kind4Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[4]'))!;
    await emitEvent(kind4Sub, { id: 'confirmed-e1', pubkey: PEER_PUB, created_at: 1_700_000_000 });

    expect(incrementDirectMessage).toHaveBeenCalledTimes(1);
    expect(incrementDirectMessage).toHaveBeenCalledWith(PEER_PUB.toLowerCase(), 'confirmed-e1');
  });

  it('AC-STRUCT-3: isPendingConfirmation is called with the lowercased peer, not a hand-derived value', async () => {
    vi.mocked(isPendingConfirmation).mockReturnValue(false);

    const ndk = makeFakeNdk();
    subscribeDirectMessageNotifications({ ndk: ndk as unknown as any, ownPubkeyHex: OWN_PUB, privateKeyHex: OWN_PRIV, isAllowedSender: allowPeerOnly });

    const kind4Sub = ndk.subs.find((s) => JSON.stringify(s.filter).includes('"kinds":[4]'))!;
    await emitEvent(kind4Sub, { id: 'gate-check', pubkey: PEER_PUB.toUpperCase(), created_at: 1_700_000_000 });

    expect(isPendingConfirmation).toHaveBeenCalledWith(PEER_PUB.toLowerCase());
  });
});
