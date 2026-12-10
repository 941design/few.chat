/**
 * Library-dependent state a deprecated group can no longer act on (AC-DEP-8): pending direct
 * invites, incoming join requests, invite links (and their expiry badges), held invite
 * contexts and link-admission state (tombstones, parked admin messages). Local only: nothing here publishes. Group history (chat, polls, reactions,
 * edits, media, member profiles) is never touched.
 *
 * Only the last owner clears unclaimed legacy rows. Scoped invite links,
 * pending requests, direct invites, contexts and admission state are cleared for this account.
 */
import { hasOtherGroupOwner } from '../groupStorage';
import { clearPendingDirectInvitesForGroup, clearSponsorPendingDirectInvites } from '../pendingDirectInviteStorage';
import { clearLegacyPendingJoinRequestsForGroup, clearPendingJoinRequestsForGroup } from '../joinRequestStorage';
import { clearInviteLinksForGroup, clearOwnerlessInviteLinks } from '../inviteLinkStorage';
import { clearLinkAdmissionStateForGroup } from '../linkAdmission/admissionStateWipe';
import { createInviteContextStore } from '../invitations';
import { createIdbInviteContextPort } from '../inviteContextIdbPort';
import { clearInviteExpiries, clearJoinRequestGroup } from '../../unreadStore';

export interface DeprecatedStatePorts {
  hasOtherOwner(groupId: string, account: string): Promise<boolean>;
  clearPendingDirectInvites(groupId: string, account: string): Promise<void>;
  clearSponsorDirectInvites(groupId: string, account: string): Promise<void>;
  clearJoinRequests(groupId: string, account: string): Promise<void>;
  clearLegacyJoinRequests?(groupId: string): Promise<void>;
  clearInviteLinks(groupId: string, account: string): Promise<void>;
  clearLegacyInviteLinks?(groupId: string): Promise<void>;
  clearInviteContexts(groupId: string, account: string): Promise<void>;
  /** Account-scoped link-admission state: tombstones and parked admin messages (may hold link private keys). */
  clearLinkAdmissionState(groupId: string, account: string): Promise<void>;
}

export const defaultStatePorts: DeprecatedStatePorts = {
  hasOtherOwner: hasOtherGroupOwner,
  clearPendingDirectInvites: (groupId, account) => clearPendingDirectInvitesForGroup(groupId, account),
  clearSponsorDirectInvites: (groupId, account) => clearSponsorPendingDirectInvites(account, groupId),
  async clearJoinRequests(groupId, account) {
    await clearPendingJoinRequestsForGroup(account, groupId);
    clearJoinRequestGroup(groupId);
  },
  clearLegacyJoinRequests: clearLegacyPendingJoinRequestsForGroup,
  async clearInviteLinks(groupId, account) {
    await clearInviteLinksForGroup(groupId, account);
    clearInviteExpiries(groupId);
  },
  clearLegacyInviteLinks: clearOwnerlessInviteLinks,
  clearLinkAdmissionState: (groupId, account) => clearLinkAdmissionStateForGroup(account, groupId),
  async clearInviteContexts(groupId, account) {
    const store = createInviteContextStore({ port: createIdbInviteContextPort(account), now: Date.now, getPending: () => [] });
    try {
      await store.load();
      await store.discard({ groupId });
    } finally {
      store.stopExpiry();
    }
  },
};

/**
 * Clears every item type, each attempted even when another fails; rejects with an AggregateError
 * after all ran, so the caller does not mark the group deprecated while a clear is outstanding.
 */
export async function clearDeprecatedGroupState(
  account: string, groupId: string, ports: DeprecatedStatePorts = defaultStatePorts,
): Promise<void> {
  const tasks: Array<() => Promise<void>> = [
    () => ports.clearSponsorDirectInvites(groupId, account),
    () => ports.clearInviteContexts(groupId, account),
    () => ports.clearLinkAdmissionState(groupId, account),
    () => ports.clearJoinRequests(groupId, account),
    () => ports.clearInviteLinks(groupId, account),
  ];
  let shared: boolean;
  try {
    shared = await ports.hasOtherOwner(groupId, account);
  } catch (error) {
    // Fail closed for the shared stores: an unknown ownership never clears another account's data.
    shared = true;
    tasks.push(() => Promise.reject(error));
  }
  if (!shared) {
    tasks.push(
      () => ports.clearPendingDirectInvites(groupId, account),
      () => ports.clearLegacyJoinRequests?.(groupId) ?? Promise.resolve(),
      () => ports.clearLegacyInviteLinks?.(groupId) ?? Promise.resolve(),
    );
  }
  const results = await Promise.allSettled(tasks.map((task) => Promise.resolve().then(task)));
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason);
  if (errors.length) throw new AggregateError(errors, `Failed to clear library-dependent state of group ${groupId}`);
}
