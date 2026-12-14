# Ownerless legacy invite links are claimed by only the first local admin account

Source: code review of 5a4528f..HEAD (2026-12-13), bug 9 of 15.

## Description
Commit ca6395e scoped replicated invite links to the receiving account.
`claimOwnerlessInviteLinks` (`app/src/lib/marmot/inviteLinkStorage.ts` ~138, called from
`app/src/lib/marmot/groupSessionMembership.ts` ~445 after verifying the account actively
administers the group) stamps `ownerPubkey = account` onto the shared legacy, nonce-keyed row.
From then on `getInviteLink`, `loadInviteLinks` and the link-key listener for any OTHER local
account skip it (`belongsTo` fails). Before the change, ownerless records were accepted by
every account.

## Reproduction
1. Accounts A and B on one device both administer group G, which has an invite link created
   before owner fields existed (ownerless row).
2. A becomes active and syncs G first → the row is stamped `ownerPubkey = A`.
3. B becomes active: B's Manage-links list lacks the link and join requests via that link are
   rejected for B as `unknown-link`.

## Expected
Each local account that is verified to administer the group keeps access to the legacy link
(as before scoping), e.g. by giving each verified admin account its own account-scoped copy
(`[account, nonce]` key) instead of stamping one owner onto the shared row; the shared
ownerless row stays until the last-owner cleanup (`clearOwnerlessInviteLinks`) removes it.

## Actual
First claimant wins; other local admin accounts lose the link.

## Impact
Narrow (oldest data generation, multi-account devices, links likely expired), but it is a
data-visibility regression introduced by the scoping change.
