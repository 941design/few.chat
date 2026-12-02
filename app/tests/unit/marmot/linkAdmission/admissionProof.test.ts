// @vitest-environment node
/**
 * admission-proof, pure legs (S7; seam AdmissionProof, AC-JOIN-1, AC-JOIN-2, AC-JOIN-4).
 *
 * Real secp256k1 signing and verification: nothing here stubs the signature check. The proof must verify only against
 * the public key of the key that signed it and only for the exact four bound fields; every single-field change and
 * every hostile content shape is refused.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import {
  ADMISSION_PROOF_KIND,
  MAX_ADMISSION_PROOF_CONTENT_BYTES,
  MAX_ADMISSION_PROOFS_PER_REQUEST,
  buildAdmissionProofContent,
  hasValidAdmissionProof,
  normaliseAdmissionProof,
  parseAdmissionProofContent,
  signAdmissionProof,
  verifyAdmissionProof,
  type AdmissionProof,
} from '@/src/lib/marmot/linkAdmission/admissionProof';

const mkKey = () => { const sk = generateSecretKey(); return { privateKey: bytesToHex(sk), publicKey: getPublicKey(sk) }; };
const LINK = mkKey();
const OTHER_LINK = mkKey();
const R = 'b2'.repeat(32);
const APPROVER = 'a1'.repeat(32);
const OTHER = 'c3'.repeat(32);
const GROUP = 'ab12cd34'.repeat(8);
const NONCE = '0123456789abcdef0123456789abcdef';

const sign = (over: Partial<Parameters<typeof signAdmissionProof>[0]> = {}) =>
  signAdmissionProof({ privateKey: LINK.privateKey, nonce: NONCE, requester: R, approver: APPROVER, groupId: GROUP, ...over });

describe('the seam value', () => {
  it('has exactly the fields nonce, requester, approver, groupId, sig', () => {
    const proof = sign();
    expect(Object.keys(proof).sort()).toEqual(['approver', 'groupId', 'nonce', 'requester', 'sig']);
    expect(proof).toMatchObject({ nonce: NONCE, requester: R, approver: APPROVER, groupId: GROUP });
    expect(proof.sig).toMatch(/^[0-9a-f]{128}$/);
  });

  it('never contains the link private key anywhere in the value or its wire content', () => {
    const proof = sign();
    expect(JSON.stringify(proof)).not.toContain(LINK.privateKey);
    expect(buildAdmissionProofContent(proof)).not.toContain(LINK.privateKey);
  });

  it('the kind is the registered inbox kind (21066)', () => {
    expect(ADMISSION_PROOF_KIND).toBe(21066);
  });
});

describe('verifyAdmissionProof (AC-JOIN-2: the signature checks against the link public key)', () => {
  it('accepts a proof signed by the link key', () => {
    expect(verifyAdmissionProof(sign(), LINK.publicKey)).toBe(true);
  });

  it('refuses a proof against another link key (wrong key)', () => {
    expect(verifyAdmissionProof(sign(), OTHER_LINK.publicKey)).toBe(false);
  });

  it('refuses a proof signed by another key against the right public key', () => {
    expect(verifyAdmissionProof(sign({ privateKey: OTHER_LINK.privateKey }), LINK.publicKey)).toBe(false);
  });

  it.each([
    ['nonce', { nonce: 'fedcba9876543210fedcba9876543210' }],
    ['requester', { requester: OTHER }],
    ['approver', { approver: OTHER }],
    ['groupId', { groupId: 'cd'.repeat(32) }],
  ] as const)('refuses a proof whose %s was altered after signing', (_name, change) => {
    expect(verifyAdmissionProof({ ...sign(), ...change }, LINK.publicKey)).toBe(false);
  });

  it('refuses a flipped signature bit, a truncated signature and a non-hex signature', () => {
    const proof = sign();
    const flipped = proof.sig.slice(0, -1) + (proof.sig.endsWith('0') ? '1' : '0');
    expect(verifyAdmissionProof({ ...proof, sig: flipped }, LINK.publicKey)).toBe(false);
    expect(verifyAdmissionProof({ ...proof, sig: proof.sig.slice(2) }, LINK.publicKey)).toBe(false);
    expect(verifyAdmissionProof({ ...proof, sig: 'zz'.repeat(64) }, LINK.publicKey)).toBe(false);
  });

  it('never throws on hostile inputs and refuses them', () => {
    for (const bad of [null, undefined, 0, 'x', [], {}, { nonce: 1 }, { ...sign(), sig: 5 }]) {
      expect(verifyAdmissionProof(bad, LINK.publicKey)).toBe(false);
    }
    expect(verifyAdmissionProof(sign(), 'not-a-key')).toBe(false);
    expect(verifyAdmissionProof(sign(), undefined)).toBe(false);
  });

  it('property: valid for the signer and the exact fields, invalid for any one field changed', () => {
    const hex = (n: number) => fc.array(fc.constantFrom(...'0123456789abcdef'), { minLength: n, maxLength: n }).map((a) => a.join(''));
    fc.assert(
      fc.property(hex(64), hex(64), hex(16), fc.constantFrom('nonce', 'requester', 'approver', 'groupId'), (requester, approver, group, field) => {
        const proof = signAdmissionProof({ privateKey: LINK.privateKey, nonce: NONCE, requester, approver, groupId: group });
        expect(verifyAdmissionProof(proof, LINK.publicKey)).toBe(true);
        const changed: AdmissionProof = { ...proof, [field]: field === 'nonce' ? `${NONCE}x` : field === 'groupId' ? `${group}f` : (proof[field as 'requester'] as string).replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) };
        expect(verifyAdmissionProof(changed, LINK.publicKey)).toBe(false);
      }),
      { numRuns: 25 },
    );
  });
});

describe('signAdmissionProof input validation', () => {
  it('throws a TypeError that does not echo the key for a malformed field', () => {
    expect(() => sign({ requester: 'nope' })).toThrow(TypeError);
    expect(() => sign({ nonce: 'has space' })).toThrow(TypeError);
    try {
      signAdmissionProof({ privateKey: 'short', nonce: NONCE, requester: R, approver: APPROVER, groupId: GROUP });
    } catch (e) {
      expect(String(e)).not.toContain('short');
    }
  });

  it('lowercases pubkeys and the group id so the proof matches a Welcome compared case-insensitively', () => {
    const proof = sign({ requester: R.toUpperCase(), approver: APPROVER.toUpperCase(), groupId: GROUP.toUpperCase() });
    expect(proof).toMatchObject({ requester: R, approver: APPROVER, groupId: GROUP });
    expect(verifyAdmissionProof(proof, LINK.publicKey)).toBe(true);
  });
});

describe('parseAdmissionProofContent (hostile input)', () => {
  const good = buildAdmissionProofContent(sign());

  it('round-trips a built proof', () => {
    expect(parseAdmissionProofContent(good)).toEqual(JSON.parse(good));
    expect(parseAdmissionProofContent(good)).toMatchObject({ nonce: NONCE, requester: R, approver: APPROVER, groupId: GROUP });
  });

  it('drops extra keys instead of carrying them', () => {
    const parsed = parseAdmissionProofContent(JSON.stringify({ ...JSON.parse(good), privateKey: LINK.privateKey, extra: 'x' }));
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!).sort()).toEqual(['approver', 'groupId', 'nonce', 'requester', 'sig']);
    expect(JSON.stringify(parsed)).not.toContain(LINK.privateKey);
  });

  it.each([
    ['empty string', ''],
    ['not JSON', '{"nonce":'],
    ['array', '[]'],
    ['null', 'null'],
    ['number', '5'],
    ['missing sig', JSON.stringify({ nonce: NONCE, requester: R, approver: APPROVER, groupId: GROUP })],
    ['short sig', JSON.stringify({ ...JSON.parse(good), sig: 'ab' })],
    ['non-string requester', JSON.stringify({ ...JSON.parse(good), requester: 7 })],
    ['bad requester', JSON.stringify({ ...JSON.parse(good), requester: 'zz' })],
    ['nonce with a control character', JSON.stringify({ ...JSON.parse(good), nonce: 'a\nb' })],
    ['oversized nonce', JSON.stringify({ ...JSON.parse(good), nonce: 'a'.repeat(65) })],
    ['oversized group id', JSON.stringify({ ...JSON.parse(good), groupId: 'a'.repeat(129) })],
  ])('refuses %s', (_name, content) => {
    expect(parseAdmissionProofContent(content)).toBeNull();
  });

  it('refuses a non-string and content over the byte bound (without parsing it)', () => {
    expect(parseAdmissionProofContent(undefined)).toBeNull();
    expect(parseAdmissionProofContent({ nonce: NONCE })).toBeNull();
    const padded = JSON.stringify({ ...JSON.parse(good), pad: 'x'.repeat(MAX_ADMISSION_PROOF_CONTENT_BYTES) });
    expect(padded.length).toBeGreaterThan(MAX_ADMISSION_PROOF_CONTENT_BYTES);
    expect(parseAdmissionProofContent(padded)).toBeNull();
    // multi-byte characters count in bytes, not UTF-16 units
    const multibyte = JSON.stringify({ ...JSON.parse(good), pad: '€'.repeat(400) });
    expect(multibyte.length).toBeLessThan(MAX_ADMISSION_PROOF_CONTENT_BYTES);
    expect(parseAdmissionProofContent(multibyte)).toBeNull();
  });

  it('property: arbitrary JSON never throws and only the five-field shape parses', () => {
    fc.assert(fc.property(fc.jsonValue(), (value) => {
      const parsed = parseAdmissionProofContent(JSON.stringify(value));
      if (parsed) expect(Object.keys(parsed).sort()).toEqual(['approver', 'groupId', 'nonce', 'requester', 'sig']);
    }), { numRuns: 100 });
  });
});

describe('normaliseAdmissionProof', () => {
  it('returns a fresh copy (never the input object)', () => {
    const proof = sign();
    const normal = normaliseAdmissionProof(proof);
    expect(normal).toEqual(proof);
    expect(normal).not.toBe(proof);
  });
});

describe('hasValidAdmissionProof (the four bindings of AC-JOIN-2)', () => {
  const record = (proofs: unknown[], over: Record<string, unknown> = {}) => ({ nonce: NONCE, linkPubkey: LINK.publicKey, admissionProofs: proofs, ...over });
  const welcome = { sponsor: APPROVER, groupId: GROUP };

  it('is true when signature, nonce, requester, approver and group id all match', () => {
    expect(hasValidAdmissionProof(record([sign()]), welcome, R)).toBe(true);
  });

  it('compares pubkeys and the group id case-insensitively', () => {
    expect(hasValidAdmissionProof(record([sign()]), { sponsor: APPROVER.toUpperCase(), groupId: GROUP.toUpperCase() }, R.toUpperCase())).toBe(true);
  });

  it('is true when only one of several stored proofs is the valid one', () => {
    const decoys = [sign({ approver: OTHER }), sign({ groupId: 'ee'.repeat(32) }), { garbage: true }];
    expect(hasValidAdmissionProof(record([...decoys, sign()]), welcome, R)).toBe(true);
  });

  it.each([
    ['wrong link key in the record', record([sign()], { linkPubkey: OTHER_LINK.publicKey }), welcome, R],
    ['wrong nonce (record nonce differs)', record([sign()], { nonce: 'fedcba9876543210fedcba9876543210' }), welcome, R],
    ['wrong approver (not the Welcome sponsor)', record([sign()]), { sponsor: OTHER, groupId: GROUP }, R],
    ['wrong group id', record([sign()]), { sponsor: APPROVER, groupId: 'ee'.repeat(32) }, R],
    ['wrong requester (a proof for someone else)', record([sign()]), welcome, OTHER],
    ['no proofs', record([]), welcome, R],
    ['no admissionProofs field', { nonce: NONCE, linkPubkey: LINK.publicKey }, welcome, R],
    ['an admin= send (no link key)', record([sign()], { linkPubkey: undefined }), welcome, R],
    ['a proof signed by a different key', record([sign({ privateKey: OTHER_LINK.privateKey })]), welcome, R],
    ['a stored value that is not a proof', record(['x', 5, null, {}]), welcome, R],
  ])('is false for %s', (_name, rec, w, requester) => {
    expect(hasValidAdmissionProof(rec as never, w, requester)).toBe(false);
  });

  it('reads at most MAX_ADMISSION_PROOFS_PER_REQUEST stored proofs (a hostile row cannot make the matcher scan unboundedly)', () => {
    const filler = Array.from({ length: MAX_ADMISSION_PROOFS_PER_REQUEST }, () => ({ nope: true }));
    expect(hasValidAdmissionProof(record([...filler, sign()]), welcome, R)).toBe(false);
  });

  it('property: valid iff the requested bindings equal the signed bindings', () => {
    const proof = sign();
    fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.boolean(), (sameSponsor, sameGroup, sameRequester) => {
      const got = hasValidAdmissionProof(
        record([proof]),
        { sponsor: sameSponsor ? APPROVER : OTHER, groupId: sameGroup ? GROUP : 'ee'.repeat(32) },
        sameRequester ? R : OTHER,
      );
      expect(got).toBe(sameSponsor && sameGroup && sameRequester);
    }));
  });
});
