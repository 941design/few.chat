# Device wipe leaves several localStorage keys behind

Source: code review of 5a4528f..HEAD (2026-12-13), bug 13 of 15.

## Description
`clearLocalData()` (`app/src/lib/storage.ts` ~139) removes `Object.values(STORAGE_KEYS)` plus a
fixed set of scoped prefixes. Several keys written elsewhere are in neither list and survive a
device wipe ("delete all data on this device"):
- `lp_unreadLastRead_v1`, `lp_unreadLastReadDM_v1` (`app/src/lib/unreadStore.ts:14-15`) — per-thread
  read markers keyed by group id / peer pubkey (reveals which groups/contacts existed),
- `lp_dmHealed_v1` (`app/src/lib/marmot/chatPersistence.ts` ~122) — DM heal bookkeeping,
- `lp_turnConfig_v1` (`app/src/lib/calls/turnConfig.ts`) — TURN server config, may hold credentials.
There may be more: audit every literal localStorage key / prefix in app/src.

## Reproduction
Use the app (read a group, a DM), run the device wipe, inspect localStorage → keys above remain.

## Expected
After a completed device wipe no app-owned localStorage key remains except those the wipe
deliberately keeps (e.g. the wipe checkpoint / marker itself, language/theme if the behaviour doc
says device preferences survive — check docs/behavior for the device-wipe topic). A test keeps the
cleared set in sync with the keys the app writes.

## Actual
Read markers, heal bookkeeping and TURN config survive.

## Impact
Privacy: residue of contacts/groups and possibly TURN credentials after the user asked to wipe the device.
