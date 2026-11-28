import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { DIRECT_MEDIA_VERSION, type RoledAttachments } from '@/src/lib/media/imageMessage';

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    writable: false,
    configurable: true,
  });
}

const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure');
const { buildChatRumor, feedbackMarkerTags } = await import('@/src/lib/directMessages');

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeKey() {
  const sk = generateSecretKey();
  return { privateKeyHex: bytesToHex(sk), pubkeyHex: getPublicKey(sk) };
}

const sampleAttachments: RoledAttachments = {
  full: {
    url: 'https://example.test/full',
    sha256: 'a'.repeat(64),
    type: 'image/webp',
    filename: 'cat.webp',
    nonce: 'b'.repeat(24),
    version: DIRECT_MEDIA_VERSION,
  },
  thumb: null,
};

const thumbOnlyAttachments: RoledAttachments = {
  full: null,
  thumb: {
    url: 'https://example.test/thumb',
    sha256: 'c'.repeat(64),
    type: 'image/webp',
    filename: 'cat.thumb.webp',
    nonce: 'd'.repeat(24),
    version: DIRECT_MEDIA_VERSION,
  },
};

describe('buildChatRumor', () => {
  let sender: { privateKeyHex: string; pubkeyHex: string };
  let peer: { privateKeyHex: string; pubkeyHex: string };

  beforeAll(() => {
    sender = makeKey();
    peer = makeKey();
  });

  it.each([
    { name: 'omitted', extraTags: undefined },
    { name: 'empty', extraTags: [] },
  ])('emits only the recipient tag when extra tags are $name (AC-MARKER-3)', ({ extraTags }) => {
    const rumor = buildChatRumor({
      privateKeyHex: sender.privateKeyHex,
      peerPubkeyHex: peer.pubkeyHex,
      content: 'hello',
      ...(extraTags === undefined ? {} : { extraTags }),
    });
    expect(rumor.tags).toEqual([['p', peer.pubkeyHex]]);
  });

  it('appends extra tags after the recipient tag in the supplied order', () => {
    const extraTags = [['client', 'few', '1.0.0'], ['l', 'feedback']];
    const rumor = buildChatRumor({
      privateKeyHex: sender.privateKeyHex,
      peerPubkeyHex: peer.pubkeyHex,
      content: 'feedback message',
      extraTags,
    });
    expect(rumor.tags).toEqual([['p', peer.pubkeyHex], ...extraTags]);
  });

  it('uses kind 14 and records the creation time in whole Unix seconds', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_625);
    try {
      const rumor = buildChatRumor({
        privateKeyHex: sender.privateKeyHex,
        peerPubkeyHex: peer.pubkeyHex,
        content: 'msg',
      });
      expect(rumor.kind).toBe(14);
      expect(rumor.created_at).toBe(1_800_000_000);
    } finally {
      clock.mockRestore();
    }
  });

  it('assigns a 64-character hexadecimal rumor ID', () => {
    const rumor = buildChatRumor({
      privateKeyHex: sender.privateKeyHex,
      peerPubkeyHex: peer.pubkeyHex,
      content: 'check id',
      extraTags: [['l', 'feedback']],
    });
    expect(rumor.id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rumor id changes when extra tags change (tags are part of the NIP-01 hash)', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_625);
    try {
      const params = {
        privateKeyHex: sender.privateKeyHex,
        peerPubkeyHex: peer.pubkeyHex,
        content: 'same content',
      };
      const base = buildChatRumor(params);
      const withExtra = buildChatRumor({ ...params, extraTags: [['l', 'feedback']] });
      expect(base.id).not.toBe(withExtra.id);
    } finally {
      clock.mockRestore();
    }
  });

  it('serializes a full image and its caption in an image envelope', () => {
    const rumor = buildChatRumor({
      privateKeyHex: sender.privateKeyHex,
      peerPubkeyHex: peer.pubkeyHex,
      content: 'caption here',
      attachments: sampleAttachments,
    });
    const payload = JSON.parse(rumor.content);
    expect(payload.type).toBe('image');
    expect(payload.version).toBe(1);
    expect(payload.caption).toBe('caption here');
    expect(payload.attachments?.full?.filename).toBe('cat.webp');
  });

  it('serializes a thumbnail-only attachment in an image envelope', () => {
    const rumor = buildChatRumor({
      privateKeyHex: sender.privateKeyHex,
      peerPubkeyHex: peer.pubkeyHex,
      content: 'thumb caption',
      attachments: thumbOnlyAttachments,
    });
    const payload = JSON.parse(rumor.content);
    expect(payload.type).toBe('image');
    expect(payload.attachments?.thumb?.filename).toBe('cat.thumb.webp');
    expect(payload.attachments?.full).toBeNull();
  });

  it('serializes text without an attachments field', () => {
    const rumor = buildChatRumor({
      privateKeyHex: sender.privateKeyHex,
      peerPubkeyHex: peer.pubkeyHex,
      content: 'just words',
    });
    const payload = JSON.parse(rumor.content);
    expect(payload.type).toBe('text');
    expect(payload.text).toBe('just words');
    expect(payload.attachments).toBeUndefined();
  });
});

describe('feedbackMarkerTags (AC-MARKER-1)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { name: 'set', version: '2026.06.15-abc', clientTag: ['client', 'few', '2026.06.15-abc'] },
    { name: 'unset', version: undefined, clientTag: ['client', 'few'] },
    { name: 'empty', version: '', clientTag: ['client', 'few'] },
  ])('emits the exact client and feedback tags when the build version is $name', ({ version, clientTag }) => {
    vi.stubEnv('NEXT_PUBLIC_BUILD_VERSION', version);
    expect(feedbackMarkerTags()).toEqual([clientTag, ['l', 'feedback']]);
  });

  it('a feedback rumor carries both markers on the inner rumor tags', () => {
    const s = makeKey();
    const p = makeKey();
    const rumor = buildChatRumor({
      privateKeyHex: s.privateKeyHex,
      peerPubkeyHex: p.pubkeyHex,
      content: 'bug report',
      extraTags: feedbackMarkerTags(),
    });
    expect(rumor.tags[0]).toEqual(['p', p.pubkeyHex]);
    expect(rumor.tags.some((t) => t[0] === 'client' && t[1] === 'few')).toBe(true);
    expect(rumor.tags.some((t) => t[0] === 'l' && t[1] === 'feedback')).toBe(true);
  });
});
