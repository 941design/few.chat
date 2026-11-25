/**
 * A Map-backed idb-keyval store that is ALSO a working custom-store callback
 * (`UseStore`), for suites that mock idb-keyval with Maps but exercise code
 * running its own readwrite transaction through the store callback
 * (rumorJournal.putRumor / recordRumorFailure).
 *
 * The returned object behaves as the Map for the suite's mocked get/set/…
 * (method calls are bound to the Map; `instanceof Map` holds) and, when
 * called as `store(mode, callback)`, hands the callback an event-driven
 * IDBObjectStore-like object over the Map: get/put requests complete on a
 * later macrotask, writes are buffered and applied only when the transaction
 * commits (no pending request left), and `transaction.abort()` discards them.
 * `onCommit` runs before the buffered writes are applied (e.g. to log them).
 * `clone` returns structuredClone'd values from get (so an aborted
 * transaction's in-place mutations never leak into the Map). `failGet(key)`
 * makes that get fail: its onerror gets an event with preventDefault(); if the
 * handler does not call it (or there is none) the transaction aborts, as in
 * IndexedDB. `failCommit()` true makes the next commit abort instead.
 */
import type { UseStore } from 'idb-keyval';

/** Marks a buffered delete (store.delete) until commit. */
const DELETED = Symbol('deleted');

type Req = { result: unknown; error: unknown; onsuccess: ((e: unknown) => void) | null; onerror: ((e: unknown) => void) | null };

export function callableMapStore(
  map: Map<string, unknown>,
  opts: {
    onCommit?: (keys: string[]) => void | Promise<void>;
    clone?: boolean;
    failGet?: (key: string) => boolean;
    failCommit?: () => boolean;
  } = {},
): Map<string, unknown> & UseStore {
  const run = <T>(_mode: IDBTransactionMode, callback: (store: IDBObjectStore) => T | PromiseLike<T>): Promise<T> => {
    const pending = new Set<Req>();
    const writes: Array<[string, unknown]> = [];
    let done = false;
    const txn = {
      error: null as unknown,
      oncomplete: null as ((e: unknown) => void) | null,
      onabort: null as ((e: unknown) => void) | null,
      onerror: null as ((e: unknown) => void) | null,
      abort() {
        if (done) return;
        done = true;
        setTimeout(() => txn.onabort?.({}), 0);
      },
    };
    const commitIfIdle = async () => {
      if (done || pending.size > 0) return;
      if (opts.failCommit?.()) {
        txn.error = new Error('injected commit failure');
        txn.abort();
        return;
      }
      done = true;
      await opts.onCommit?.(writes.map(([k]) => k));
      for (const [k, v] of writes) {
        if (v === DELETED) map.delete(k);
        else map.set(k, v);
      }
      txn.oncomplete?.({});
    };
    const request = (compute: () => unknown, fails = false): Req => {
      if (done) throw new Error('TransactionInactiveError');
      const req: Req = { result: undefined, error: null, onsuccess: null, onerror: null };
      pending.add(req);
      setTimeout(() => {
        pending.delete(req);
        if (done) return;
        if (fails) {
          req.error = new Error('injected get failure');
          let prevented = false;
          try {
            req.onerror?.({ target: req, preventDefault: () => { prevented = true; }, stopPropagation: () => {} });
          } catch (err) {
            txn.error = err;
            txn.abort();
            return;
          }
          if (!prevented) {
            txn.error = req.error;
            txn.abort();
            return;
          }
          void commitIfIdle();
          return;
        }
        req.result = compute();
        try {
          req.onsuccess?.({ target: req });
        } catch (err) {
          txn.error = err;
          txn.abort();
          return;
        }
        void commitIfIdle();
      }, 0);
      return req;
    };
    const os = {
      transaction: txn,
      get: (key: string) => request(() => {
        const buffered = [...writes].reverse().find(([k]) => k === key);
        const raw = buffered ? buffered[1] : map.get(key);
        const value = raw === DELETED ? undefined : raw;
        return opts.clone ? structuredClone(value) : value;
      }, opts.failGet?.(key) ?? false),
      delete: (key: string) => {
        const req = request(() => undefined);
        writes.push([key, DELETED]);
        return req;
      },
      getAllKeys: () => request(() => {
        const live = new Set(map.keys());
        for (const [k, v] of writes) {
          if (v === DELETED) live.delete(k);
          else live.add(k);
        }
        return [...live];
      }),
      getAll: () => request(() => {
        const live = new Map<string, unknown>([...map.keys()].map((k) => [k, map.get(k)] as [string, unknown]));
        for (const [k, v] of writes) {
          if (v === DELETED) live.delete(k);
          else live.set(k, v);
        }
        return [...live.values()].map((value) => (opts.clone ? structuredClone(value) : value));
      }),
      put: (value: unknown, key: string) => {
        const req = request(() => key);
        writes.push([key, opts.clone ? structuredClone(value) : value]);
        return req;
      },
    };
    const result = callback(os as unknown as IDBObjectStore);
    setTimeout(() => void commitIfIdle(), 0);
    return Promise.resolve(result);
  };
  return new Proxy(run, {
    get: (_t, prop) => {
      const v = Reflect.get(map, prop, map);
      return typeof v === 'function' ? v.bind(map) : v;
    },
    getPrototypeOf: () => Map.prototype,
  }) as unknown as Map<string, unknown> & UseStore;
}

/**
 * A callable store over a plain-object record that suites with string-named,
 * Record-backed idb-keyval mocks (`createStore: (db, store) => 'db:store'`) can
 * return instead of the string: it still coerces to `name` (so the mocked
 * get/set/del keep indexing by it) and also works as a custom-store callback
 * (`store(mode, callback)`). `record()` is resolved lazily per access so a suite
 * may reset its records between tests.
 */
export function callableRecordStore(name: string, record: () => Record<string, unknown>): Map<string, unknown> & UseStore {
  const facade = {
    get: (key: string) => record()[key],
    set(key: string, value: unknown) { record()[key] = value; return this; },
    delete: (key: string) => { const had = key in record(); delete record()[key]; return had; },
    keys: () => Object.keys(record())[Symbol.iterator](),
    toString: () => name,
  };
  return callableMapStore(facade as unknown as Map<string, unknown>);
}
