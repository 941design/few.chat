export const DEVICE_WIPE_KEY = 'lp_deviceWipe_v1';
export const RESET_GENERATION_KEY = 'lp_deviceResetGeneration_v1';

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

let inProcess: Promise<void> | undefined;

export async function withDeviceWipeLock(run: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks;
  if (locks) return await locks.request('few-device-wipe', run);
  if (typeof window !== 'undefined') return withIndexedDbLock(run);

  // In a non-browser process all callers share this module.
  const next = inProcess ? inProcess.then(run, run) : run();
  inProcess = next;
  const release = () => { if (inProcess === next) inProcess = undefined; };
  next.then(release, release);
  return next;
}
