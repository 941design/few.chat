// @vitest-environment node
/**
 * S7: the outbound join-request record as the requester's durable home of admission proofs (AC-JOIN-2, AC-JOIN-3).
 * Real fake-indexeddb, real store functions. A proof is persisted INTO the record the consent matcher later reads inside
 * its claim transaction, so "persisted before matching" is one row, not two stores.
 */
import 'fake-indexeddb/auto';
import { entries } from 'idb-keyval';
import { beforeEach, describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import {
  addAdmissionProofToOutboundJoinRequest,
  claimOutboundJoinRequest,
  clearAllOutboundJoinRequests,
  createOutboundJoinRequestStore,
  getSnapshot,
  loadBoundOutboundJoinRequests,
  loadOutboundJoinRequest,
  loadUnexpiredLinkedOutboundJoinRequests,
  OUTBOUND_JOIN_REQUEST_TTL_MS,
  saveOutboundJoinRequest,
  type OutboundJoinRequestConsent,
} from '@/src/lib/marmot/outboundJoinRequests';
import { MAX_ADMISSION_PROOFS_PER_REQUEST, signAdmissionProof } from '@/src/lib/marmot/linkAdmission/admissionProof';

const ACCOUNT = 'b2'.repeat(32);
const OTHER_ACCOUNT = 'b3'.repeat(32);
const ADMIN = 'd4'.repeat(32);
const APPROVER = 'a1'.repeat(32);
const GROUP = 'cd'.repeat(32);
const NONCE = '0123456789abcdef0123456789abcdef';
const sk = generateSecretKey();
const LINK_PRIVATE = bytesToHex(sk);
const LINK_PUBLIC = getPublicKey(sk);

const record = (over: Partial<OutboundJoinRequestConsent> = {}): OutboundJoinRequestConsent => ({
  nonce: NONCE, accountPubkey: ACCOUNT, adminPubkeyHex: ADMIN, linkPubkey: LINK_PUBLIC, groupName: 'Club', sentAt: Date.now(), ...over,
});
const proofBy = (approver: string, over: Partial<Parameters<typeof signAdmissionProof>[0]> = {}) =>
  signAdmissionProof({ privateKey: LINK_PRIVATE, nonce: NONCE, requester: ACCOUNT, approver, groupId: GROUP, ...over });
const approverN = (n: number) => n.toString(16).padStart(64, '0');

beforeEach(async () => {
  await clearAllOutboundJoinRequests();
});

describe('addAdmissionProofToOutboundJoinRequest', () => {
  it('persists the proof into the exact record, readable back by nonce', async () => {
    const r = record();
    expect(await saveOutboundJoinRequest(r)).toBe(true);
    const proof = proofBy(APPROVER);
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proof)).toBe('stored');
    const stored = await loadOutboundJoinRequest(ACCOUNT, NONCE);
    expect(stored?.admissionProofs).toEqual([proof]);
    expect(stored).toMatchObject({ nonce: NONCE, linkPubkey: LINK_PUBLIC, adminPubkeyHex: ADMIN, groupName: 'Club' });
  });

  it('is idempotent per approver and group: a redelivery stores one entry and reports duplicate', async () => {
    const r = record();
    await saveOutboundJoinRequest(r);
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER))).toBe('stored');
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER))).toBe('duplicate');
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs).toHaveLength(1);
  });

  it('keeps one proof per (approver, group): another approver or another group is a second entry', async () => {
    const r = record();
    await saveOutboundJoinRequest(r);
    await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER));
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(approverN(7)))).toBe('stored');
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER, { groupId: 'ee'.repeat(32) }))).toBe('stored');
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs).toHaveLength(3);
  });

  it(`is bounded at ${MAX_ADMISSION_PROOFS_PER_REQUEST} proofs per request: the oldest is evicted`, async () => {
    const r = record();
    await saveOutboundJoinRequest(r);
    for (let i = 1; i <= MAX_ADMISSION_PROOFS_PER_REQUEST + 3; i += 1) {
      expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(approverN(i)))).toBe('stored');
    }
    const kept = (await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs ?? [];
    expect(kept).toHaveLength(MAX_ADMISSION_PROOFS_PER_REQUEST);
    expect(kept.map((p) => p.approver)).toEqual(Array.from({ length: MAX_ADMISSION_PROOFS_PER_REQUEST }, (_, i) => approverN(i + 4)));
  });

  it('over the cap, the approver holding the most proofs loses its oldest: another approver\'s proof is never evicted by a flood', async () => {
    const r = record();
    await saveOutboundJoinRequest(r);
    const victim = approverN(900);
    await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(victim));
    // a key holder floods proofs for many groups
    for (let i = 0; i < MAX_ADMISSION_PROOFS_PER_REQUEST + 4; i += 1) {
      await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER, { groupId: `ee${i.toString(16).padStart(2, '0')}`.repeat(1) }));
    }
    const kept = (await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs ?? [];
    expect(kept).toHaveLength(MAX_ADMISSION_PROOFS_PER_REQUEST);
    expect(kept.filter((p) => p.approver === victim)).toHaveLength(1);
    // the flooder's OLDEST entries went first
    const flood = kept.filter((p) => p.approver === APPROVER).map((p) => p.groupId);
    expect(flood).toEqual(Array.from({ length: MAX_ADMISSION_PROOFS_PER_REQUEST - 1 }, (_, i) => `ee${(i + 5).toString(16).padStart(2, '0')}`));
  });

  it.each([
    ['an expired request', () => record({ sentAt: Date.now() - OUTBOUND_JOIN_REQUEST_TTL_MS - 1000 }), undefined],
    ['an admin= request without a link key', () => record({ linkPubkey: undefined }), undefined],
    ['a malformed proof', () => record(), { nonce: 'x', requester: 'y', approver: 'z', groupId: 'g', sig: 's' }],
  ])('refuses %s', async (_name, build, bad) => {
    const r = build();
    // write the row directly so the "expired" case can exist at all
    await (await import('idb-keyval')).set([ACCOUNT, NONCE], r, createOutboundJoinRequestStore());
    const proof = bad ?? proofBy(APPROVER);
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proof as never)).toBe('unavailable');
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs).toBeUndefined();
  });

  it('refuses when the record is gone, replaced by a newer send, or belongs to another account', async () => {
    const r = record({ sentAt: 5_000_000_000_000 });
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER))).toBe('unavailable'); // no row
    await saveOutboundJoinRequest(record({ sentAt: Date.now() }));
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER))).toBe('unavailable'); // another send of the nonce
    const live = (await loadOutboundJoinRequest(ACCOUNT, NONCE))!;
    expect(await addAdmissionProofToOutboundJoinRequest(OTHER_ACCOUNT, live, proofBy(APPROVER))).toBe('unavailable');
    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, { ...live, linkPubkey: getPublicKey(generateSecretKey()) }, proofBy(APPROVER))).toBe('unavailable');
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs).toBeUndefined();
  });

  it('survives a claim, a release and a group association (the claim spreads the row, never rebuilds it)', async () => {
    const r = record();
    await saveOutboundJoinRequest(r);
    await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER));
    const current = (await loadOutboundJoinRequest(ACCOUNT, NONCE))!;
    const claim = await claimOutboundJoinRequest(ACCOUNT, current, 'inv-1', undefined, GROUP);
    expect(claim.kind).toBe('acquired');
    const [bound] = await loadBoundOutboundJoinRequests(ACCOUNT);
    expect(bound).toMatchObject({ claimedInvitationId: 'inv-1', claimedGroupId: GROUP });
    expect(bound.admissionProofs).toHaveLength(1);
  });

  it('a re-send of the same nonce starts a fresh record: earlier proofs do not carry over', async () => {
    const r = record({ sentAt: Date.now() - 5000 });
    await saveOutboundJoinRequest(r);
    await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER));
    await saveOutboundJoinRequest(record({ sentAt: Date.now() }));
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs).toBeUndefined();
  });
});

