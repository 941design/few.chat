// @vitest-environment node
/**
 * Shared harness of the proof-gated auto-accept tests (S7, S13): the REAL outbound store (fake-indexeddb), the real
 * `createAutoAccept` with the real consent matcher and real secp256k1 proofs. Only the library invitation list is a double.
 * `setup` registers the auto-accept it builds for disposal; call `disposeAutoAccepts()` after each test.
 */
import 'fake-indexeddb/auto';
import { set } from 'idb-keyval';
import { vi } from 'vitest';
import type { InvitationOutcome, PendingInvitation } from '@941design/marmot';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { createAutoAccept } from '@/src/lib/marmot/invitations/autoAccept';
import { createDenyLayer, createInvitationActions, createPendingInvitationView } from '@/src/lib/marmot/invitations';
import {
  associateOutboundJoinRequestGroup,
  claimOutboundJoinRequest,
  consumeOutboundJoinRequestClaim,
  hasJoinedGroupMarker,
  createOutboundJoinRequestStore,
  loadBoundOutboundJoinRequests,
  loadUnexpiredLinkedOutboundJoinRequests,
  loadUnexpiredOutboundJoinRequestsForAdmin,
  releaseOutboundJoinRequestClaim,
  type OutboundJoinRequestConsent,
} from '@/src/lib/marmot/outboundJoinRequests';
import { signAdmissionProof, type AdmissionProof } from '@/src/lib/marmot/linkAdmission/admissionProof';
import { noPurge } from './noPurge';

export const ACCOUNT = 'b2'.repeat(32);
export const OTHER_ACCOUNT = 'b3'.repeat(32);
export const ADMIN = 'd4'.repeat(32); // the URL's admin=
export const CO_ADMIN = 'a1'.repeat(32); // the approver / Welcome sponsor
export const THIRD = 'c5'.repeat(32);
export const GROUP = 'cd'.repeat(32);
export const NONCE = '0123456789abcdef0123456789abcdef';
export const SENT_AT = Date.now() - 10_000;
export const sk = generateSecretKey();
export const LINK_PRIVATE = bytesToHex(sk);
export const LINK_PUBLIC = getPublicKey(sk);
export const WRONG_PRIVATE = bytesToHex(generateSecretKey());

export const proof = (over: Partial<Parameters<typeof signAdmissionProof>[0]> = {}): AdmissionProof =>
  signAdmissionProof({ privateKey: LINK_PRIVATE, nonce: NONCE, requester: ACCOUNT, approver: CO_ADMIN, groupId: GROUP, ...over });

export const row = (over: Partial<OutboundJoinRequestConsent> = {}): OutboundJoinRequestConsent => ({
  nonce: NONCE, accountPubkey: ACCOUNT, adminPubkeyHex: ADMIN, linkPubkey: LINK_PUBLIC, groupName: 'Club', sentAt: SENT_AT, ...over,
});
/** Writes a row exactly as given (including proofs of any quality), the way a stored row looks after the handler or a hostile write. */
export const seed = (record: Omit<OutboundJoinRequestConsent, 'admissionProofs'> & { admissionProofs?: unknown[] }) =>
  set([record.accountPubkey, record.nonce], record, createOutboundJoinRequestStore());

export const inv = (id: string, sponsor: string, over: Partial<PendingInvitation> = {}): PendingInvitation => ({
  id, groupId: GROUP, sponsorAccount: sponsor, sponsors: [sponsor], keyPackageRef: `kp-${id}`, receivedAt: SENT_AT + 1000, ...over,
});

const disposeAfterTest: Array<() => void> = [];
/** Disposes every auto-accept `setup` built since the last call (afterEach). */
export function disposeAutoAccepts(): void {
  for (const dispose of disposeAfterTest.splice(0)) dispose();
}

