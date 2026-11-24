import type { DeclineMarkerStore, ExactDeclineMarkerStore, PendingDirectInviteMarker } from '../pendingDirectInviteStorage';
import type { CommitOpGroup, GroupOpQueue } from '../send';

export type PendingInviteSelection = Pick<PendingDirectInviteMarker, 'inviteeRef' | 'candidateId' | 'operationRef'>;

export async function cancelInvitation(
  queue: Pick<GroupOpQueue, 'runCommit'>,
  group: { removeMember(account: string): Promise<void> } & CommitOpGroup<'removeMember'>,
  invitation: PendingInviteSelection & { account: string },
  markers: Pick<DeclineMarkerStore, 'get' | 'clearIfRef'> & Partial<Pick<ExactDeclineMarkerStore, 'retireCandidateMarker'>>,
  refresh: (groupId: string) => void,
  isCurrent?: (marker: PendingDirectInviteMarker) => Promise<boolean>,
): Promise<boolean> {
  const { account, inviteeRef, operationRef, candidateId } = invitation;
  const groupId = group.id;
  let removed = false;

  try {
    await queue.runCommit(group, async () => {
      const current = await markers.get(groupId, account);
      if (current?.inviteeRef !== inviteeRef || current.declined || current.viaJoinRequest || current.issuanceUnavailable) return;
      if (current.operationRef !== operationRef || current.candidateId !== candidateId) return;
      if (candidateId && !markers.retireCandidateMarker) return;
      if (isCurrent && !await isCurrent(current)) return;
      if (isCurrent && operationRef) {
        const latest = await markers.get(groupId, account);
        if (!latest || latest.operationRef !== operationRef || latest.candidateId !== candidateId ||
            latest.inviteeRef !== inviteeRef || latest.issuanceUnavailable || latest.declined || latest.viaJoinRequest) return;
      }
      await group.removeMember(account);
      removed = true;
      if (candidateId) await markers.retireCandidateMarker?.({ groupId, recipient: account, inviteeRef, candidateId });
      else await markers.clearIfRef(groupId, account, inviteeRef);
    });
  } catch (error) {
    if (removed) refresh(groupId);
    throw error;
  }
  refresh(groupId);
  return removed;
}
