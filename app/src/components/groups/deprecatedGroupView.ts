/**
 * View model of a deprecated group (AC-VIEW-1/3/7), pure so it is unit-tested without mounting React.
 * The components render exactly what this returns; the rules live here once.
 */
import type { Group, MemberProfile } from '@/src/types';
import { buildMemberProfileMap } from '@/src/lib/marmot/memberProfileMap';
import { isDeprecated } from '@/src/lib/marmot/deprecatedRow';
import { isEligibleRecreator } from '@/src/lib/marmot/deprecation';

export type DeprecatedNoticeSentence = 'unavailable' | 'recreatable';

/** Which recreate affordance a deprecated group offers: the first time, or once a link to another group exists. */
export type RecreateOffer = 'recreate' | 'anyway';

export interface DeprecatedGroupViewModel {
  /** The one short notice: always "no longer available"; plus "can be recreated" for eligible recreators only. */
  sentences: DeprecatedNoticeSentence[];
  /** Only the tab holding the account lease offers the delete action (AC-VIEW-7); a waiting tab never does. */
  deleteOffered: boolean;
  /**
   * "Recreate group" for an eligible recreator of a group with no link yet; "Recreate anyway" once a link exists, on
   * the recreator's device (`recreatedTo`) or the invitee's (`successor`): a link never removes the ability to
   * recreate (AC-REC-3, AC-REC-7). Never offered to a non-eligible account, nor to a tab without the lease (it
   * has no session to create the group with).
   */
  recreate: RecreateOffer | undefined;
  /**
   * Where the user can go from here, when something that resolves exists: the recreated or successor group on this
   * device, or the pending invitation to the successor (the link is visible before the invitation is accepted). Shown
   * to the tab whether or not it holds the lease. A link that points to nothing is not shown.
   */
  link: DeprecatedLink | undefined;
  /** Which confirmation text "Recreate anyway" uses: only claims the earlier group stays in the list when that group exists. */
  anywayBody: 'earlier-stays' | 'neutral';
}

export type DeprecatedLink = { kind: 'group'; groupId: string } | { kind: 'invitation'; invitationId: string; groupId: string };

/** What exists on this device, to decide whether a stored link still resolves. */
export interface LinkResolution {
  groupIds: readonly string[];
  pendingInvitations: readonly { id: string; groupId: string }[];
}

/** `undefined` for a live group: the deprecated view does not apply to it. */
export function deprecatedGroupView(
  group: Pick<Group, 'deprecated' | 'adminPubkeys' | 'memberPubkeys' | 'recreatedTo' | 'successor'>,
  account: string | null | undefined,
  leaseHeld: boolean,
  exists: LinkResolution = { groupIds: [], pendingInvitations: [] },
): DeprecatedGroupViewModel | undefined {
  if (!isDeprecated(group)) return undefined;
  const eligible = isEligibleRecreator(group, account);
  const groupLink = (groupId: string | undefined): DeprecatedLink | undefined => groupId && exists.groupIds.includes(groupId) ? { kind: 'group', groupId } : undefined;
  const ownLink = groupLink(group.recreatedTo);
  const invited = group.successor?.groupId;
  const invitation = invited ? exists.pendingInvitations.find((candidate) => candidate.groupId === invited) : undefined;
  const successorLink = groupLink(invited) ?? (invitation ? { kind: 'invitation' as const, invitationId: invitation.id, groupId: invitation.groupId } : undefined);
  // Having recreated the group yourself never brings the plain action back (even when that group is gone); a successor
  // only counts while it resolves: a declined, expired or blocked invitation leaves "Recreate group" as it was.
  const linked = !!group.recreatedTo || !!successorLink;
  return {
    sentences: eligible ? ['unavailable', 'recreatable'] : ['unavailable'],
    deleteOffered: leaseHeld,
    recreate: eligible && leaseHeld ? (linked ? 'anyway' : 'recreate') : undefined,
    link: ownLink ?? successorLink,
    anywayBody: ownLink ? 'earlier-stays' : 'neutral',
  };
}

export type RecreateStep = 'idle' | 'confirming' | 'running';

/**
 * The decision behind the Recreate button. "Recreate group" runs at once; "Recreate anyway" first asks for confirmation
 * (it re-invites every former member to one more group). Only an open confirmation can be confirmed. Pure.
 */
export function recreateStepAfter(step: RecreateStep, offer: RecreateOffer, event: 'click' | 'cancel' | 'confirm' | 'done'): RecreateStep {
  if (event === 'click') return step === 'idle' ? (offer === 'anyway' ? 'confirming' : 'running') : step;
  if (event === 'cancel') return step === 'confirming' ? 'idle' : step;
  if (event === 'confirm') return step === 'confirming' ? 'running' : step;
  return 'idle';
}

