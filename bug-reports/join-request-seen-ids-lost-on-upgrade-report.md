# Legacy join-request seen IDs are not carried into account-scoped storage

Source: code review of 5a4528f..HEAD (2026-12-13), bug 2 of 15.

## Description
Commit 4fd5aad scoped pending join requests and their "seen rumor" replay memory to the
receiving account. `hasSeenJoinRequestRumor(account, rumorId)`
(`app/src/lib/marmot/joinRequestStorage.ts` ~line 152) reads only the account-scoped key
`[account, rumorId]`. The old plain-string seen keys in the `few-join-request-seen` store are
never migrated; `claimLegacyPendingJoinRequests` (~line 102) moves pending rows but not seen
IDs. Old seen keys are only deleted by the last-owner wipe (`clearLegacyPendingJoinRequests`).

## Reproduction
1. Before the upgrade, an admin receives a join request; its rumor id is marked seen. The
   request expires/is consumed and its pending row is pruned; the seen mark remains (legacy key).
2. Upgrade. The library redelivers that rumor (reload, crash, evicted library seen entry).
3. The handler's seen check (`hasSeenJoinRequestRumor`) misses, the link is still live, the
   requester is not a member, and no tombstone matches (or it was evicted by the cap).

## Expected
A rumor the device already processed before the upgrade is still recognised as seen for the
admin account that processed it.

## Actual
It is re-stored as a fresh pending join request (new receivedAt) and rings the badge again.

## Impact
Narrow: approved requesters are blocked by the member check and denied ones by tombstones
while they last. Spurious resurrected join requests for expired/handled requests.
