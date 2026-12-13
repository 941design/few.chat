# Backup status claims "Changes are waiting" after every tab switch

Source: code review of 5a4528f..HEAD (2026-12-13), bug 4 of 15.

## Description
`app/src/context/BackupContext.tsx` (~line 256) registers a `visibilitychange` listener that
calls `markBackupDirty(true)` whenever the page becomes hidden (unless the phase is
`exhausted`). `markBackupDirty` always writes a fresh dirty token, even when nothing changed
since the last accepted backup. Commit 86cf12e added the user-visible `RelayBackupStatus`
(settings), which derives its phase from the dirty mark — so after any tab switch it shows
"Changes are waiting for relay confirmation" although there are no unsaved changes, and a
redundant publish is scheduled.

## Reproduction
1. Sign in; let a backup publish succeed (status "saved"/accepted).
2. Switch to another browser tab and back (page hidden → visible), making no changes.
3. Open Settings → backup status reads "Changes are waiting for relay confirmation".

## Expected
Hiding the page flushes an *existing* pending change immediately (the purpose of the listener:
don't lose a debounced backup when the tab goes away), but does not invent a change. With no
pending dirty mark, status stays "saved" and nothing is re-published.

## Actual
Every hide creates a new dirty token → status "pending" + a redundant publish.

## Impact
Misleading status (the new feature's whole purpose is honest status); extra relay publishes.
