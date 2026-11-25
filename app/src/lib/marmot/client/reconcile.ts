/** The overlay-row slice reconciliation reads. */
interface ReconcileRow {
  id: string;
  /** Absent on a legacy (pre-adoption) row. */
  accountPubkey?: string;
  deprecated?: unknown;
}

interface ReconcileOverlayGroupsOptions {
  /** Rechecked before every revival and purge, including after asynchronous work. */
  hasLease: () => boolean;
  /** The account whose rows are reconciled (lowercase hex). */
  owner: string;
  /** Full overlay rows: owned, other accounts' and legacy ones. Only the owner's non-deprecated rows can be purged. */
  overlayGroups: readonly ReconcileRow[];
  listedGroups: readonly { id: string }[];
  purger: { purgeLocalGroup(id: string): Promise<void> };
  /** Revives a deprecated row whose group the library lists again (AC-STATE-4); runs under the group's lock. */
  revive: (id: string) => Promise<void>;
}

/**
 * Reconciles the overlay with the library's group list before history delivery is enabled:
 * - legacy rows (no `accountPubkey`) and other accounts' rows are never touched (AC-DEP-2, AC-DEP-13);
 * - a deprecated row whose id is listed is revived, never purged (AC-STATE-4);
 * - a deprecated row that is not listed is kept with its history (AC-DEP-7);
 * - only a non-deprecated row of the owner absent from the list is purged (AC-DEP-3).
 */
export async function reconcileOverlayGroups(options: ReconcileOverlayGroupsOptions): Promise<void> {
  if (!options.hasLease()) return;
  const owner = options.owner.toLowerCase();
  const listed = new Set(options.listedGroups.map((group) => group.id));
  const owned = options.overlayGroups.filter((row) => row.accountPubkey?.toLowerCase() === owner);
  const revived = [...new Set(owned.filter((row) => row.deprecated && listed.has(row.id)).map((row) => row.id))];
  const stale = [...new Set(owned.filter((row) => !row.deprecated && !listed.has(row.id)).map((row) => row.id))];
  for (const id of revived) {
    if (!options.hasLease()) return;
    await options.revive(id);
  }
  for (const id of stale) {
    if (!options.hasLease()) return;
    await options.purger.purgeLocalGroup(id);
  }
}
