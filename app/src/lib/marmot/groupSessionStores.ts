import { clearTabTexts } from './send/tabText';
import { createStore, del } from 'idb-keyval';
import { bareRowBelongsTo, clearAllGroupData as clearGroupMetadata, clearMemberProfiles, deleteGroup, loadAllGroups } from './groupStorage';
import { clearUnreadGroup, clearJoinRequestGroup, clearInviteExpiries } from '../unreadStore';
import { clearProfileRequestMemos } from './profileRequestStorage';
import { clearPendingDirectInvitesForGroup, clearSponsorPendingDirectInvites } from './pendingDirectInviteStorage';
import { clearAllGroupMessages, clearMessages } from './chatPersistence';
import { clearAllGroupPollData, clearPollData } from './pollPersistence';
import { clearAllGroupMedia, clearGroupMedia } from './mediaPersistence';
import { clearAllGroupHistory } from './history';
import { clearAccountPendingJoinRequests, clearLegacyPendingJoinRequests, clearLegacyPendingJoinRequestsForGroup } from './joinRequestStorage';
import { clearAllOutboundJoinRequests } from './outboundJoinRequests';
import { clearAccountInviteLinks, clearOwnerlessInviteLinks } from './inviteLinkStorage';
import { clearAllLinkAdmissionState, clearLinkAdmissionStateForAccount, clearLinkAdmissionStateForGroup } from './linkAdmission/admissionStateWipe';
import { clearAllGroupReactions, clearReactionsForGroup, purgeHeldReactionsForGroup } from '../reactions/api';
import { clearGroupMessageEditsState, clearMessageEditsStateForThread } from '../messageEdits/api';
import { forgetAccountTexts } from './send/interruptedText';

/** Call only after the account's history backend and group writers are disposed. */
export async function clearAllGroupData(pubkey: string): Promise<void> {
  if (typeof pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(pubkey)) throw new TypeError('clearAllGroupData: invalid pubkey');
  const account = pubkey.toLowerCase();
  forgetAccountTexts(account);
  await clearTabTexts(account);
  const overlay = await loadAllGroups();
  // An unclaimed legacy row that does not belong to this account is another local account's group (AC-DEP-2/13):
  // the wholesale clear would destroy it, and an owned row sharing its id must not clear its id-keyed history.
  const foreignBareRows = overlay.filter((group) => group && !group.accountPubkey && !bareRowBelongsTo(group, account));
  const otherGroupIds = new Set([
    ...overlay.filter((group) => group?.accountPubkey && group.accountPubkey !== account).map(({ id }) => id),
    ...foreignBareRows.map(({ id }) => id),
  ]);
  const foreignBare = foreignBareRows.length > 0;
  if (otherGroupIds.size > 0 || foreignBare) {
    await clearSponsorPendingDirectInvites(account);
    // Only this account's rows and the pre-adoption rows naming it belong to this cleanup.
    // Keep their overlay until all group stores clear so an interrupted wipe can retry.
    for (const { id } of overlay.filter((group) => group && (group.accountPubkey ? group.accountPubkey === account : bareRowBelongsTo(group, account)))) {
      if (otherGroupIds.has(id)) {
        await deleteGroup(id, account);
        continue;
      }
      await settleClears([
        () => clearMemberProfiles(id),
        () => clearProfileRequestMemos(id),
        () => clearPendingDirectInvitesForGroup(id, account),
        () => clearMessages(id),
        () => clearPollData(id),
        () => clearGroupMedia(id),
        () => clearLegacyPendingJoinRequestsForGroup(id),
        () => clearOwnerlessInviteLinks(id),
        () => clearLinkAdmissionStateForGroup(account, id),
        () => clearReactionsForGroup(id),
        () => purgeHeldReactionsForGroup(id),
        () => clearMessageEditsStateForThread(id),
        () => clearUnreadGroup(id),
        () => clearJoinRequestGroup(id),
        () => clearInviteExpiries(id),
      ]);
      await deleteGroup(id, account);
    }
    await settleClears([
      () => clearAllGroupHistory(account),
      () => clearAccountPendingJoinRequests(account),
      () => clearAccountInviteLinks(account),
      () => clearAllOutboundJoinRequests(account),
      () => clearLinkAdmissionStateForAccount(account),
      () => del(account, createStore('few-invite-contexts', 'contexts')),
    ]);
    return;
  }
  await settleClears([
    () => clearGroupMetadata(account),
    () => clearAllGroupMessages(),
    () => clearAllGroupPollData(),
    () => clearAllGroupMedia(),
    () => clearAllGroupHistory(account),
    () => clearAccountPendingJoinRequests(account),
    () => clearLegacyPendingJoinRequests(),
    () => clearAllOutboundJoinRequests(account, true),
    () => clearAccountInviteLinks(account),
    () => clearOwnerlessInviteLinks(),
    () => clearAllLinkAdmissionState(),
    () => clearAllGroupReactions(),
    () => clearGroupMessageEditsState(),
    () => del(account, createStore('few-invite-contexts', 'contexts')),
  ]);
}

async function settleClears(tasks: readonly (() => unknown)[]): Promise<void> {
  const results = await Promise.allSettled(tasks.map((task) => Promise.resolve().then(task)));
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (errors.length) throw new AggregateError(errors.map((result) => result.reason), 'Failed to clear group data');
}
