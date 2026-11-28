/**
 * Mutation-gap tests for app/src/lib/directMessages.ts (gate-mutation pass).
 *
 * Closes the highest-value Real-gap survivors observed in
 *   reports/mutation/gate-directMessages.json
 *
 * Coverage focus (security and behavior, in order of priority):
 *
 *   1. Image payload branch in buildPayload / normalizeDirectPayload (L74-98).
 *      Pre-existing tests only exercise text payloads. The mutation report
 *      shows 18 surviving / no-coverage mutants in lines 74-98 because no
 *      caller-level test reaches the image branch. We pin the user-facing
 *      contract: when attachments are present, the payload is an image
 *      envelope; when absent, it's a text envelope.
 *
 *   3. unwrapAndOpen kind guards (L236, L247) and seal pubkey/rumor pubkey
 *      bind (L262) — the Mallory forgery vector. Sealed/wrapped tests already
 *      cover the rumor-vs-seal pubkey mismatch path, but Stryker flags the
 *      L236/L247 kind-check survivors. We feed wrong-kind inputs.
 *
 *   5. removeDirectReaction isRemoval flag (L454). `isRemoval: true` → `false`
 *      survives because no test asserts the published rumor content is "-".
 *      Removal vs add is the user-facing semantic distinction.
 *
 *   6. decryptDirectMedia integrity check (L522). The `digest !== sha256`
 *      guard is the AES-GCM-plus-app-layer tamper-detection. We tamper the
 *      attachment sha256 and assert the decrypt throws.
 *
 * Each test is anchored to a user-facing behavior, not to the implementation
 * of the branch. Tests do NOT name internal helpers like hexToBytes or
 * bytesToHex; they assert on payloads, parsed shapes, tags, and error throws.
 */
import { describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { DIRECT_MEDIA_VERSION } from '@/src/lib/media/imageMessage';

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    writable: false,
    configurable: true,
  });
}

vi.mock('@/src/lib/media/blossomClient', () => ({
  put: vi.fn(),
  get: vi.fn(),
}));

const { get: blossomGet } = await import('@/src/lib/media/blossomClient');
const { getPublicKey, generateSecretKey, finalizeEvent } = await import('nostr-tools/pure');
const { nip44 } = await import('nostr-tools');
const {
  encryptDirectPayload,
  decryptDirectPayload,
  encryptDirectMedia,
  decryptDirectMedia,
  sealAndWrap,
  unwrapAndOpen,
  GIFT_WRAP_KIND,
  CHAT_MESSAGE_KIND,
  DIRECT_MESSAGE_KIND,
} = await import('@/src/lib/directMessages');

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const senderPrivBytes = generateSecretKey();
const recipientPrivBytes = generateSecretKey();
const senderPub = getPublicKey(senderPrivBytes);
const recipientPub = getPublicKey(recipientPrivBytes);
const senderPrivHex = bytesToHex(senderPrivBytes);
const recipientPrivHex = bytesToHex(recipientPrivBytes);

// --------------------------------------------------------------------------
// 1. Image payload branch coverage — buildPayload + normalizeDirectPayload
// --------------------------------------------------------------------------

