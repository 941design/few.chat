/**
 * The ONE predicate for "this overlay row is a deprecated group" (overlay-state). Dependency-free so the
 * pure modules (`walledGarden`, the sender) can use it without pulling in storage. `groupStorage` re-exports it.
 */

/** Whether the row is a deprecated group (read-only history, no live actions). */
export function isDeprecated(row: { deprecated?: unknown } | undefined | null): boolean {
  return !!row?.deprecated;
}

/** The rows that are not deprecated: what every live feature (contacts, DM gates, calls, invites) may consume. */
export function activeGroups<T extends { deprecated?: unknown }>(rows: readonly T[]): T[] {
  return rows.filter((row) => !isDeprecated(row));
}
