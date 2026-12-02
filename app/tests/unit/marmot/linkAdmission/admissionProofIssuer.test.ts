// @vitest-environment node
/**
 * The approver side of the admission proof (S7; AC-JOIN-1): who gets a proof, who does not, and that the link private
 * key never leaves the signing call. Real signing; the link store and the delivery are injected ports.
 */
import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { createAdmissionProofIssuer } from '@/src/lib/marmot/linkAdmission/admissionProofIssuer';
import { parseAdmissionProofContent, verifyAdmissionProof } from '@/src/lib/marmot/linkAdmission/admissionProof';
import { DAY_MS, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';

const APPROVER = 'a1'.repeat(32);
const R = 'b2'.repeat(32);
const GROUP = 'cd'.repeat(32);
const NONCE = '0123456789abcdef0123456789abcdef';
const NOW = 1_800_000_000_000;
const sk = generateSecretKey();
const LINK_PRIVATE = bytesToHex(sk);
const LINK_PUBLIC = getPublicKey(sk);

const live = (over: Partial<InviteLink> = {}): InviteLink => ({
  nonce: NONCE, groupId: GROUP, createdAt: NOW - 1000, expiresAt: NOW + DAY_MS, usageCount: 0, expiryNotified: false,
  expiryAcknowledged: false, muted: false, privateKey: LINK_PRIVATE, relays: ['wss://r.example'], makerPubkey: APPROVER, ...over,
});
const request = { nonce: NONCE, groupId: GROUP, pubkeyHex: R };

function setup(link: InviteLink | undefined, delivery: { status: 'delivered' | 'retryable' | 'failed'; reason?: string } | Error = { status: 'delivered' }, now = NOW) {
  const delivered: Array<{ to: string; content: string }> = [];
  const errors: Array<{ reason: string }> = [];
  const deliver = vi.fn(async (to: string, content: string) => {
    delivered.push({ to, content });
    if (delivery instanceof Error) throw delivery;
    return delivery;
  });
  const issuer = createAdmissionProofIssuer({
    ownPubkey: APPROVER, links: { get: async () => link }, deliver, now: () => now, onError: (info) => void errors.push(info),
  });
  return { issuer, delivered, errors, deliver };
}

describe('AC-JOIN-1: a keyed, live link yields a proof addressed to the requester', () => {
  it('signs (nonce, requester, approver = own account, group id) with the link key and delivers it to the requester', async () => {
    const { issuer, delivered } = setup(live());
    expect(await issuer.issue(request)).toEqual({ status: 'sent' });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].to).toBe(R);
    const proof = parseAdmissionProofContent(delivered[0].content);
    expect(proof).toMatchObject({ nonce: NONCE, requester: R, approver: APPROVER, groupId: GROUP });
    // the signature is the LINK key's: it verifies against the link public key and against no other
    expect(verifyAdmissionProof(proof, LINK_PUBLIC)).toBe(true);
    expect(verifyAdmissionProof(proof, getPublicKey(generateSecretKey()))).toBe(false);
  });

  it('never puts the link private key into the delivered content or an error', async () => {
    const { issuer, delivered, errors } = setup(live());
    await issuer.issue(request);
    expect(delivered[0].content).not.toContain(LINK_PRIVATE);
    const failing = setup(live(), new Error(`boom ${LINK_PRIVATE}`));
    await failing.issuer.issue(request);
    expect(JSON.stringify(failing.errors)).not.toContain(LINK_PRIVATE);
    expect(errors).toEqual([]);
  });

  it('lowercases the requester it addresses and binds', async () => {
    const { issuer, delivered } = setup(live());
    await issuer.issue({ ...request, pubkeyHex: R.toUpperCase() });
    expect(delivered[0].to).toBe(R);
    expect(parseAdmissionProofContent(delivered[0].content)?.requester).toBe(R);
  });
});

describe('no proof when there is nothing legitimate to sign (AC-JOIN-4 then keeps the Welcome manual)', () => {
  it.each([
    ['no record of the nonce', undefined, 'link-missing'],
    ['a legacy keyless record', live({ privateKey: undefined }), 'no-key'],
    ['an expired-record stub', { ...live({ privateKey: undefined }), expiredStub: true as const }, 'no-key'],
    ['a stub that still carried a key field', { ...live(), expiredStub: true as const }, 'expired'],
    ['a link past its expiry whose stub conversion has not run yet (key still present)', live({ expiresAt: NOW - 1 }), 'expired'],
    ['a link expiring exactly now', live({ expiresAt: NOW }), 'expired'],
    ['a link of another group', live({ groupId: 'ee'.repeat(32) }), 'group-mismatch'],
  ])('%s', async (_name, link, reason) => {
    const { issuer, deliver } = setup(link as InviteLink | undefined);
    expect(await issuer.issue(request)).toEqual({ status: 'skipped', reason });
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe('a delivery problem never throws and is reported by reason code only', () => {
  it('a failed delivery', async () => {
    const { issuer, errors } = setup(live(), { status: 'failed', reason: 'publish-refused' });
    expect(await issuer.issue(request)).toEqual({ status: 'failed', reason: 'publish-refused' });
    expect(errors).toEqual([{ reason: 'publish-refused' }]);
  });

  it('a thrown send carries its code, never its message', async () => {
    const { issuer, errors } = setup(live(), Object.assign(new Error('secret detail'), { code: 'reentrant' }));
    expect(await issuer.issue(request)).toEqual({ status: 'failed', reason: 'reentrant' });
    expect(JSON.stringify(errors)).not.toContain('secret detail');
  });

  it('a retryable delivery is a failure, reported by status code (as joinRequestSender and the admin channel treat it)', async () => {
    const { issuer, errors } = setup(live(), { status: 'retryable' });
    expect(await issuer.issue(request)).toEqual({ status: 'failed', reason: 'retryable' });
    expect(errors).toEqual([{ reason: 'retryable' }]);
  });

  it('a throwing link store is a failure, not a throw', async () => {
    const issuer = createAdmissionProofIssuer({ ownPubkey: APPROVER, links: { get: async () => { throw new Error('idb down'); } }, deliver: async () => ({ status: 'delivered' }), now: () => NOW, onError: () => undefined });
    expect(await issuer.issue(request)).toEqual({ status: 'failed', reason: 'issue-threw' });
  });
});

describe('construction', () => {
  it.each([
    ['links.get', { links: {} }],
    ['deliver', { deliver: undefined }],
    ['now', { now: undefined }],
  ])('requires %s', (_name, over) => {
    const base = { ownPubkey: APPROVER, links: { get: async () => undefined }, deliver: async () => ({ status: 'delivered' as const }), now: () => NOW };
    expect(() => createAdmissionProofIssuer({ ...base, ...over } as never)).toThrow(TypeError);
  });

  it('requires a hex own pubkey', () => {
    expect(() => createAdmissionProofIssuer({ ownPubkey: 'nope', links: { get: async () => undefined }, deliver: async () => ({ status: 'delivered' }), now: () => NOW })).toThrow(TypeError);
  });
});