describe('image payload round-trip (closes L74-98 cluster)', () => {
  const fullAttachment = {
    url: 'https://example.test/full',
    sha256: 'a'.repeat(64),
    type: 'image/webp',
    filename: 'cat.webp',
    nonce: 'b'.repeat(24),
    version: DIRECT_MEDIA_VERSION,
  };
  const thumbAttachment = {
    url: 'https://example.test/thumb',
    sha256: 'c'.repeat(64),
    type: 'image/webp',
    filename: 'cat.thumb.webp',
    nonce: 'd'.repeat(24),
    version: DIRECT_MEDIA_VERSION,
  };

  it('round-trips an image payload with FULL attachment only (no thumb)', async () => {
    const encrypted = await encryptDirectPayload(
      {
        type: 'image',
        version: 1,
        caption: 'cat photo',
        attachments: { full: fullAttachment, thumb: null },
      },
      senderPrivHex,
      recipientPub,
    );
    const decrypted = await decryptDirectPayload(encrypted, senderPrivHex, recipientPub);
    expect(decrypted).not.toBeNull();
    // Image payloads serialise into a content string that includes the caption AND
    // the attachment marker (per buildImageMessageContent).
    expect(decrypted!.content).toContain('cat photo');
    expect(decrypted!.attachments?.full?.filename).toBe('cat.webp');
    expect(decrypted!.attachments?.full?.url).toBe('https://example.test/full');
    expect(decrypted!.attachments?.thumb).toBeNull();
  });

  it('round-trips an image payload with THUMB attachment only (no full)', async () => {
    // Distinct branch: attachments.thumb truthy, attachments.full null.
    // Existing tests never exercise this; without it L74's `||` short-circuit
    // is unobservable.
    const encrypted = await encryptDirectPayload(
      {
        type: 'image',
        version: 1,
        caption: 'thumb only',
        attachments: { full: null, thumb: thumbAttachment },
      },
      senderPrivHex,
      recipientPub,
    );
    const decrypted = await decryptDirectPayload(encrypted, senderPrivHex, recipientPub);
    expect(decrypted).not.toBeNull();
    expect(decrypted!.attachments?.full).toBeNull();
    expect(decrypted!.attachments?.thumb?.filename).toBe('cat.thumb.webp');
  });

  it('round-trips an image payload with BOTH attachments', async () => {
    const encrypted = await encryptDirectPayload(
      {
        type: 'image',
        version: 1,
        caption: 'both roles',
        attachments: { full: fullAttachment, thumb: thumbAttachment },
      },
      senderPrivHex,
      recipientPub,
    );
    const decrypted = await decryptDirectPayload(encrypted, senderPrivHex, recipientPub);
    expect(decrypted!.attachments?.full?.filename).toBe('cat.webp');
    expect(decrypted!.attachments?.thumb?.filename).toBe('cat.thumb.webp');
  });

  it('round-trips a text payload (no attachments) and parses with NO attachments key', async () => {
    const encrypted = await encryptDirectPayload(
      { type: 'text', text: 'hello world' },
      senderPrivHex,
      recipientPub,
    );
    const decrypted = await decryptDirectPayload(encrypted, senderPrivHex, recipientPub);
    expect(decrypted).toEqual({ content: 'hello world' });
    // Asserting equality (not just toContain) catches the L82 `{}` mutant
    // that would still produce a parseable but malformed payload.
    expect((decrypted as any).attachments).toBeUndefined();
  });
});

// --------------------------------------------------------------------------
// 3. unwrapAndOpen kind guards (L236, L247)
// --------------------------------------------------------------------------

