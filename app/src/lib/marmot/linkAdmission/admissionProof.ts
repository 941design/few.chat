/**
 * The admission proof (module `admission-proof`, seam `AdmissionProof`; AC-JOIN-1, AC-JOIN-2, AC-JOIN-4).
 *
 * When an admin approves a join request that arrived on a keyed link, the approver hands the requester R a proof that
 * the LINK admitted R through this approver: a Nostr event signed by the link private key over
 * `(nonce, requester, approver, group id)`. A Welcome from an admin other than the URL's `admin=` is auto-accepted only
 * when such a proof exists and every binding matches the Welcome (`hasValidAdmissionProof`).
 *
 * The seam type is exactly `{ nonce, requester, approver, groupId, sig }`. The signed event is NOT carried: it is rebuilt
 * deterministically from the four bound fields plus the link PUBLIC key the requester stored in its own outbound
 * record, so the signature is checked against a key the requester obtained from the link itself, never against anything
 * the proof says about itself.
 *
 * Confidentiality: the proof carries a signature, never the link private key. The private key enters this module only as
 * the argument of `signAdmissionProof` on the approving admin; the requester side (`verifyAdmissionProof`,
 * `hasValidAdmissionProof`) holds only the link public key. A proof is attacker-reachable input on the requester side:
 * `parseAdmissionProofContent` and `normaliseAdmissionProof` validate shape and bound size, and nothing here logs.
 *
 * What a proof does NOT prove (spec DD25): it authenticates the APPROVER for ONE Welcome (a link-key holder vouched that this
 * approver may admit this requester under this nonce). It does NOT authenticate the group. The `groupId` binding is not a
 * group-authenticity boundary: any link-key holder or insider can clone an MLS group id into a group they control and sign a
 * proof for it, and the requester cannot tell the difference. The binding only stops a proof for one Welcome being reused
 * for another; do not read it as "this is the group the link was made for".
 *
 * Pure: no storage, transport, signer or React import.
 */
import { finalizeEvent, getEventHash, verifyEvent } from 'nostr-tools/pure';
import { hexToBytes } from 'nostr-tools/utils';
import { APP_INBOX_KINDS } from '../kindRegistryInputs';

/** Kind of the link-signed event the proof stands for (never published as an event of its own). Equals the inbox kind that carries it. */
export const ADMISSION_PROOF_KIND: number = APP_INBOX_KINDS.admissionProof;

/** Upper bound, in UTF-8 bytes, of one proof's wire content. A real proof is about 330 bytes. */
export const MAX_ADMISSION_PROOF_CONTENT_BYTES = 1024;

/** Proofs kept per outbound request (one per approver and group); the oldest is dropped past this. */
export const MAX_ADMISSION_PROOFS_PER_REQUEST = 8;

const HEX64 = /^[0-9a-f]{64}$/;
const SIG = /^[0-9a-f]{128}$/;
const NONCE = /^[A-Za-z0-9_-]{1,64}$/;
/** Group ids are lowercase hex in production; the bounded token charset also admits the short ids fixtures use. */
const GROUP_ID = /^[a-z0-9_-]{1,128}$/;

/** The seam value. Pubkeys, group id and `sig` are lowercase hex; `nonce` is kept verbatim (it is a lookup key). */
export interface AdmissionProof {
  nonce: string;
  /** The requester R the link admitted. */
  requester: string;
  /** The admin who approved (the Welcome's sponsor). */
  approver: string;
  /** The MLS group id the Welcome is for. */
  groupId: string;
  /** BIP-340 signature by the link private key over the event rebuilt from the four fields above. */
  sig: string;
}

/** Strict, normalising shape check: a fresh lowercase copy with exactly the five fields, or `null`. Extra keys are dropped. */
export function normaliseAdmissionProof(value: unknown): AdmissionProof | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { nonce, requester, approver, groupId, sig } = value as Record<string, unknown>;
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return null;
  if (typeof requester !== 'string' || typeof approver !== 'string' || typeof groupId !== 'string' || typeof sig !== 'string') return null;
  const r = requester.toLowerCase();
  const a = approver.toLowerCase();
  const g = groupId.toLowerCase();
  const s = sig.toLowerCase();
  if (!HEX64.test(r) || !HEX64.test(a) || !GROUP_ID.test(g) || !SIG.test(s)) return null;
  return { nonce, requester: r, approver: a, groupId: g, sig: s };
}

function templateOf(proof: Omit<AdmissionProof, 'sig'>) {
  return {
    kind: ADMISSION_PROOF_KIND,
    created_at: 0,
    tags: [['n', proof.nonce], ['r', proof.requester], ['a', proof.approver], ['g', proof.groupId]],
    content: '',
  };
}

