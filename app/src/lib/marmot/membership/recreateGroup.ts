/**
 * recreateGroup (AC-REC-1..5, 9): an eligible recreator creates a NEW group from a deprecated one.
 *
 * Order (Order-Sensitive Composition #4; every step is a port call, so a stop between any two is testable):
 *   1. create the new group (the existing create path). Its FIRST overlay write already carries `recreatedFrom`,
 *      `recreatedFromMembers` (the deprecated group's members: who may be told the legacy id) and
 *      `waitingMemberPubkeys` (= the whole pre-selection), so a failure or stop at any later point leaves a linked row
 *      that a retry finds (`findInterrupted`) and continues instead of creating another group. If the library group is
 *      created but its row cannot be written, the create path purges the group again and the error is surfaced: no
 *      unlinked group is left behind silently;
 *   2. `linkNewGroup` re-asserts the new row's fields (a resumed group keeps only what it still waits for);
 *   3. `linkSource` persists `recreatedTo` on the deprecated row, refusing when that row was deleted or revived meanwhile;
 *   4. only then invite, one pre-selected member at a time through the existing inviter (key-package lookup, library
 *      invite check). The invite port settles an invited member out of `waitingMemberPubkeys` (the session does so
 *      where membership is authoritative: its overlay sync).
 *
 * Guarantees:
 *   - No invitation is published before steps 1-3 are durable. A stop after step 3 never re-offers "Recreate group"
 *     (the deprecated row carries `recreatedTo`); a stop between 1 and 3 leaves one linked group and no invite, and a
 *     retry RESUMES it, unless the caller asks for "Recreate anyway" on an already linked group, which always creates a
 *     new group.
 *   - Every pre-selected member starts as "waiting for update". A member stays waiting unless its invite COMMITTED
 *     (`isInviteCommitted`: the commit that adds the leaf was applied, the same fact the session's overlay sync uses to
 *     settle the list: whoever holds a leaf is not waiting). No key package, a timed-out lookup, only legacy
 *     (unsupported-format) key packages, a rejected package, or any error keep a member waiting. A committed invite
 *     whose Welcome could not be sent (`isInviteUndelivered`) is reported separately in `undelivered`. A stop mid-way
 *     leaves the not-yet-invited members waiting; nothing re-invites them later (no retry, no timer): only an explicit
 *     admin invite does.
 *   - Pre-selection is `memberPubkeys` minus the recreator and blocked peers (ADR-008).
 *   - Eligibility is `isEligibleRecreator`, the one rule shared with the deprecated-group notice.
 *
 * Pure: ports are injected, no React, no storage, no client import. Publishes nothing itself; the invite port
 * does (MLS 445 commits and Welcome gift wraps only).
 */
import type { Group } from '@/src/types';
// Direct import on purpose: the deprecation index loads groupStorage, whose idb stores are created at import time; this
// module (and the membership barrel that exports it) must stay storage-free. eligibleRecreator.ts is pure and dependency-free.
import { isEligibleRecreator } from '../deprecation/eligibleRecreator';
import { isDeprecated } from '../deprecatedRow';
import type { AlreadyMember, InviteOutcome, NoUsableKeyPackage } from '../invitations';

type RecreateRefusal = 'not-found' | 'not-deprecated' | 'not-eligible' | 'already-recreated' | 'in-progress';

/** A refused recreation: nothing was created, linked or invited. */
export class RecreateRefusedError extends Error {
  readonly code: RecreateRefusal;
  readonly groupId: string;
  constructor(groupId: string, code: RecreateRefusal) {
    super(`Cannot recreate group ${groupId}: ${code}`);
    this.name = 'RecreateRefusedError';
    this.code = code;
    this.groupId = groupId;
  }
}

/** Why a pre-selected member is not invited (it stays in `waitingMemberPubkeys`). */
type WaitingReason = NoUsableKeyPackage['reason'] | 'error';

