/**
 * Requester-side receive path of the admission proof (module `admission-proof`; AC-JOIN-2, AC-JOIN-3).
 *
 * Registered on the library inbox for `APP_INBOX_KINDS.admissionProof`. A proof is attacker-reachable input (any account
 * can gift-wrap anything to us), so the handler is a chain of cheap drops before one persisted write:
 *   1. wrong kind, or an author that is not a 64-char hex pubkey, or the own account, or a blocked sender;
 *   2. content over `MAX_ADMISSION_PROOF_CONTENT_BYTES`, not JSON, or any field of the wrong shape;
 *   3. the proof does not name this account as the requester, or names an approver other than the seal-bound author
 *      (the sender identity is `rumor.pubkey`, never a content field);
 *   4. no unexpired outbound request of this account carries the proof's nonce, or that request holds no link key
 *      (an `admin=` send): nothing to verify against, so nothing is stored (this also bounds storage to our own requests);
 *   5. the signature does not verify against the LINK PUBLIC KEY of that outbound record.
 * Only then is the proof written into the outbound record (`outbound.add`, one IDB transaction). A drop is silent: no
 * log, no state change, never the proof or its content. Redelivery of the same proof stores one entry (the store dedupes
 * on approver + group).
 *
 * The write is awaited BEFORE `onStored` runs, so the auto-accept correlation it triggers always reads the proof.
 * `consentMatcher` re-verifies the stored proof against the record at decision time (AC-JOIN-2); the check here is the
 * storage bound, not the authority.
 *
 * Library-frame rules: the handler runs INSIDE a library frame, so it calls no account-scope client method and enqueues
 * nothing itself; `onStored` must be frame-safe (production: `autoAccept.evaluate`, which only enqueues). A storage
 * failure rejects, so the library redelivers; every other outcome resolves.
 *
 * Holds only the link PUBLIC key (from the outbound record). The link private key never reaches the requester.
 */
import type { InboxRumorHandler } from '@941design/marmot';
import { APP_INBOX_KINDS } from '../kindRegistryInputs';
import type { AdmissionProofStoreOutcome, OutboundJoinRequestConsent } from '../outboundJoinRequests';
import { parseAdmissionProofContent, verifyAdmissionProof, type AdmissionProof } from './admissionProof';

const PUBKEY_PATTERN = /^[0-9a-f]{64}$/;

/** Why a received proof was not stored (a reason code for tests and diagnostics; never carries the proof). */
export type AdmissionProofDropReason =
  | 'wrong-kind' | 'bad-author' | 'blocked' | 'malformed' | 'wrong-requester' | 'author-not-approver'
  | 'no-request' | 'no-link-key' | 'bad-signature' | 'duplicate' | 'unavailable';

interface AdmissionProofInboundDeps {
  /** The own account pubkey (hex). */
  ownPubkey: string;
  isBlockedSponsor: (pubkey: string) => boolean;
  outbound: {
    /** The outbound record of `(account, nonce)`, or `undefined`. A read failure rejects. */
    load: (accountPubkey: string, nonce: string) => Promise<Readonly<OutboundJoinRequestConsent> | undefined>;
    /** Persists the proof into that exact record. A storage failure rejects. */
    add: (accountPubkey: string, record: Readonly<OutboundJoinRequestConsent>, proof: AdmissionProof) => Promise<AdmissionProofStoreOutcome>;
  };
  /** Runs after a proof was persisted (production: re-evaluate the pending Welcomes). Frame-safe. */
  onStored: () => void;
  /** A drop, as a reason code only. */
  onDrop?: (reason: AdmissionProofDropReason) => void;
  /** A storage failure (the delivery is rejected so the library retries). Never receives a proof. */
  onError?: (error: unknown) => void;
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createAdmissionProofInbound: required dependency "${name}" is missing`);
}

export function createAdmissionProofInbound(deps: AdmissionProofInboundDeps): InboxRumorHandler {
  if (!deps) throw new TypeError('createAdmissionProofInbound: dependencies are required');
  requireFn(deps.isBlockedSponsor, 'isBlockedSponsor');
  requireFn(deps.outbound?.load, 'outbound.load');
  requireFn(deps.outbound?.add, 'outbound.add');
  requireFn(deps.onStored, 'onStored');
  if (typeof deps.ownPubkey !== 'string' || !PUBKEY_PATTERN.test(deps.ownPubkey.toLowerCase())) {
    throw new TypeError('createAdmissionProofInbound: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const own = deps.ownPubkey.toLowerCase();
  const drop = (reason: AdmissionProofDropReason): void => {
    try {
      deps.onDrop?.(reason);
    } catch {
      /* diagnostics only */
    }
  };

  return async (rumor) => {
    if (rumor.kind !== APP_INBOX_KINDS.admissionProof) return drop('wrong-kind');
    const sender = typeof rumor.pubkey === 'string' ? rumor.pubkey.toLowerCase() : '';
    if (!PUBKEY_PATTERN.test(sender) || sender === own) return drop('bad-author');
    if (deps.isBlockedSponsor(sender)) return drop('blocked');
    const proof = parseAdmissionProofContent(rumor.content);
    if (!proof) return drop('malformed');
    if (proof.requester !== own) return drop('wrong-requester');
    if (proof.approver !== sender) return drop('author-not-approver');
    try {
      const record = await deps.outbound.load(own, proof.nonce);
      if (!record || record.accountPubkey !== own) return drop('no-request');
      if (typeof record.linkPubkey !== 'string' || !PUBKEY_PATTERN.test(record.linkPubkey)) return drop('no-link-key');
      if (!verifyAdmissionProof(proof, record.linkPubkey)) return drop('bad-signature');
      const outcome = await deps.outbound.add(own, record, proof);
      if (outcome !== 'stored') return drop(outcome);
    } catch (error) {
      try {
        deps.onError?.(error);
      } catch {
        /* diagnostics only */
      }
      throw error;
    }
    deps.onStored();
  };
}
