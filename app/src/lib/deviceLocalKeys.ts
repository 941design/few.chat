/**
 * localStorage keys written by feature modules outside STORAGE_KEYS that the
 * device wipe erases. Kept in a dependency-free leaf module so
 * storage.ts (the wipe) can import them without pulling in the owning
 * modules (and their import cycles). Owners import their key from here.
 *
 * Every exported string constant here must also be listed in DEVICE_LOCAL_KEYS
 * (enforced by tests/unit/deviceWipeLocalKeys.sourceScan.test.ts, which also
 * fails when a localStorage write call under app/src names a key that is not
 * registered with the wipe or reviewed on that test's allowlist).
 */

/** Per-group read markers (keys are group ids: reveals which groups existed). */
export const UNREAD_LAST_READ_KEY = 'lp_unreadLastRead_v1';
/** Per-DM-peer read markers (keys are peer pubkeys). */
export const UNREAD_LAST_READ_DM_KEY = 'lp_unreadLastReadDM_v1';
/** Random validity token shared by short-lived DM history snapshots. */
export const DM_SNAPSHOT_KEY = 'lp_dmSnapshot_v1';
/** DM self-heal bookkeeping (thread ids). */
export const DM_HEALED_MARKER_KEY = 'lp_dmHealed_v1';
/** TURN server configuration; may hold credentials. */
export const TURN_CONFIG_KEY = 'lp_turnConfig_v1';
/** Test-only ICE override (never set in production; cleared for completeness). */
export const CALL_ICE_OVERRIDE_KEY = 'lp_callIceOverride_v1';

export const DEVICE_LOCAL_KEYS = [
  UNREAD_LAST_READ_KEY,
  UNREAD_LAST_READ_DM_KEY,
  DM_HEALED_MARKER_KEY,
  DM_SNAPSHOT_KEY,
  TURN_CONFIG_KEY,
  CALL_ICE_OVERRIDE_KEY,
] as const;
