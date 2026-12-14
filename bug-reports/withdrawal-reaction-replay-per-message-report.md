# Withdrawing N group messages runs N group-wide reaction replays

Source: code review of 5a4528f..HEAD (2026-12-13), bug 8 of 15. Performance defect (unmeasured).

## Description
In `app/src/lib/marmot/handlers/chatHandler.ts` (retract of a non-own plain kind-9 message,
~lines 645-665), commit 6eac7b2 made `recomputeBaseReactions` run for every withdrawn row,
including when the base is retained (`retainedBase`). `recomputeBaseReactions` passes every
kind-7 and kind-9 history row of the group to `deps.recomputeMessageReactions` →
`replaySharedReactions` (app/src/lib/reactions/api.ts), which does a `loadMessages`, a
read-modify-write of the held reaction queue and a JSON.stringify of all reaction rows.
Plain kind-9 retracts have no `retractKey` (`chatHandler.ts` ~597 keys only edit-marker
rumors), so the dispatcher (`groupRumorDispatch.ts` ~136-165) runs the retract once per row.
Withdrawing a batch of N messages therefore performs N group-wide replays over a history that
is never pruned.

## Reproduction
Withdraw a batch of N plain group messages (e.g. a member-removal/withdrawal batch) in a group
with a long reaction history; count `recomputeMessageReactions` / reaction-replay invocations:
N, each O(group history).

## Expected
A withdrawal batch replays shared reactions once (covering every withdrawn target), as the
reaction handler already does for reaction-only batches (`reactions:${groupId}:batch` key in
reactionHandler.ts ~102-110). Results are identical to today's per-row replays.

## Actual
O(N × history) work per batch; in large groups a rewind may exceed per-row settle bounds and
trigger repeated leftover retries (inference, unmeasured).

## Impact
Slow withdrawals / sweeps in large groups; potential retry churn.
