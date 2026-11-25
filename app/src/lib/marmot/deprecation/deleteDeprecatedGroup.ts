/**
 * deleteDeprecatedGroup (AC-VIEW-4, AC-VIEW-7): the user's local-only deletion of a deprecated group.
 *
 * It is the session's local purge (`purgeLocalGroup`: history, member profiles, media, unread, invite state, then
 * the overlay row last) driven for a group the library no longer holds, so it reuses the purger's clear ports and
 * its `hasOtherOwner` protection: group-id keyed history another local account's row still uses is kept. Nothing
 * here publishes: a deprecated group has no live handle and the purge sends nothing.
 *
 * Refuses (typed errors, nothing touched) when the lease is not held, when the stored row is not a deprecated row
 * of the account (a live or revived group must never be deleted through this path) and when none exists.
 */
import type { Group } from '@/src/types';
import { isDeprecated } from '../deprecatedRow';

export class DeprecatedDeleteRefusedError extends Error {
  readonly code: 'not-deprecated' | 'not-found' | 'live-handle';
  readonly groupId: string;
  constructor(groupId: string, code: 'not-deprecated' | 'not-found' | 'live-handle') {
    super(`Cannot delete group ${groupId}: ${code === 'not-found' ? 'no such group' : code === 'live-handle' ? 'the library holds it again' : 'it is not deprecated'}`);
    this.name = 'DeprecatedDeleteRefusedError';
    this.code = code;
    this.groupId = groupId;
  }
}

interface DeleteDeprecatedGroupDeps {
  groupId: string;
  /** Throws when this tab does not hold the account lease (the session's `assertLease`). */
  assertLease: () => void;
  /** The account's overlay row of the group. */
  loadRow: (groupId: string) => Promise<Pick<Group, 'deprecated'> | undefined>;
  /** Whether the library holds the group (a revival or accept since the row was shown). */
  hasLiveHandle: (groupId: string) => Promise<boolean>;
  /**
   * The session purger (`purgeLocalGroup`). `precondition` must run at the head of its locked run and a rejection
   * must refuse the purge; a `PurgeError` rejection means a step failed (the overlay row is then kept).
   */
  purge: (groupId: string, precondition: () => Promise<void>) => Promise<void>;
}

/**
 * The checks run INSIDE the purger's group lock (the lock revival and accept take), so a revival between the
 * check and the purge cannot be raced: a row that is no longer deprecated, or a group the library holds again,
 * refuses the delete (the caller must not report success).
 */
export async function deleteDeprecatedGroup(deps: DeleteDeprecatedGroupDeps): Promise<void> {
  deps.assertLease();
  await deps.purge(deps.groupId, async () => {
    deps.assertLease();
    const row = await deps.loadRow(deps.groupId);
    deps.assertLease();
    if (!row) throw new DeprecatedDeleteRefusedError(deps.groupId, 'not-found');
    if (!isDeprecated(row)) throw new DeprecatedDeleteRefusedError(deps.groupId, 'not-deprecated');
    if (await deps.hasLiveHandle(deps.groupId)) throw new DeprecatedDeleteRefusedError(deps.groupId, 'live-handle');
    deps.assertLease();
  });
}