interface RecreateResult {
  /** The new group. */
  groupId: string;
  /** True when an earlier interrupted recreation of the same deprecated group was continued. */
  resumed: boolean;
  /** Pre-selected members whose invitation was committed (they hold a leaf). */
  invited: string[];
  /** The subset of `invited` whose Welcome could not be sent: added to the group, but nothing reached them. */
  undelivered: string[];
  /** Pre-selected members still waiting for an update, with the reason. */
  waiting: { pubkey: string; reason: WaitingReason }[];
}

export interface RecreateGroupPorts {
  /** The recreator's account pubkey. */
  ownPubkey: string;
  /** Throws when the lease is lost; checked before every step. */
  assertLease: () => void;
  /** The account's overlay row of a group. */
  loadRow: (id: string) => Promise<Group | undefined>;
  /** A live row of the account with `recreatedFrom === sourceId` (an interrupted earlier run), if any. */
  findInterrupted: (sourceId: string) => Promise<Group | undefined>;
  /** Blocked peers, lowercase hex. */
  blockedPeers: () => ReadonlySet<string>;
  /**
   * The existing create-group path. `link` MUST be part of the new row's first write (see the header). On a failure after
   * the library group exists, the implementation purges it again before rejecting.
   */
  create: (name: string, link: { sourceId: string; waiting: readonly string[]; members: readonly string[] }) => Promise<{ id: string }>;
  /** Persists `recreatedFrom` and `waitingMemberPubkeys` on the new row; resolves only when durable. */
  linkNewGroup: (newId: string, sourceId: string, waiting: readonly string[]) => Promise<void>;
  /** Persists `recreatedTo` on the deprecated row; resolves only when durable. */
  linkSource: (sourceId: string, newId: string) => Promise<void>;
  /** The existing invite path (key-package lookup, library invite check); settles a committed invite out of the waiting list. Never offers a legacy key package to the library. */
  invite: (newId: string, pubkey: string) => Promise<InviteOutcome | NoUsableKeyPackage | AlreadyMember>;
  /** Called after each persisted change so the UI refreshes. */
  onChanged?: () => void;
}

/** The ONE rule for "this invite committed": the member holds a leaf (an invite outcome exists only after the commit was applied, whatever became of the Welcome) or already held one. */
export function isInviteCommitted(result: InviteOutcome | NoUsableKeyPackage | AlreadyMember): boolean {
  return !('error' in result) || result.error === 'already-member';
}

/** A committed invite whose Welcome send failed: the leaf is held, but the invitee was not reached. */
export function isInviteUndelivered(result: InviteOutcome | NoUsableKeyPackage | AlreadyMember): boolean {
  return !('error' in result) && result.outcome.status === 'failed';
}

const HEX_PUBKEY = /^[0-9a-f]{64}$/;
const inFlight = new Set<string>();

/**
 * The pre-selection (AC-REC-2): every `memberPubkeys` entry, then every key the source itself still waits for
 * (`waitingMemberPubkeys`: a group recreated earlier whose invitations were not all delivered), except the recreator
 * and blocked peers; lowercase, valid, deduplicated, in source order.
 */
export function preselectMembers(
  memberPubkeys: readonly string[] | undefined, ownPubkey: string, blocked: ReadonlySet<string>,
  waitingMemberPubkeys?: readonly string[],
): string[] {
  const own = ownPubkey.toLowerCase();
  const out: string[] = [];
  for (const raw of [...(memberPubkeys ?? []), ...(waitingMemberPubkeys ?? [])]) {
    if (typeof raw !== 'string') continue;
    const key = raw.toLowerCase();
    if (!HEX_PUBKEY.test(key) || key === own || blocked.has(key) || out.includes(key)) continue;
    out.push(key);
  }
  return out;
}