type RecreateAction = (groupId: string, options?: { anyway?: boolean }) =>
  Promise<{ ok: true; groupId: string; invited: number; waiting: number; undelivered: number } | { ok: false; error?: string }>;

/** What the button does once a recreation starts: calls the action with the options its offer implies and reports the result to show. */
export async function runRecreate(
  recreate: RecreateAction, groupId: string, offer: RecreateOffer,
): Promise<{ kind: 'done'; groupId: string; invited: number; waiting: number; undelivered: number } | { kind: 'failed' }> {
  try {
    const result = await recreate(groupId, recreateOptionsFor(offer));
    return result.ok ? { kind: 'done', groupId: result.groupId, invited: result.invited, waiting: result.waiting, undelivered: result.undelivered } : { kind: 'failed' };
  } catch {
    return { kind: 'failed' };
  }
}

export type WaitingInviteOutcome = 'invited' | 'undelivered' | 'needs-update' | 'failed';

/**
 * Reads the result of an explicit invite of a waiting member: a member who already holds a leaf counts as invited; only a
 * missing or unsupported key package says "needs an update"; everything else is a neutral failure.
 */
export function waitingInviteOutcome(result: { ok: boolean; error?: string; reason?: string; undelivered?: boolean }): WaitingInviteOutcome {
  if (result.undelivered) return 'undelivered';
  if (result.ok || result.error === 'already-member') return 'invited';
  if (result.error === 'no usable key package' && (result.reason === 'none-found' || result.reason === 'unsupported-format')) return 'needs-update';
  return 'failed';
}

/** The page-level explicit invite of a waiting member: converts the pubkey to an npub and classifies the result. */
export async function inviteWaitingMember(
  inviteByNpub: (groupId: string, npub: string) => Promise<{ ok: boolean; error?: string; reason?: string; undelivered?: boolean }>,
  toNpub: (pubkey: string) => string, groupId: string, pubkey: string,
): Promise<WaitingInviteOutcome> {
  try {
    return waitingInviteOutcome(await inviteByNpub(groupId, toNpub(pubkey)));
  } catch {
    return 'failed';
  }
}

type ProfileLoader = (groupId: string) => Promise<readonly MemberProfile[]>;

/**
 * Names for members still waiting in a recreated group: they are not members of it, so their profiles come from the
 * group it recreates (`recreatedFromId`), a local read. Empty on a failed read.
 */
export async function loadWaitingNames(
  getMemberProfiles: ProfileLoader, recreatedFromId: string, waitingPubkeys: readonly string[],
  contactCache: Parameters<typeof buildMemberProfileMap>[0]['contactCache'],
): Promise<Record<string, MemberProfile>> {
  try {
    const profiles = await getMemberProfiles(recreatedFromId);
    return buildMemberProfileMap({ profiles, memberPubkeys: waitingPubkeys, contactCache, ownPubkey: null, ownProfile: {} }).map;
  } catch {
    return {};
  }
}

/** The names the waiting list shows: the group's own profiles win over names borrowed from the deprecated group. */
export function waitingListProfiles(
  waitingNames: Record<string, MemberProfile>, ownGroupProfiles: Record<string, MemberProfile>,
): Record<string, MemberProfile> {
  return { ...waitingNames, ...ownGroupProfiles };
}

/** The options the Recreate button passes to the action: "Recreate anyway" must say so, the plain action refuses a linked group. */
export function recreateOptionsFor(offer: RecreateOffer): { anyway: boolean } {
  return { anyway: offer === 'anyway' };
}

/**
 * The members still waiting for an update in a recreated group (AC-REC-4): `waitingMemberPubkeys` minus anyone who
 * already holds a leaf (an invite that committed right before a stop left a stale entry). Pure, in stored order.
 */
export function waitingMembersOf(group: Pick<Group, 'waitingMemberPubkeys' | 'memberPubkeys'>): string[] {
  const members = new Set((group.memberPubkeys ?? []).map((key) => key.toLowerCase()));
  return (group.waitingMemberPubkeys ?? []).filter((key) => !members.has(key.toLowerCase()));
}

export type DeleteStep = 'idle' | 'confirming' | 'deleting';

/**
 * The decision behind the delete button (AC-VIEW-4): the trigger only OPENS the confirmation; a delete is started
 * by the confirm action alone, and only from an open confirmation. Pure so the click handlers are unit-tested.
 */
export function deleteStepAfter(step: DeleteStep, event: 'open' | 'cancel' | 'confirm' | 'done'): DeleteStep {
  if (event === 'open') return step === 'idle' ? 'confirming' : step;
  if (event === 'cancel') return step === 'confirming' ? 'idle' : step;
  if (event === 'confirm') return step === 'confirming' ? 'deleting' : step;
  return 'idle';
}
