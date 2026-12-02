/**
 * The approver side of the admission proof (module `admission-proof`; AC-JOIN-1).
 *
 * After an approval of a request that arrived on a keyed link, `issue` reads the link record (the link key is read only
 * from the link record, never passed anywhere else), signs the proof with it and hands the content to an injected
 * `deliver` port, which gift-wraps it to the requester from the approver's own account (`admissionProofSender.ts`).
 *
 * No proof is issued (the requester then sees the Welcome as an ordinary manual invitation, AC-JOIN-4) when:
 *   - `link-missing`    no record of the nonce;
 *   - `no-key`          a legacy keyless record or an expired-record stub: there is nothing to sign with;
 *   - `expired`         the link is past its expiry, even before the stub conversion ran. The key is dropped at expiry
 *                       (AC-ADM-8) and an approval of a still-visible row after expiry must not resurrect it;
 *   - `group-mismatch`  the request's group is not the link's group.
 * A delivery that fails is reported as a reason code and never fails the approval.
 *
 * Re-entrancy: `deliver` calls `sendInboxRumor`, which rejects `reentrant` inside a library frame. `issue` runs from the
 * approval's own enqueued job, never from an inbox handler.
 *
 * Never logs a proof, a content string or a key: errors carry a reason code only.
 */
import { isExpired, type InviteLink } from '../inviteLinkStorage';
import { buildAdmissionProofContent, signAdmissionProof } from './admissionProof';

type IssuerLink = Pick<InviteLink, 'groupId' | 'createdAt' | 'expiresAt' | 'expiredStub' | 'privateKey'>;

/** The slice of a delivery result the issuer reads (`sendInboxRumor`'s). */
interface Delivery {
  readonly status: 'delivered' | 'retryable' | 'failed';
  readonly reason?: string;
}

interface AdmissionProofIssuerDeps {
  /** The approving admin's own account pubkey (hex): the proof's approver. */
  ownPubkey: string;
  links: { get: (nonce: string) => Promise<IssuerLink | undefined> };
  /** Gift-wraps `content` to `to` from the own account. Rejects or reports `failed` on a delivery failure. */
  deliver: (to: string, content: string) => Promise<Delivery>;
  now: () => number;
  /** A refused or failed issue: a reason code, never a proof. */
  onError?: (info: { reason: string }) => void;
}

type AdmissionProofIssueOutcome =
  | { status: 'sent' }
  | { status: 'skipped'; reason: 'link-missing' | 'no-key' | 'expired' | 'group-mismatch' }
  | { status: 'failed'; reason: string };

interface AdmissionProofIssuer {
  /** `request` is the approved pending join request (only its nonce, group and requester are read). Never throws. */
  issue: (request: { nonce: string; groupId: string; pubkeyHex: string }) => Promise<AdmissionProofIssueOutcome>;
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createAdmissionProofIssuer: required dependency "${name}" is missing`);
}

export function createAdmissionProofIssuer(deps: AdmissionProofIssuerDeps): AdmissionProofIssuer {
  if (!deps) throw new TypeError('createAdmissionProofIssuer: dependencies are required');
  requireFn(deps.links?.get, 'links.get');
  requireFn(deps.deliver, 'deliver');
  requireFn(deps.now, 'now');
  if (typeof deps.ownPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(deps.ownPubkey)) {
    throw new TypeError('createAdmissionProofIssuer: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const ownPubkey = deps.ownPubkey.toLowerCase();
  const onError = deps.onError ?? ((info: { reason: string }) => console.error('[marmot/admissionProof] issue', info.reason));

  const fail = (reason: string): AdmissionProofIssueOutcome => {
    try {
      onError({ reason });
    } catch {
      /* diagnostics only */
    }
    return { status: 'failed', reason };
  };

  return {
    async issue(request) {
      try {
        const link = await deps.links.get(request.nonce);
        if (!link) return { status: 'skipped', reason: 'link-missing' };
        if (typeof link.privateKey !== 'string' || link.privateKey.length === 0) return { status: 'skipped', reason: 'no-key' };
        if (isExpired(link, deps.now())) return { status: 'skipped', reason: 'expired' };
        if (link.groupId.toLowerCase() !== request.groupId.toLowerCase()) return { status: 'skipped', reason: 'group-mismatch' };
        const requester = request.pubkeyHex.toLowerCase();
        const proof = signAdmissionProof({ privateKey: link.privateKey, nonce: request.nonce, requester, approver: ownPubkey, groupId: request.groupId });
        const delivery = await deps.deliver(requester, buildAdmissionProofContent(proof));
        // Anything but `delivered` is a failure (as joinRequestSender and the admin-channel transport treat it).
        if (delivery.status !== 'delivered') return fail(typeof delivery.reason === 'string' ? delivery.reason : delivery.status);
        return { status: 'sent' };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        return fail(typeof code === 'string' && code.length > 0 ? code : 'issue-threw');
      }
    },
  };
}
