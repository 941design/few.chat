/** deprecation module: deprecate legacy and incompatible groups instead of purging them. */
export { claimLegacyGroups, type ClaimSessionPort } from './claimLegacyGroups';
export { deprecateAccountRows } from './deprecateAccountRows';
export {
  claimLegacyOnce,
  claimOwnerOf,
  accountOwnerOf,
  claimPortOf,
  claimThenReconcile,
  listOwnerOf,
  listStoredGroupsWithoutClient,
} from './startup';
export { createIncompatibleWipePlan } from './incompatibleWipePlan';
export { isEligibleRecreator } from './eligibleRecreator';
export { deleteDeprecatedGroup, DeprecatedDeleteRefusedError } from './deleteDeprecatedGroup';
export { retireDeprecatedCounters } from './retireCounters';
