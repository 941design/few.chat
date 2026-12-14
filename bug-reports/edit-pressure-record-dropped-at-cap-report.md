# Edit/reaction pressure record is discarded at capacity instead of rolling forward

Source: code review of 5a4528f..HEAD (2026-12-13), bug 7 of 15.

## Description
`app/src/lib/messageEdits/pendingQueue.ts` keeps a "pressure record" (up to
`PRESSURE_EVENT_CAP` = 512 queue events, 24 h deadline) so a later group withdrawal can recover
edits/deletes displaced from the shared 256-entry pending queue (commit 6eac7b2).
`pressureAfterOffer` rolls the record forward at capacity (restarts it from a snapshot of the
live queue). But `recordRelease` (~line 100) and `recordDirect` (~line 111) instead
`set(PRESSURE_KEY, null)` when the record reaches the cap. While a record is live, the
`groupCarrier` bypass makes `recordRelease` log a release for every arriving group message
that carries an id (it skips the "is this target represented" check), so ~500 ordinary group
messages within 24 h fill the record and it is deleted.

## Reproduction
1. Cause a group-thread collision/overflow so a pressure record starts.
2. Receive ~512 ordinary group messages within 24 h (each logs a release via groupCarrier).
3. The record is set to null. A subsequent withdrawal that displaced an edit can no longer
   recover it (falls back to the lossy pre-6eac7b2 behaviour).

## Expected
As `docs/behavior/message-editing-and-deletion.md` §6 states: "This record rolls forward at
capacity" — on every append path, not only on offers. Recovery evidence for still-pending
entries survives ordinary traffic.

## Actual
Release/direct paths discard the whole record at capacity.

## Impact
Graceful degradation (no corruption), but the recovery the feature promises is silently lost
in busy groups; doc and code disagree.
