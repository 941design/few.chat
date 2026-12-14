import { isBackupsSuspended } from './backup/suspension';

export const DEVICE_WIPE_KEY = 'lp_deviceWipe_v1';
export const RESET_GENERATION_KEY = 'lp_deviceResetGeneration_v1';

/**
 * True while a device wipe is pending or running in this page lifetime: the
 * checkpoint marker is present, OR backups are suspended (set when this tab
 * starts the wipe or learns of one from a sibling tab, and never cleared until
 * reload). The second condition keeps the fence closed in the window after
 * finishWipe removed the marker but before the page reloads. Every app write
 * that is not part of the wipe itself must be a no-op while this holds,
 * otherwise data that arrives mid-wipe (an inbound DM, a late profile) is
 * persisted after its store was already cleared. No storage means nothing to
 * fence by marker.
 */
export function isDeviceWipeFenced(): boolean {
  if (isBackupsSuspended()) return true;
  try {
    return globalThis.localStorage?.getItem(DEVICE_WIPE_KEY) != null;
  } catch {
    return false;
  }
}

/**
 * `localStorage.setItem` that is dropped while a device wipe is pending.
 * Returns true iff the value was written. Throws like setItem on quota errors
 * (callers keep their existing try/catch).
 */
export function fencedSetItem(key: string, value: string): boolean {
  if (isDeviceWipeFenced()) return false;
  localStorage.setItem(key, value);
  return true;
}

/**
 * Serialize device-wide cleanup across tabs. IndexedDB serializes read-write
 * transactions on one object store even when the browser lacks Web Locks.
 * Use a dedicated store so the wipe can open/clear its own databases freely.
 */
async function withIndexedDbLock(run: () => Promise<void>): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('few-device-wipe-lock', 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.result.createObjectStore('lock');
    open.onsuccess = () => resolve(open.result);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('lock', 'readwrite');
      const store = tx.objectStore('lock');
      let work: Promise<void> | undefined;
      let settled = false;
      tx.onabort = () => reject(tx.error ?? new Error('Device wipe lock was lost'));
      tx.oncomplete = () => resolve(work);

      // Start only once IndexedDB grants this transaction a turn. Keep a
      // request outstanding while asynchronous clears run on other stores.
      const hold = () => {
        const request = store.get(0);
        request.onsuccess = () => {
          if (!work) {
            work = Promise.resolve().then(run);
            work.then(() => { settled = true; }, () => { settled = true; });
          }
          if (!settled) hold();
        };
      };
      hold();
    });
  } finally { db.close(); }
}

const LOCK_NAME = 'few-device-wipe';

/**
 * True when any context (a sibling tab, this context, or a concurrently probing
 * sibling) currently holds the device-wipe lock, i.e. a wipe is actively
 * running. Only Web Locks can be probed without queueing; the
 * IndexedDB-transaction fallback and the in-process fallback have no cheap
 * probe, so they report false (callers then treat a pending marker as an
 * interrupted wipe).
 */
export async function isDeviceWipeLockHeld(): Promise<boolean> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return false;
  try {
    return await locks.request(LOCK_NAME, { ifAvailable: true }, async lock => lock === null);
  } catch {
    return false;
  }
}

/** Resolves once no context holds the device-wipe lock (immediately without Web Locks). */
export async function waitForDeviceWipeLockRelease(): Promise<void> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return;
  try { await locks.request(LOCK_NAME, async () => undefined); } catch { /* treat as released */ }
}

export type WipeRecoveryView = 'none' | 'progress' | 'recovery' | 'reload';

/**
 * What a tab that finds a device-wipe marker should show. A held lock means a
 * wipe is running (neutral progress); a free lock with the marker still present
 * means it was interrupted (recovery); a free lock with the marker gone means
 * the wipe finished and the page should reload. Before the probe: nothing.
 */
export function wipeRecoveryView(s: { probed: boolean; lockHeld: boolean; markerPresent: boolean }): WipeRecoveryView {
  if (!s.probed) return 'none';
  if (s.lockHeld) return 'progress';
  return s.markerPresent ? 'recovery' : 'reload';
}

let inProcess: Promise<void> | undefined;

export async function withDeviceWipeLock(run: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks;
  if (locks) return await locks.request(LOCK_NAME, run);
  if (typeof window !== 'undefined') return withIndexedDbLock(run);

  // In a non-browser process all callers share this module.
  const next = inProcess ? inProcess.then(run, run) : run();
  inProcess = next;
  const release = () => { if (inProcess === next) inProcess = undefined; };
  next.then(release, release);
  return next;
}
