// @vitest-environment node
/**
 * `openDmPlaneRumor` coverage (AC-CHAN-7). DM-plane readers open gift wraps only through this helper: kinds in
 * DM_PLANE_SKIPPED_KINDS (incl. the admin channel 21065 carrying link private keys, and the admission proof 21066)
 * come back as null; every other kind passes through untouched; unwrap failures still throw.
 *
 * Real NIP-59 wraps (sealAndWrap, real crypto) are opened; only the logger is observed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, writable: false, configurable: true });
}

const logged: unknown[][] = [];
vi.mock('@/src/lib/logger', () => ({
  createLogger: () => {
    const record = (level: string) => (...args: unknown[]) => void logged.push([level, ...args]);
    return { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
  },
}));

const { generateSecretKey, getPublicKey, getEventHash } = await import('nostr-tools/pure');
const { RUMOR_KINDS } = await import('@941design/marmot');
const { APP_INBOX_KINDS, RETIRED_KINDS, flattenInboxKinds } = await import('@/src/lib/marmot/kinds');
const { sealAndWrap, DM_PLANE_SKIPPED_KINDS, CHAT_MESSAGE_KIND } = await import('@/src/lib/directMessages');
const { openDmPlaneRumor } = await import('@/src/lib/dmPlaneRumor');

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const senderPriv = generateSecretKey();
const recipientPriv = generateSecretKey();
const senderPub = getPublicKey(senderPriv);
const recipientPub = getPublicKey(recipientPriv);

async function wrapOfKind(kind: number, content = 'x') {
  const base = { kind, content, tags: [['p', recipientPub]], created_at: Math.floor(Date.now() / 1000), pubkey: senderPub };
  const rumor = { ...base, id: getEventHash(base) };
  return sealAndWrap(rumor, recipientPub, hex(senderPriv));
}

beforeEach(() => {
  logged.length = 0;
});

describe('the skip set', () => {
  it('uses the reserved library kinds, join request, invitation context and admin channel (AC-CHAN-7)', () => {
    expect([...DM_PLANE_SKIPPED_KINDS].sort((a, b) => a - b)).toEqual(
      [...Object.values(RUMOR_KINDS), APP_INBOX_KINDS.joinRequest, APP_INBOX_KINDS.inviteContext, APP_INBOX_KINDS.adminChannel, APP_INBOX_KINDS.admissionProof].sort((a, b) => a - b),
    );
  });
  it('does not skip the DM-plane kinds (chat, pairing ack, DM profile) nor the retired ones', () => {
    for (const k of [CHAT_MESSAGE_KIND, APP_INBOX_KINDS.pairingAck, ...APP_INBOX_KINDS.dmProfile, ...RETIRED_KINDS]) expect(DM_PLANE_SKIPPED_KINDS.has(k)).toBe(false);
  });
});

describe('every app inbox kind is classified', () => {
  // The kinds the DM plane itself handles (they are NOT in DM_PLANE_SKIPPED_KINDS): the pairing ack and the DM profile pair.
  // A new app inbox kind must either join DM_PLANE_SKIPPED_KINDS (a library-inbox-plane kind) or be added here on purpose,
  // so a forgotten classification fails this test instead of silently reaching the DM plane.
  const DM_PLANE_HANDLED_KINDS = new Set<number>([APP_INBOX_KINDS.pairingAck, ...APP_INBOX_KINDS.dmProfile]);

  it('puts each flattened inbox kind in exactly one of the skipped set and the DM-plane-handled set', () => {
    const unclassified = flattenInboxKinds(APP_INBOX_KINDS).filter((k) => !DM_PLANE_SKIPPED_KINDS.has(k) && !DM_PLANE_HANDLED_KINDS.has(k));
    const both = flattenInboxKinds(APP_INBOX_KINDS).filter((k) => DM_PLANE_SKIPPED_KINDS.has(k) && DM_PLANE_HANDLED_KINDS.has(k));
    expect(unclassified).toEqual([]);
    expect(both).toEqual([]);
  });
});

const SKIPPED = [...Object.values(RUMOR_KINDS), APP_INBOX_KINDS.joinRequest, APP_INBOX_KINDS.inviteContext, APP_INBOX_KINDS.adminChannel, APP_INBOX_KINDS.admissionProof];

describe('AC-CHAN-7: openDmPlaneRumor returns null for every DM_PLANE_SKIPPED_KINDS kind', () => {
  it.each(SKIPPED)('kind %i: null, nothing logged', async (kind) => {
    const wrap = await wrapOfKind(kind);
    expect(await openDmPlaneRumor(wrap, hex(recipientPriv))).toBeNull();
    expect(logged).toEqual([]);
  });

  it('covers the admin channel (21065) and the admission proof (21066) explicitly', () => {
    expect(APP_INBOX_KINDS.adminChannel).toBe(21065);
    expect(APP_INBOX_KINDS.admissionProof).toBe(21066);
    expect(SKIPPED).toEqual(expect.arrayContaining([21065, 21066]));
    expect([...DM_PLANE_SKIPPED_KINDS].sort((a, b) => a - b)).toEqual([...SKIPPED].sort((a, b) => a - b));
  });
});

describe('openDmPlaneRumor passes every DM-plane kind through (behaviour-neutral)', () => {
  it.each([CHAT_MESSAGE_KIND, 7, 5, APP_INBOX_KINDS.pairingAck, ...APP_INBOX_KINDS.dmProfile])('kind %i: returned untouched', async (kind) => {
    const wrap = await wrapOfKind(kind, 'payload');
    const rumor = await openDmPlaneRumor(wrap, hex(recipientPriv));
    expect(rumor).not.toBeNull();
    expect(rumor!.kind).toBe(kind);
    expect(rumor!.content).toBe('payload');
    expect(rumor!.pubkey).toBe(senderPub);
  });

  it('kinds 14, 7, 5, 21060, 21061 and 21062 are all outside the skip set', () => {
    expect(APP_INBOX_KINDS.pairingAck).toBe(21060);
    expect([...APP_INBOX_KINDS.dmProfile]).toEqual([21061, 21062]);
    for (const k of [14, 7, 5, 21060, 21061, 21062]) expect(DM_PLANE_SKIPPED_KINDS.has(k)).toBe(false);
  });
});

describe('openDmPlaneRumor keeps unwrapAndOpen throw-on-failure', () => {
  it('a wrap that cannot be opened (foreign key) throws', async () => {
    const wrap = await wrapOfKind(CHAT_MESSAGE_KIND);
    await expect(openDmPlaneRumor(wrap, hex(generateSecretKey()))).rejects.toThrow('gift wrap decryption failed');
  });

  it('a non-gift-wrap event throws', async () => {
    await expect(openDmPlaneRumor({ id: 'x', kind: 1, pubkey: senderPub, content: '', tags: [], created_at: 1, sig: '' } as never, hex(recipientPriv))).rejects.toThrow('gift wrap decryption failed');
  });
});
