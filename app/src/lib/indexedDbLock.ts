/**
 * Serialize writes across tabs. IndexedDB serializes read-write
 * transactions on one object store even when the browser lacks Web Locks.
 * Use a separate database per lock, never the store the callback writes.
 */
export async function withIndexedDbLock<T>(name: string, run: () => Promise<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.result.createObjectStore('lock');
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('lock', 'readwrite');
      const store = tx.objectStore('lock');
      let work: Promise<T> | undefined;
      let settled = false;
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB lock was lost'));
      tx.oncomplete = () => work ? resolve(work) : reject(new Error('Lock unavailable'));

      // Start only once IndexedDB grants this transaction a turn. Keep a
      // request outstanding while asynchronous writes run on other stores.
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
