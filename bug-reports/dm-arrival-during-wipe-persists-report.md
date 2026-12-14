# A DM arriving while the device wipe runs is persisted after the wipe cleared it

Source: code review of 5a4528f..HEAD (2026-12-13), bug 14 of 15. Folds in the pre-existing
raw-localStorage-write class flagged by the bug-13 reviewer.

## Description
The device wipe (`finishWipe`, `app/src/lib/storage.ts` ~266-300) fences stale writes via
`writeItem` (checks DEVICE_WIPE_KEY / reset generation) and does a final `clearLocalData()`
sweep before releasing the fence. In the INITIATING tab the DM subscription
(`app/src/components/DirectMessageNotificationsWatcher.tsx` → `subscribeDirectMessageNotifications`
in `app/src/lib/directMessageNotifications.ts`, ~74 `retainPendingInboundDm` → `appendMessage`,
plus `rememberContact`) keeps running during the wipe. A DM that arrives after
`clearAllMessages()` resolved:
- is appended to IndexedDB `dm:<peer>` (no fence on IDB writes), and
- `rememberContact` writes the contacts list with raw localStorage, bypassing the `writeItem`
  fence (`storage.ts` ~269-286 region / contacts.ts),
so the peer, its message and its unread marker survive the wipe. The same raw-write bypass
exists in `unreadStore.ts` (~343/362, markAsRead), `marmot/chatPersistence.ts` (~182),
`calls/turnConfig.ts` (~102), `contacts.ts`, `contactCache.ts`, `knownPeers.ts`, `relay.ts`
for a not-yet-reloaded tab after the final sweep.

## Reproduction
Start a device wipe in tab A; have a peer send a DM to A while the IDB clears run (after
messages store cleared, before reload). After reload: the contact/pending contact, the DM and
an unread count exist.

## Expected
No app write that starts after the wipe began persists past it: inbound DM handling (and the other
listed writers) stops/no-ops once a wipe is pending (DEVICE_WIPE_KEY present or reset generation
changed vs. the tab's captured generation), for both localStorage and IndexedDB writes on those paths.

## Actual
Wipe residue: a contact, message and unread marker reappear after a "complete" wipe.

## Impact
Privacy (user asked to erase everything) and confusing post-wipe state.