export function setup(opts: { list?: PendingInvitation[]; names?: Record<string, string>; blocked?: string[]; now?: () => number; outcomes?: Map<string, InvitationOutcome>; heldAdmins?: Record<string, string[]>; joinedGroups?: Set<string>; realMarkers?: boolean; blockedSet?: Set<string>; heldAdminsFn?: (groupId: string) => readonly string[] | undefined; joinedFn?: (groupId: string) => boolean } = {}) {
  let list = [...(opts.list ?? [])];
  const jobs: Array<() => Promise<void>> = [];
  const accepts: string[] = [];
  const errors: unknown[] = [];
  const outcomes = opts.outcomes ?? new Map<string, InvitationOutcome>();
  const invitations = {
    outcome: vi.fn(async (id: string): Promise<InvitationOutcome> => outcomes.get(id) ?? { status: list.some((i) => i.id === id) ? 'pending' : 'unknown' }),
    pending: async () => [...list],
    decline: async () => undefined,
    accept: vi.fn(async (id: string) => {
      accepts.push(id);
      const groupId = list.find((i) => i.id === id)?.groupId ?? GROUP;
      outcomes.set(id, { status: 'joined', groupId, via: 'adoption' });
      list = list.filter((i) => i.id !== id);
      return { id } as never;
    }),
  };
  const blocked = opts.blockedSet ?? new Set(opts.blocked ?? []);
  const enqueue = (job: () => Promise<void>) => void jobs.push(job);
  const view = createPendingInvitationView({
    invitations, denyLayer: createDenyLayer({ loadBlockedPeers: () => blocked }), enqueue, isTrustedSponsor: () => false, now: Date.now, onError: (e) => void errors.push(e),
  });
  const actions = createInvitationActions({ invitations, view, attachGroup: () => undefined, purge: noPurge, onError: (e) => void errors.push(e) });
  const auto = createAutoAccept({
    accountPubkey: ACCOUNT,
    assertLease: () => undefined,
    now: opts.now,
    view,
    actions: {
      ...actions,
      resume: (id, groupId, beforeJoin) => noPurge.withGroupLock(groupId, async () => { if (await beforeJoin()) await invitations.accept(id); }),
      attachJoined: async () => undefined,
    },
    invitations,
    isBlockedSponsor: (sponsor) => blocked.has(sponsor),
    enqueue,
    outbound: {
      loadBound: loadBoundOutboundJoinRequests,
      loadUnexpiredForAdmin: loadUnexpiredOutboundJoinRequestsForAdmin,
      loadUnexpiredLinked: loadUnexpiredLinkedOutboundJoinRequests,
      claim: claimOutboundJoinRequest,
      associateGroup: associateOutboundJoinRequestGroup,
      releaseClaim: releaseOutboundJoinRequestClaim,
      consume: consumeOutboundJoinRequestClaim,
    },
    ...(opts.heldAdmins ? { heldGroupAdmins: (groupId: string) => opts.heldAdmins![groupId] } : {}),
    ...(opts.heldAdminsFn ? { heldGroupAdmins: opts.heldAdminsFn } : {}),
    ...(opts.joinedFn ? { joinedViaRequest: async (groupId: string) => opts.joinedFn!(groupId) } : {}),
    ...(opts.realMarkers ? { joinedViaRequest: (groupId: string) => hasJoinedGroupMarker(ACCOUNT, groupId) } : {}),
    ...(opts.joinedGroups ? { joinedViaRequest: async (groupId: string) => opts.joinedGroups!.has(groupId) } : {}),
    groupNameOf: (i) => opts.names?.[i.groupId] ?? 'Club',
    purge: noPurge,
    onError: (e) => void errors.push(e),
  });
  disposeAfterTest.push(auto.dispose);
  const runJobs = async () => { while (jobs.length) await jobs.shift()!(); };
  const addInvitation = (i: PendingInvitation) => { list = [...list, i]; };
  return { auto, view, accepts, errors, jobs, runJobs, invitations, addInvitation };
}

/** Evaluates once and reports whether the Welcome was accepted, leaving the record state to the caller. */
export async function evaluate(t: ReturnType<typeof setup>) {
  t.auto.onInboxDisposition({ kind: 'pending' });
  await t.runJobs();
}

