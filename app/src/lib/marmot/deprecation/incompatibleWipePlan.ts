/**
 * The composition's `IncompatibleWipePlan` (seam owned by `client/wipe.ts`): claim the account's legacy rows,
 * then deprecate the account's own rows.
 *
 * The claim is best-effort and NON-blocking. `claimLegacyGroups` rejects when any single bare row fails, but
 * bare rows are never purged and the next claim retries them (as `claimThenReconcile` does), so a claim failure
 * must not abort the wipe: before the library wipe it would burn the page's single attempt, and in the resume
 * path (`beforeClientConstruction`) it would block client construction after the library store was already wiped.
 * Only a `deprecate` failure rejects, which is what keeps the library store from being wiped under live rows.
 */
import type { IncompatibleWipePlan } from '../client';

export function createIncompatibleWipePlan(deps: {
  claim(owner: string): Promise<unknown>;
  deprecate(owner: string): Promise<void>;
  warn?: (message: string, error: unknown) => void;
}): IncompatibleWipePlan {
  const warn = deps.warn ?? ((message, error) => console.warn(message, error));
  return {
    async deprecateAccount(owner) {
      try {
        await deps.claim(owner);
      } catch (error) {
        warn('[marmot] legacy claim failed during incompatible wipe; continuing', error);
      }
      await deps.deprecate(owner);
    },
  };
}
