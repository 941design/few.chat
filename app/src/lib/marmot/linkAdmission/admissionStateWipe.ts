/**
 * Wipe fan-out for the account-scoped admission stores: `few-link-tombstones`, `few-admin-parking` (tombstones-parking) and
 * `few-link-key-seen` (link-key-receive), plus the joined-via-request markers kept in `few-outbound-join-requests` (requester auto-accept). Every wipe site calls ONE of these instead of naming the stores, so a future third store is
 * added here once:
 *   - `clearLinkAdmissionStateForGroup`: group leave / purge (`purgeLocalGroup` port) and the per-group wipe loop;
 *   - `clearLinkAdmissionStateForAccount`: the multi-account full wipe (other local accounts keep their rows);
 *   - `clearAllLinkAdmissionState`: `clearAccountScopedIdbData` (account reset / switch).
 * Each clears both stores even when one fails, then rejects with an `AggregateError` so the caller keeps its retry key.
 */
import { clearJoinedGroupMarkers, deleteJoinedGroupMarker } from '../outboundJoinRequests';
import { clearAllLinkKeySeen, clearLinkKeySeenForAccount, clearLinkKeySeenForGroup } from './linkKeySeenIdbPort';
import { clearAllParked, clearParkedForAccount, clearParkedForGroup } from './parkingIdbPort';
import { clearAllTombstones, clearTombstonesForAccount, clearTombstonesForGroup } from './tombstoneIdbPort';

async function settle(tasks: ReadonlyArray<() => Promise<void>>): Promise<void> {
  const results = await Promise.allSettled(tasks.map((task) => task()));
  const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => r.reason);
  if (errors.length > 0) throw new AggregateError(errors, 'Failed to clear link-admission state');
}

export function clearLinkAdmissionStateForGroup(account: string, groupId: string): Promise<void> {
  return settle([() => clearTombstonesForGroup(account, groupId), () => clearParkedForGroup(account, groupId), () => clearLinkKeySeenForGroup(account, groupId), () => deleteJoinedGroupMarker(account, groupId)]);
}

export function clearLinkAdmissionStateForAccount(account: string): Promise<void> {
  return settle([() => clearTombstonesForAccount(account), () => clearParkedForAccount(account), () => clearLinkKeySeenForAccount(account), () => clearJoinedGroupMarkers(account)]);
}

export function clearAllLinkAdmissionState(): Promise<void> {
  return settle([() => clearAllTombstones(), () => clearAllParked(), () => clearAllLinkKeySeen(), () => clearJoinedGroupMarkers()]);
}
