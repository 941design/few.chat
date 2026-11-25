/**
 * Action-layer refusal for deprecated groups (AC-VIEW-2). A deprecated group is read-only history:
 * every action that would write to it or publish into it refuses with this typed error at the function
 * boundary, next to the `fenced` checks. The refusal is never a silent no-op and never a success.
 *
 * Pure and dependency-free. Callers inject the predicate (`isGroupDeprecated`); a missing predicate means
 * "no deprecation knowledge" and refuses nothing, so the composition root always injects it.
 */

export type DeprecatedGroupPredicate = (groupId: string) => boolean;

/** Thrown by every guarded action for a deprecated group. */
export class GroupDeprecatedError extends Error {
  readonly code = 'group-deprecated' as const;
  readonly groupId: string;
  constructor(groupId: string) {
    super(`Group ${groupId} is deprecated and read-only`);
    this.name = 'GroupDeprecatedError';
    this.groupId = groupId;
  }
}

/** Throws `GroupDeprecatedError` when the predicate says the group is deprecated. */
export function assertGroupNotDeprecated(groupId: string, isGroupDeprecated: DeprecatedGroupPredicate | undefined): void {
  if (isGroupDeprecated?.(groupId)) throw new GroupDeprecatedError(groupId);
}
