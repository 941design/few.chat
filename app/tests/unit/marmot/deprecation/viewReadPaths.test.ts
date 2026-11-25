// @vitest-environment node
/**
 * Deprecated-view read paths on the group id alone (images, polls), the live-path merge of the message loader, the
 * kept read mark, the purger's unshared precondition runs and the shared member-profile map.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore } from 'idb-keyval';
import { loadGroupImageBytes, loadLegacyGroupImageBytes } from '@/src/hooks/useDecryptedImage';
import { BlossomNotFoundError } from '@/src/lib/media/blossomClient';
import { groupAttachmentFingerprint } from '@/src/lib/media/imageMessage';
import { parseMediaImetaTag } from '@941design/marmot-engine/core';
import { attachmentFingerprint, groupMediaCachePort } from '@/src/lib/marmot/mediaPersistence';
import { loadGroupMessageUpdate } from '@/src/context/ChatStoreContext';
import { loadGroupPollView } from '@/src/context/PollStoreContext';
import { appendMessage, type ChatMessage } from '@/src/lib/marmot/chatPersistence';
import { savePoll } from '@/src/lib/marmot/pollPersistence';
import { createLocalGroupPurger } from '@/src/lib/marmot/membership';
import { retireDeprecatedCounters } from '@/src/lib/marmot/deprecation';
import { dropUnreadCount, incrementUnread, markAsRead, useUnreadCounts } from '@/src/lib/unreadStore';
import { buildMemberProfileMap } from '@/src/lib/marmot/memberProfileMap';
import { installLocalStorage } from '../handlers/realApp';
import { makeTag } from '../../media/groupMediaFixtures';

vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, snapshot: () => unknown) => snapshot() }));

const GROUP_ID = 'cd'.repeat(32);
const OWN = 'aa'.repeat(32);
const PEER = 'bb'.repeat(32);
const IMETA = makeTag();

beforeEach(async () => {
  installLocalStorage();
  for (const [db, name] of [['keyval-store', 'keyval'], ['few-media-blobs', 'blobs']] as const) await clear(createStore(db, name));
});

describe('images of a group without a handle', () => {
  const fingerprint = () => groupAttachmentFingerprint(parseMediaImetaTag([...IMETA])!);

  it('shows a cached blob without getGroup or the image service', async () => {
    await groupMediaCachePort.setBlob(GROUP_ID, fingerprint(), { bytes: new Uint8Array([1, 2, 3]), type: 'image/png' });
    const getGroup = vi.fn(async () => { throw new Error('must not be called'); });
    const media = await loadGroupImageBytes({ groupId: GROUP_ID, imeta: IMETA, deprecated: true, getGroup, groupImages: null });
    expect([...media.bytes]).toEqual([1, 2, 3]);
    expect(getGroup).not.toHaveBeenCalled();
  });

  it('a miss on a deprecated group is the unavailable placeholder state, not an error and not a fetch', async () => {
    const getGroup = vi.fn();
    const loadImage = vi.fn();
    await expect(loadGroupImageBytes({ groupId: GROUP_ID, imeta: IMETA, deprecated: true, getGroup, groupImages: { loadImage } })).rejects.toBeInstanceOf(BlossomNotFoundError);
    expect(getGroup).not.toHaveBeenCalled();
    expect(loadImage).not.toHaveBeenCalled();
  });

  it('a miss on a live group still fetches and decrypts through the live handle', async () => {
    const group = { id: GROUP_ID };
    const loadImage = vi.fn(async () => ({ bytes: new Uint8Array([9]), type: 'image/png' }));
    const media = await loadGroupImageBytes({ groupId: GROUP_ID, imeta: IMETA, deprecated: false, getGroup: async () => group, groupImages: { loadImage } });
    expect([...media.bytes]).toEqual([9]);
    expect(loadImage).toHaveBeenCalledWith(group, { imeta: IMETA });
  });

  it('the bubble renders the not-found state as the translated placeholder', async () => {
    const { readFileSync } = await import('node:fs');
    const bubble = readFileSync(new URL('../../../../src/components/groups/ImageMessageBubble.tsx', import.meta.url), 'utf8');
    expect(bubble).toContain("displayState.status === 'not-found'");
    expect(bubble).toContain('copy.groups.imageUnavailable');
  });
});

describe('legacy-shaped group image attachments (marmot-ts MediaAttachment of build 9eef568)', () => {
  // The shape the deployed legacy build persisted on the chat row: no `imeta`, version 'mip04-v2', cached under
  // `${groupId}:${sha256}:${nonce}:${version}`.
  const legacy = { url: `https://blossom.band/${'a'.repeat(64)}`, sha256: 'a'.repeat(64), type: 'image/webp', filename: 'photo.webp', nonce: 'b'.repeat(24), version: 'mip04-v2' } as never;

  it('is read from the cache under the legacy key without a handle', async () => {
    expect(attachmentFingerprint(legacy)).toBe(`${'a'.repeat(64)}:${'b'.repeat(24)}:mip04-v2`);
    await groupMediaCachePort.setBlob(GROUP_ID, attachmentFingerprint(legacy), { bytes: new Uint8Array([7]), type: 'image/webp' });
    const media = await loadLegacyGroupImageBytes({ groupId: GROUP_ID, attachment: legacy, deprecated: true, groupImages: null });
    expect([...media.bytes]).toEqual([7]);
  });

  it('a miss on a deprecated group (or with no image service) is the placeholder state', async () => {
    await expect(loadLegacyGroupImageBytes({ groupId: GROUP_ID, attachment: legacy, deprecated: true, groupImages: {} })).rejects.toBeInstanceOf(BlossomNotFoundError);
    await expect(loadLegacyGroupImageBytes({ groupId: GROUP_ID, attachment: legacy, deprecated: false, groupImages: null })).rejects.toBeInstanceOf(BlossomNotFoundError);
  });

  it('a miss on a live group with an image service keeps the decrypt error (not the placeholder)', async () => {
    const miss = loadLegacyGroupImageBytes({ groupId: GROUP_ID, attachment: legacy, deprecated: false, groupImages: {} as never });
    await expect(miss).rejects.toThrow('Direct image decryptor unavailable');
    await expect(miss).rejects.not.toBeInstanceOf(BlossomNotFoundError);
  });

  it('a missing group or image service on an imeta attachment is the placeholder, not a decrypt error', async () => {
    await expect(loadGroupImageBytes({ groupId: GROUP_ID, imeta: IMETA, deprecated: false, getGroup: async () => undefined, groupImages: { loadImage: vi.fn() } })).rejects.toBeInstanceOf(BlossomNotFoundError);
    await expect(loadGroupImageBytes({ groupId: GROUP_ID, imeta: IMETA, deprecated: false, getGroup: vi.fn(), groupImages: null })).rejects.toBeInstanceOf(BlossomNotFoundError);
  });
});

describe('message loader merges into the current view (live-path regression)', () => {
  const row = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, content: id, senderPubkey: PEER, groupId: GROUP_ID, createdAt: 1, ...extra });

  it('keeps a row only the view has (uploading placeholder) and adds stored rows', async () => {
    await appendMessage(GROUP_ID, row('stored'));
    const update = await loadGroupMessageUpdate(GROUP_ID);
    const view = update([row('temp', { uploading: true, senderPubkey: OWN })]);
    expect(view.map((m) => m.id).sort()).toEqual(['stored', 'temp']);
  });

  it('loads stored messages with no handle at all', async () => {
    await appendMessage(GROUP_ID, row('stored'));
    expect((await loadGroupMessageUpdate(GROUP_ID))([]).map((m) => m.id)).toEqual(['stored']);
  });
});

describe('poll history on the group id alone (AC-VIEW-1)', () => {
  it('returns stored polls and their votes', async () => {
    await savePoll({ id: 'p1', groupId: GROUP_ID, title: 'Q', options: [{ id: 'A', label: 'x' }], pollType: 'singlechoice', creatorPubkey: PEER, createdAt: 1, closed: false });
    const view = await loadGroupPollView(GROUP_ID);
    expect(view.polls.map((p) => p.id)).toEqual(['p1']);
    expect(view.votes).toEqual({ p1: [] });
  });
});

describe('retiring counters keeps the read mark', () => {
  it('zeroes the count but a revived group does not see its history as unread', () => {
    const store = installLocalStorage();
    markAsRead('g-keep');
    const marks = () => [...store.values()].filter((value) => value.includes('g-keep')).length;
    expect(marks()).toBe(1);
    incrementUnread('g-keep');
    expect(useUnreadCounts().counts['g-keep']).toBe(1);
    retireDeprecatedCounters([{ id: 'g-keep', deprecated: true }], new Set());
    expect(useUnreadCounts().counts['g-keep']).toBeUndefined();
    expect(marks()).toBe(1);
    dropUnreadCount('g-keep');
  });
});

describe('purger precondition runs are not shared', () => {
  function purger() {
    const noop = async () => undefined;
    const calls: string[] = [];
    const deps = {
      ownPubkey: OWN, getGroup: async () => undefined, history: { purge: async (id: string) => { calls.push(`history:${id}`); } }, tracker: { forgetGroup: () => undefined },
      clearMessages: noop, clearMessageEdits: noop, clearReactions: noop, purgeHeldReactions: noop, clearPollData: noop, clearGroupMedia: noop,
      clearMemberProfiles: noop, clearProfileRequestMemos: noop, clearUnread: noop, clearPendingJoinRequests: noop, clearInviteLinks: noop,
      clearInviteExpiries: noop, clearPendingDirectInvites: noop, clearInviteContexts: noop, removeOverlay: noop, onPurged: (id: string) => { calls.push(`purged:${id}`); },
    };
    return { p: createLocalGroupPurger(deps as never), calls };
  }

  it('a refused precondition run is not another caller\'s outcome, and does not call onPurged', async () => {
    const { p, calls } = purger();
    const refused = p.purgeLocalGroup('g', { precondition: async () => { throw new Error('revived'); } });
    const plain = p.purgeLocalGroup('g');
    await expect(refused).rejects.toThrow('revived');
    await expect(plain).resolves.toBeUndefined();
    expect(calls).toEqual(['history:g', 'purged:g']);
  });

  it('a plain call queued first is not shared into a later precondition call', async () => {
    const { p, calls } = purger();
    const plain = p.purgeLocalGroup('g');
    const guarded = p.purgeLocalGroup('g', { precondition: async () => { throw new Error('no'); } });
    await plain;
    await expect(guarded).rejects.toThrow('no');
    expect(calls).toEqual(['history:g', 'purged:g']);
    expect(p.isPurging('g')).toBe(false);
  });
});

describe('queued guarded purge runs are visible', () => {
  it('isPurging is true and whenPurged waits while a precondition run is queued behind the lock', async () => {
    const noop = async () => undefined;
    const purger = createLocalGroupPurger({
      ownPubkey: OWN, getGroup: async () => undefined, history: { purge: noop }, tracker: { forgetGroup: () => undefined },
      clearMessages: noop, clearMessageEdits: noop, clearReactions: noop, purgeHeldReactions: noop, clearPollData: noop, clearGroupMedia: noop,
      clearMemberProfiles: noop, clearProfileRequestMemos: noop, clearUnread: noop, clearPendingJoinRequests: noop, clearInviteLinks: noop,
      clearInviteExpiries: noop, clearPendingDirectInvites: noop, clearInviteContexts: noop, removeOverlay: noop, onPurged: () => undefined,
    } as never);
    let release!: () => void;
    const held = purger.withGroupLock('g', () => new Promise<void>((resolve) => { release = resolve; }));
    const guarded = purger.purgeLocalGroup('g', { precondition: async () => { throw new Error('refused'); } });
    guarded.catch(() => undefined);
    expect(purger.isPurging('g')).toBe(true);
    let waited = false;
    const waiting = purger.whenPurged('g').then(() => { waited = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(waited).toBe(false);
    release();
    await held; await waiting;
    expect(waited).toBe(true);
    expect(purger.isPurging('g')).toBe(false);
  });
});

describe('member profile map shared by both detail views', () => {
  it('overlays the own profile, fills gaps from the contact cache and confirms only real profiles', () => {
    const { map, confirmed } = buildMemberProfileMap({
      profiles: [{ pubkeyHex: PEER, nickname: 'Peer', avatar: null, updatedAt: 'u', provisional: true }],
      memberPubkeys: [OWN, PEER, 'cc'.repeat(32)],
      contactCache: { ['cc'.repeat(32)]: { nickname: 'Cached', avatar: null, updatedAt: 'c' } },
      ownPubkey: OWN, ownProfile: { nickname: 'Me', avatar: null }, now: () => 'now',
    });
    expect(map[OWN]).toMatchObject({ nickname: 'Me', updatedAt: 'now' });
    expect(map['cc'.repeat(32)].nickname).toBe('Cached');
    expect(map[PEER].nickname).toBe('Peer');
    expect([...confirmed]).toEqual([OWN]);
  });
});