/** The deprecated group's members as recorded on the new group (lowercase, valid, deduplicated): who may later be told the legacy id. */
function formerMembers(memberPubkeys: readonly string[] | undefined): string[] {
  return [...new Set((memberPubkeys ?? []).flatMap((key) => typeof key === 'string' && HEX_PUBKEY.test(key.toLowerCase()) ? [key.toLowerCase()] : []))];
}

/** `anyway`: the caller offers "Recreate anyway" for an already linked group; it always creates a new group. */
export async function recreateGroup(
  ports: RecreateGroupPorts, sourceId: string, options: { anyway?: boolean } = {},
): Promise<RecreateResult> {
  ports.assertLease();
  if (inFlight.has(sourceId)) throw new RecreateRefusedError(sourceId, 'in-progress');
  inFlight.add(sourceId);
  try {
    const source = await ports.loadRow(sourceId);
    ports.assertLease();
    if (!source) throw new RecreateRefusedError(sourceId, 'not-found');
    if (!isDeprecated(source)) throw new RecreateRefusedError(sourceId, 'not-deprecated');
    if (!isEligibleRecreator(source, ports.ownPubkey)) throw new RecreateRefusedError(sourceId, 'not-eligible');
    // A linked group is never recreated by the plain action (the UI offers "Recreate anyway" instead): the guard holds
    // at the action layer, so a stop after the link cannot lead to a second "Recreate group".
    if (source.recreatedTo && !options.anyway) throw new RecreateRefusedError(sourceId, 'already-recreated');

    const preselected = preselectMembers(source.memberPubkeys, ports.ownPubkey, ports.blockedPeers(), source.waitingMemberPubkeys);

    // A stop between create and the link left one new group without invitations: continue it. "Recreate anyway"
    // continues only a group of ITS OWN interrupted run: not the group the source already links to, and one that still
    // waits for exactly the pre-selection (no invite was sent from it).
    const candidate = options.anyway || !source.recreatedTo ? await ports.findInterrupted(sourceId) : undefined;
    const sameAsPreselection = (list: readonly string[] | undefined) =>
      !!list && list.length === preselected.length && preselected.every((key) => list.includes(key));
    const interrupted = candidate && (!options.anyway || (candidate.id !== source.recreatedTo && sameAsPreselection(candidate.waitingMemberPubkeys)))
      ? candidate : undefined;
    ports.assertLease();
    const resumed = !!interrupted;
    // A resumed group keeps what it still waits for.
    const stillWaiting = interrupted?.waitingMemberPubkeys
      ? preselected.filter((key) => interrupted.waitingMemberPubkeys!.includes(key))
      : preselected;
    const newId = interrupted ? interrupted.id : (await ports.create(source.name, { sourceId, waiting: stillWaiting, members: formerMembers(source.memberPubkeys) })).id;
    ports.assertLease();

    // The link is durable before the first invite (AC-REC-3).
    await ports.linkNewGroup(newId, sourceId, stillWaiting);
    ports.assertLease();
    await ports.linkSource(sourceId, newId);
    ports.assertLease();
    ports.onChanged?.();

    const invited: string[] = [];
    const undelivered: string[] = [];
    const waiting: RecreateResult['waiting'] = [];
    for (const pubkey of stillWaiting) {
      ports.assertLease();
      let reason: WaitingReason | undefined;
      let undeliveredNow = false;
      try {
        const result = await ports.invite(newId, pubkey);
        undeliveredNow = isInviteUndelivered(result);
        if (!isInviteCommitted(result)) reason = (result as NoUsableKeyPackage).reason;
      } catch (error) {
        ports.assertLease();
        if ((error as { code?: unknown })?.code === 'aborted') throw error;
        reason = 'error';
      }
      if (reason) { waiting.push({ pubkey, reason }); continue; }
      invited.push(pubkey);
      if (undeliveredNow) undelivered.push(pubkey);
    }
    ports.onChanged?.();
    return { groupId: newId, resumed, invited, undelivered, waiting };
  } finally {
    inFlight.delete(sourceId);
  }
}
