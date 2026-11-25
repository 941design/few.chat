/**
 * Successor linking (AC-REC-7, AC-REC-8).
 *
 * A held invite context may name, in `legacyGroupId`, a deprecated group the inviting group recreates. The field is
 * untrusted. It links (records `successor: { groupId, inviter }` on the device's deprecated row) only when
 *   - the context is matched to a PENDING invitation (so the link shows before the invitation is accepted), or the
 *     invited group is already joined on this device and the sender is one of ITS ADMINS (the recreator is the new
 *     group's admin; a context that arrived after an accept or an auto-accept), AND
 *   - the device holds that group as a DEPRECATED row of this account AND the sender is an eligible recreator of it
 *     (`isEligibleRecreator`, the one rule; evaluated inside the storage transaction).
 * Everything else is ignored silently: no link, no error, the invitation untouched (malformed id: already dropped by
 * the parser; id naming no row; live or revived group; non-eligible inviter). A link never removes "Recreate group"
 * (the view offers "Recreate anyway" next to a link that resolves).
 * Per deprecated group only the newest context (highest `seq`) that is accepted is written: a refused newer context
 * does not hide an older eligible one, and a link that is already stored is not rewritten.
 *
 * A stored link is never removed here: one that no longer resolves (declined, expired or blocked invitation, a group
 * gone) is inert, because the view derives link and offer from what exists on the device, and a newer eligible
 * link replaces it. Only a revival removes it (`reviveStoredGroup`).
 *
 * Pure: storage is a port.
 */
import type { Group } from '@/src/types';
import type { SuccessorLinkResult } from '../groupStorage';
import { isEligibleRecreator } from '../deprecation/eligibleRecreator';

interface HeldContext {
  groupId: string;
  sender: string;
  matched: boolean;
  /** Insertion order of the held store: higher is newer. */
  seq: number;
  legacyGroupId?: string;
}

interface LinkSuccessorsDeps {
  /** Writes the link when the stored row is deprecated and `accept(row)` holds. */
  link: (legacyGroupId: string, successor: { groupId: string; inviter: string }, accept: (row: Group) => boolean) => Promise<SuccessorLinkResult>;
  /** The invited group is already joined on this device (a live overlay row) and `sender` is one of its admins. */
  isJoinedWithAdmin: (groupId: string, sender: string) => Promise<boolean>;
  onError?: (error: unknown) => void;
}

/** Links what qualifies; resolves how many rows changed. One failing write never stops the others. */
export async function linkSuccessors(contexts: readonly HeldContext[], deps: LinkSuccessorsDeps): Promise<number> {
  const byLegacy = new Map<string, HeldContext[]>();
  for (const context of contexts) {
    if (!context.legacyGroupId || context.legacyGroupId === context.groupId) continue;
    byLegacy.set(context.legacyGroupId, [...(byLegacy.get(context.legacyGroupId) ?? []), context]);
  }
  let changed = 0;
  for (const [legacyGroupId, candidates] of byLegacy) {
    for (const context of [...candidates].sort((a, b) => b.seq - a.seq)) {
      const inviter = context.sender.toLowerCase();
      try {
        if (!context.matched && !(await deps.isJoinedWithAdmin(context.groupId, inviter))) continue;
        const result = await deps.link(legacyGroupId, { groupId: context.groupId, inviter }, (row) => isEligibleRecreator(row, inviter));
        if (result === 'linked') changed++;
        if (result !== 'refused') break;
      } catch (error) {
        deps.onError?.(error);
        break;
      }
    }
  }
  return changed;
}