/**
 * Signs a proof with the link private key (approving admin only). Throws `TypeError` for a malformed field; the message
 * never contains the key.
 */
export function signAdmissionProof(input: { privateKey: string; nonce: string; requester: string; approver: string; groupId: string }): AdmissionProof {
  if (typeof input?.privateKey !== 'string' || !HEX64.test(input.privateKey.toLowerCase())) {
    throw new TypeError('signAdmissionProof: privateKey must be 64-char hex');
  }
  const bound = normaliseAdmissionProof({ nonce: input.nonce, requester: input.requester, approver: input.approver, groupId: input.groupId, sig: '0'.repeat(128) });
  if (!bound) throw new TypeError('signAdmissionProof: nonce, requester, approver or groupId is malformed');
  const { sig: _placeholder, ...fields } = bound;
  const event = finalizeEvent(templateOf(fields), hexToBytes(input.privateKey.toLowerCase()));
  return { ...fields, sig: event.sig };
}

/**
 * True iff `proof` is well formed and its signature verifies against `linkPublicKey` (lowercase hex) over the event
 * rebuilt from its own four bound fields. Says nothing about whether those fields match a particular Welcome; that is
 * `hasValidAdmissionProof`. Never throws.
 */
export function verifyAdmissionProof(proof: unknown, linkPublicKey: unknown): boolean {
  const normal = normaliseAdmissionProof(proof);
  if (!normal || typeof linkPublicKey !== 'string' || !HEX64.test(linkPublicKey)) return false;
  try {
    const { sig, ...fields } = normal;
    const unsigned = { ...templateOf(fields), pubkey: linkPublicKey };
    return verifyEvent({ ...unsigned, id: getEventHash(unsigned), sig });
  } catch {
    return false;
  }
}

/** The exact wire content of a proof: the five fields in fixed order, nothing else. */
export function buildAdmissionProofContent(proof: AdmissionProof): string {
  return JSON.stringify({ nonce: proof.nonce, requester: proof.requester, approver: proof.approver, groupId: proof.groupId, sig: proof.sig });
}

/**
 * Parses an untrusted rumor content into a normalised proof, or `null` for anything else: not a string, over
 * `MAX_ADMISSION_PROOF_CONTENT_BYTES`, not JSON, not an object, or a field of the wrong shape. Does not check the signature.
 */
export function parseAdmissionProofContent(content: unknown): AdmissionProof | null {
  if (typeof content !== 'string' || content.length === 0) return null;
  // A string of N UTF-16 units is at most 3N UTF-8 bytes: reject the clearly oversized one before encoding it.
  if (content.length > MAX_ADMISSION_PROOF_CONTENT_BYTES || new TextEncoder().encode(content).length > MAX_ADMISSION_PROOF_CONTENT_BYTES) return null;
  try {
    return normaliseAdmissionProof(JSON.parse(content));
  } catch {
    return null;
  }
}

/** The slice of an outbound join-request record the consent check reads. */
interface ProofBearingRecord {
  nonce: string;
  /** Lowercase hex public key of the link the request was addressed to; absent for an old-format (`admin=`) send. */
  linkPubkey?: string;
  admissionProofs?: readonly unknown[];
}

/**
 * AC-JOIN-2: does the record hold a proof that admits the requester through THIS Welcome? True iff some stored proof
 *   - verifies against the record's own `linkPubkey`,
 *   - names the record's nonce,
 *   - names `requester` as the requester,
 *   - names the Welcome's sponsor as its approver, and
 *   - names the Welcome's group id.
 * DD25: a true result authenticates the approver for this ONE Welcome only; the group id match is NOT a group-authenticity
 * check (an insider can clone the MLS group id), see the module header.
 * A record without a `linkPubkey` (an `admin=` send) never has one. Synchronous, so it can run inside the outbound
 * store's IDB transaction. Never throws.
 */
export function hasValidAdmissionProof(
  record: ProofBearingRecord,
  welcome: { sponsor: string; groupId: string },
  requester: string,
): boolean {
  if (typeof record.linkPubkey !== 'string' || !HEX64.test(record.linkPubkey)) return false;
  if (!Array.isArray(record.admissionProofs)) return false;
  const sponsor = welcome.sponsor.toLowerCase();
  const groupId = welcome.groupId.toLowerCase();
  const me = requester.toLowerCase();
  for (const candidate of record.admissionProofs.slice(0, MAX_ADMISSION_PROOFS_PER_REQUEST)) {
    const proof = normaliseAdmissionProof(candidate);
    if (!proof || proof.nonce !== record.nonce || proof.requester !== me || proof.approver !== sponsor || proof.groupId !== groupId) continue;
    if (verifyAdmissionProof(proof, record.linkPubkey)) return true;
  }
  return false;
}
