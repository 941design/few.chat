# Backup dirty mark is dropped during an identity replace / restore

Source: code review of 5a4528f..HEAD (2026-12-13), bug 5 of 15.

## Description
`markBackupDirty` in `app/src/context/BackupContext.tsx` (~line 150) now starts with
`if (activeOwner && !currentLocalAccount(activeOwner)) return;` — the mark is discarded
instead of persisted (before the range, `writeDirtyMark` always ran). Two consequences:

1. Between `detachBackupForReplace` (app/src/lib/backup/suspension.ts, called from
   `replaceIdentity` in app/src/context/NostrIdentityContext.tsx ~441) and the new scheduler
   activating, `activeOwner` still names the old account while local credentials already
   belong to the new one, so any mark in that window is silently lost.
2. The restore flow saves the recovered nickname/profile before `replaceIdentity`, so that
   mark is tagged with the OLD owner; `readDirtyMark(newOwner)` ignores it.

## Reproduction
Restore an account from its recovery phrase; on the restore prompt press "Skip" (keep local
state). `resumeAfterRestore` finds no dirty mark for the new key, so nothing is published
until the next unrelated change or page-hide.

## Expected
A backup-relevant change made during or just before an identity replace is attributed to
the identity that will own the state, and is published once the new scheduler activates.
A mark for an account that is genuinely no longer local (wiped / signed out) is still not
published under the wrong key (that is what the guard was added for — keep that property).

## Actual
The mark is discarded or tagged to the old owner; backup is delayed until an unrelated
trigger (bounded only by the page-hide flush).

## Impact
Delayed backup after restore/replace; potential data loss if the device is lost before the
next trigger.
