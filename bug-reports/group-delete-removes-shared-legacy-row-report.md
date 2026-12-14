# Deleting a group for one local account removes the shared legacy row other local accounts use

Source: code review of 5a4528f..HEAD (2026-12-13), bug 15 of 15.

## Description
Legacy group metadata rows are stored under the bare group id (no `accountPubkey`). An unclaimed
bare row "belongs to" every account listed in its `memberPubkeys` (`bareRowBelongsTo`,
`app/src/lib/marmot/groupStorage.ts:94`). `deleteGroup(id, owner)` (~395) and
`deleteDeprecatedOverlay(id, owner, …)` (~402) delete that shared bare row whenever it belongs to
`owner` — even when another LOCAL account on the same device is also a member and still reads the
group through that same bare row (it has no owner-scoped row of its own yet).

## Reproduction
1. Accounts A and B on one device are both members of group G, whose metadata is still a legacy
   bare row (memberPubkeys contains A and B), neither has claimed an owner-scoped row.
2. A leaves / deletes G (or deletes the deprecated G) → bare row removed.
3. B becomes active: G is gone from B's list (and B's history/purge logic may treat it as unknown).

## Expected
Removing a group for A affects only A: B keeps G. E.g. before deleting a bare row that another
local account could still read, give that account its own owner-scoped copy (precedent: bug 9 /
commit 6ede2c2 for ownerless invite links), or keep the bare row and write only A's
deleted/tombstone marker so A no longer sees it. `hasOtherGroupOwner` exists for a related purge
decision — reuse its notion of "other owner" where it fits.

## Actual
First account to delete removes the group for every local account that relied on the bare row.

## Impact
Multi-account devices on legacy data: a group silently disappears for another account.
