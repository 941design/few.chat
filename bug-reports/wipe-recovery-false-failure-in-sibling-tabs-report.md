# Sibling tabs show "Device wipe incomplete" while the wipe is still running

Source: code review of 5a4528f..HEAD (2026-12-13), bug 6 of 15.

## Description
When tab A starts a device wipe it writes `DEVICE_WIPE_KEY`. Sibling tab B's
`DeviceWipeGate` (`app/src/components/DeviceWipeGate.tsx` ~31-36) sees the storage event,
reloads, and — because the marker exists — renders `WipeRecovery`, whose initial status
`pending` shows `copy.wipeRecoveryMessage` ("Some Few data may still be on this device.
Finish clearing it…") with a "Finish device wipe" button, while tab A is still wiping
normally under the device-wipe lock (`app/src/lib/deviceWipeLock.ts`).

## Reproduction
1. Open Few in two tabs.
2. In tab A: Settings → wipe device.
3. Tab B reloads into the "Device wipe incomplete" recovery screen during A's wipe.

## Expected
While another tab holds the device-wipe lock, tab B shows a neutral "wipe in progress" state
(no failure message, no retry button). It shows the incomplete/recovery screen only when no
tab holds the lock (a genuinely interrupted wipe). When A finishes (marker removed), B reloads
as today.

## Actual
B shows a false failure message. Clicking the button is harmless (it waits behind the lock,
finds no checkpoint, reloads), but the user is told the wipe failed.

## Impact
Misleading UI during a destructive operation.
