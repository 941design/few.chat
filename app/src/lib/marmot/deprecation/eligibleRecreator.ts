/**
 * Eligible recreator (AC-REC-1, AC-VIEW-3): for a deprecated group with a non-empty `adminPubkeys`, an account
 * whose pubkey is in it; for one without (admins unknown), any account whose pubkey is in `memberPubkeys`.
 * The ONE rule: the deprecated-group notice (S4), the Recreate action and the successor link (S5) all use it.
 * Pure; comparison is case-insensitive.
 */
import type { Group } from '@/src/types';

export function isEligibleRecreator(
  group: Pick<Group, 'adminPubkeys' | 'memberPubkeys'>,
  account: string | null | undefined,
): boolean {
  if (!account) return false;
  const own = account.toLowerCase();
  const contains = (list: readonly unknown[] | undefined) =>
    Array.isArray(list) && list.some((key) => typeof key === 'string' && key.toLowerCase() === own);
  return Array.isArray(group.adminPubkeys) && group.adminPubkeys.length > 0
    ? contains(group.adminPubkeys)
    : contains(group.memberPubkeys);
}