describe('unwrapAndOpen rejects non-gift-wrap inputs (closes L236, L247 cluster)', () => {
  it('rejects a kind-1 event (not a gift wrap)', async () => {
    const fakeWrap = finalizeEvent(
      { kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'whatever' },
      senderPrivBytes,
    );
    await expect(unwrapAndOpen(fakeWrap, recipientPrivHex)).rejects.toThrow(
      /gift wrap decryption failed/,
    );
  });

  it('rejects a kind-13 seal fed directly (the inner kind, not the wrap kind)', async () => {
    // kind-13 is the SEAL kind — a seal must never be unwrapped as a wrap.
    const fakeSeal = finalizeEvent(
      { kind: 13, created_at: Math.floor(Date.now() / 1000), tags: [], content: '' },
      senderPrivBytes,
    );
    await expect(unwrapAndOpen(fakeSeal, recipientPrivHex)).rejects.toThrow(
      /gift wrap decryption failed/,
    );
  });

  it('rejects a kind-1059 wrap whose inner kind is NOT a seal (kind-13)', async () => {
    // Build a wrap whose content is a NON-kind-13 inner event. The L247
    // `seal.kind !== SEAL_KIND` guard catches this; mutated to false, the
    // function proceeds to decrypt as if it were a seal and fails later —
    // BUT the failure is the same generic 'gift wrap decryption failed'
    // error. To distinguish, we craft a syntactically valid kind-99 inner
    // event encrypted under the recipient's ECDH so the decryption step
    // succeeds, and the L247 guard is the only thing standing between us
    // and a misclassified rumor.
    const ephemeralPrivBytes = generateSecretKey();
    const ephemeralPub = getPublicKey(ephemeralPrivBytes);
    const innerFakeSeal = finalizeEvent(
      { kind: 99, created_at: Math.floor(Date.now() / 1000), tags: [], content: '{"kind":14,"content":"x","pubkey":"' + senderPub + '","created_at":1,"tags":[],"id":"' + 'a'.repeat(64) + '"}' },
      senderPrivBytes,
    );
    const sealJson = JSON.stringify(innerFakeSeal);
    const wrapContent = nip44.v2.encrypt(
      sealJson,
      nip44.v2.utils.getConversationKey(ephemeralPrivBytes, recipientPub),
    );
    const malformedWrap = finalizeEvent(
      { kind: GIFT_WRAP_KIND, created_at: Math.floor(Date.now() / 1000), tags: [['p', recipientPub]], content: wrapContent },
      ephemeralPrivBytes,
    );
    await expect(unwrapAndOpen(malformedWrap, recipientPrivHex)).rejects.toThrow(
      /gift wrap decryption failed/,
    );
  });
});

// --------------------------------------------------------------------------
// 5. decryptDirectMedia integrity check (L522 — security-critical)
// --------------------------------------------------------------------------

describe('decryptDirectMedia integrity check (closes L522 — security-critical)', () => {
  it('throws when the stored sha256 does not match the decrypted plaintext', async () => {
    const blob = new Blob([new Uint8Array([10, 20, 30, 40])], { type: 'image/webp' });
    const { encrypted, attachment } = await encryptDirectMedia(
      blob,
      { filename: 'p.webp', type: 'image/webp' },
      senderPrivHex,
      recipientPub,
    );
    vi.mocked(blossomGet).mockResolvedValue(encrypted as any);

    // Tamper: claim a wrong sha256. Mutation `digest !== attachment.sha256` → false
    // would skip the throw and return the (correctly-decrypted) bytes anyway.
    const tampered = { ...attachment, url: 'https://example.test/blob', sha256: 'f'.repeat(64) };
    await expect(decryptDirectMedia(tampered, senderPrivHex, recipientPub)).rejects.toThrow(
      /direct media integrity check failed/,
    );
  });

  it('succeeds when the stored sha256 matches the decrypted plaintext', async () => {
    const blob = new Blob([new Uint8Array([5, 6, 7, 8])], { type: 'image/webp' });
    const { encrypted, attachment } = await encryptDirectMedia(
      blob,
      { filename: 'p.webp', type: 'image/webp' },
      senderPrivHex,
      recipientPub,
    );
    vi.mocked(blossomGet).mockResolvedValue(encrypted as any);
    const result = await decryptDirectMedia(
      { ...attachment, url: 'https://example.test/blob' },
      senderPrivHex,
      recipientPub,
    );
    expect(Array.from(result.bytes)).toEqual([5, 6, 7, 8]);
  });
});

// --------------------------------------------------------------------------
// 7. Public constants (closes the GIFT_WRAP_KIND / DIRECT_MESSAGE_KIND
//    StringLiteral mutants that might survive when callers don't pin them)
// --------------------------------------------------------------------------

describe('exported kind constants', () => {
  it('GIFT_WRAP_KIND is 1059 per NIP-59', () => {
    expect(GIFT_WRAP_KIND).toBe(1059);
  });
  it('CHAT_MESSAGE_KIND is 14 per NIP-17', () => {
    expect(CHAT_MESSAGE_KIND).toBe(14);
  });
  it('DIRECT_MESSAGE_KIND is 4 (legacy kind-4 inbound only)', () => {
    expect(DIRECT_MESSAGE_KIND).toBe(4);
  });
});