describe('the UI snapshot and the stored row never expose more than they should', () => {
  it('the reactive snapshot carries no proofs', async () => {
    const r = record();
    await saveOutboundJoinRequest(r);
    await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER));
    await saveOutboundJoinRequest(record({ nonce: 'other-nonce' })); // forces a snapshot refresh after the proof write
    expect(getSnapshot().length).toBeGreaterThan(0);
    for (const row of getSnapshot()) expect(row).not.toHaveProperty('admissionProofs');
  });

  it('no stored row contains the link private key (the requester holds only the public key)', async () => {
    const r = record();
    await saveOutboundJoinRequest(r);
    await addAdmissionProofToOutboundJoinRequest(ACCOUNT, r, proofBy(APPROVER));
    const rows = await entries(createOutboundJoinRequestStore());
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain(LINK_PRIVATE);
  });
});

describe('the loaders', () => {
  it('loadUnexpiredLinkedOutboundJoinRequests returns this account\'s unexpired link-key sends only', async () => {
    await saveOutboundJoinRequest(record({ nonce: 'linked-1' }));
    await saveOutboundJoinRequest(record({ nonce: 'legacy-1', linkPubkey: undefined }));
    await saveOutboundJoinRequest(record({ nonce: 'other-account', accountPubkey: OTHER_ACCOUNT }));
    await (await import('idb-keyval')).set([ACCOUNT, 'expired-1'], record({ nonce: 'expired-1', sentAt: Date.now() - OUTBOUND_JOIN_REQUEST_TTL_MS - 1 }), createOutboundJoinRequestStore());
    await (await import('idb-keyval')).set('legacy-nonce-only', { nonce: 'legacy-nonce-only', adminPubkeyHex: ADMIN, linkPubkey: LINK_PUBLIC, groupName: 'Club', sentAt: Date.now() }, createOutboundJoinRequestStore());
    const rows = await loadUnexpiredLinkedOutboundJoinRequests(ACCOUNT);
    expect(rows.map((x) => x.nonce)).toEqual(['linked-1']);
  });

  it('loadOutboundJoinRequest returns undefined for an absent nonce, another account, or a legacy nonce-only row', async () => {
    await saveOutboundJoinRequest(record());
    expect(await loadOutboundJoinRequest(ACCOUNT, 'nope')).toBeUndefined();
    expect(await loadOutboundJoinRequest(OTHER_ACCOUNT, NONCE)).toBeUndefined();
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.nonce).toBe(NONCE);
    expect(await loadOutboundJoinRequest('', NONCE)).toBeUndefined();
  });
});
