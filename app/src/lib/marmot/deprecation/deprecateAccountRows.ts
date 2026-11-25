/**
 * deprecateAccountRows (seam `IncompatibleWipePlan`, consumed by the incompatible-wipe path):
 * marks every overlay row the account owns as a deprecated group with `reason`, instead of
 * deleting anything. Idempotent and monotonic: an already deprecated row keeps its first
 * `reason` and `at`; rows of other accounts and ownerless rows are not touched; group
 * history is not touched; it never calls `clearAllGroupData` and publishes nothing.
 *
 * Library-dependent state (pending direct invites, join requests, invite links, held invite
 * contexts) of each newly deprecated row is cleared first (AC-DEP-8), so a stop between the
 * clear and the mark is repaired by the next run.
 */
import { deprecateStoredGroup, isDeprecated, loadAllGroups } from '../groupStorage';
import { clearDeprecatedGroupState, type DeprecatedStatePorts } from './clearDeprecatedState';
import { serialByKey } from './serial';

interface DeprecateDeps {
  statePorts?: DeprecatedStatePorts;
  now?: () => number;
}

// PRECONDITION: no live session of `account` should be running (or the caller must hold the session's
// per-group lock per id): this writer serialises on `serial.ts`, NOT on the session `withGroupLock`.
// The incompatible wipe (`client/wipe.ts`, `IncompatibleWipePlan`) runs inside the client teardown's
// `beforeStoresClose` (session dispose has been attempted, though a rejecting dispose does not stop the wipe)
// or in `beforeClientConstruction` (before the session exists), under the account's library lease. A late
// session overlay write is refused by the session's `disposed` flag (`assertLease`); `MarmotContext` disposes the
// membership even when an earlier dispose step rejects. A non-live overlay write also preserves `deprecated`
// (`carryOver` / `PRESERVED_FIELDS`), but a live sync (`saveGroup({live:true})`) would revive it.
export async function deprecateAccountRows(
  account: string, reason: 'legacy' | 'incompatible', deps: DeprecateDeps = {},
): Promise<void> {
  if (typeof account !== 'string' || !/^[0-9a-f]{64}$/i.test(account)) throw new TypeError('deprecateAccountRows: invalid account');
  const owner = account.toLowerCase();
  const at = (deps.now ?? Date.now)();
  const ids = [...new Set((await loadAllGroups())
    .filter((row) => row.accountPubkey?.toLowerCase() === owner && !isDeprecated(row)).map((row) => row.id))];
  const failures: unknown[] = [];
  await Promise.all(ids.map((id) => serialByKey(`${owner}:${id}`, async () => {
    try {
      await clearDeprecatedGroupState(owner, id, deps.statePorts);
      await deprecateStoredGroup(id, owner, reason, at);
    } catch (error) {
      failures.push(error);
    }
  })));
  if (failures.length) throw new AggregateError(failures, `deprecateAccountRows: ${failures.length} row(s) could not be deprecated`);
}
