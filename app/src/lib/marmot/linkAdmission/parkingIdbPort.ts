/**
 * IndexedDB port of the admin-message parking store (AC-SEC-5).
 *
 * Database `few-admin-parking`, object store `parked`. Account scoping: every row key starts with the lowercase
 * account, `[account, author, receivedAt, sourceId]`, so a wipe of one account is a key-range delete. The key alone
 * carries everything the quota logic needs (per-account count, per-author count, oldest-of-author order, TTL from
 * `receivedAt`), so the quota decision reads KEYS only and never clones a (possibly large) payload.
 *
 * Parked payloads can contain a link private key (a parked `link-created`/`link-handover`): never log a row.
 *
 * `plan` runs synchronously inside ONE readwrite transaction (store-callback pattern; `idb-keyval`'s `update()` is
 * banned), so the quota check, the evictions and the insert are atomic across tabs. The database is opened lazily.
 */
import { createStore, promisifyRequest, type UseStore } from 'idb-keyval';
import type { AdminMessage } from './adminChannel';

/** Each parked message expires this long after receipt. */
export const PARKED_TTL_MS = 24 * 60 * 60 * 1000;

/** Identity of one parked message within an account: its key minus the account. */
export interface ParkedRef {
  /** Lowercase hex pubkey of the seal author. */
  author: string;
  /** Unix ms of receipt; the TTL runs from here. */
  receivedAt: number;
  /** Caller-supplied id of the source delivery (wrap / rumor id): makes a redelivery of the same message a no-op. */
  sourceId: string;
}

/** A parked message: the validated admin message and who sent it, held until released, dropped or expired. */
export interface ParkedMessage extends ParkedRef {
  groupId: string;
  message: AdminMessage;
}

export type ParkedKey = readonly [account: string, author: string, receivedAt: number, sourceId: string];

/** What a plan decides: keys to delete and at most one row to insert. */
interface ParkingPlan<T> {
  remove: ParkedKey[];
  insert?: { key: ParkedKey; value: ParkedMessage };
  result: T;
}

export interface ParkingIdbPort {
  /** Atomic: reads the account's KEYS, lets `plan` decide (synchronously), applies the plan in the same transaction. */
  apply<T>(plan: (keys: readonly ParkedKey[]) => ParkingPlan<T>): Promise<T>;
  /** Every parked row of the account, any order. */
  list(): Promise<ParkedMessage[]>;
  /** Deletes the given keys (missing keys are fine). */
  remove(keys: readonly ParkedKey[]): Promise<void>;
  /** Whole-store expiry sweep over EVERY account's rows (see `pruneAllParked`); resolves the count removed. */
  pruneAll(now: number): Promise<number>;
}

const DB_NAME = 'few-admin-parking';
const STORE_NAME = 'parked';

let sharedStore: UseStore | undefined;
function openStore(): UseStore {
  return (sharedStore ??= createStore(DB_NAME, STORE_NAME));
}

function accountRange(owner: string): IDBKeyRange {
  // Keys are `[account, author, ...]`; an array sorts after any string, so `[account, []]` bounds them from above.
  return IDBKeyRange.bound([owner], [owner, []]);
}

export function parkedKey(account: string, ref: ParkedRef): ParkedKey {
  return [account.toLowerCase(), ref.author, ref.receivedAt, ref.sourceId];
}

/** The account's port. `account` is lowercased; an empty account is a programming error. */
export function createIdbParkingPort(account: string): ParkingIdbPort {
  if (typeof account !== 'string' || account.length === 0) throw new TypeError('createIdbParkingPort: "account" is required');
  const owner = account.toLowerCase();
  return {
    async apply<T>(plan: (keys: readonly ParkedKey[]) => ParkingPlan<T>): Promise<T> {
      let outcome: T | undefined;
      await openStore()('readwrite', (s) => {
        const keys: ParkedKey[] = [];
        const cursor = s.openKeyCursor(accountRange(owner));
        cursor.onsuccess = () => {
          const at = cursor.result;
          if (at) {
            keys.push(at.primaryKey as unknown as ParkedKey);
            at.continue();
            return;
          }
          const decided = plan(keys);
          outcome = decided.result;
          for (const key of decided.remove) s.delete(key as unknown as IDBValidKey);
          if (decided.insert) s.put(decided.insert.value, decided.insert.key as unknown as IDBValidKey);
        };
        return promisifyRequest(s.transaction);
      });
      return outcome as T;
    },
    async list() {
      let rows: ParkedMessage[] = [];
      await openStore()('readonly', (s) => {
        const request = s.getAll(accountRange(owner));
        request.onsuccess = () => { rows = request.result as ParkedMessage[]; };
        return promisifyRequest(s.transaction);
      });
      return rows;
    },
    pruneAll: pruneAllParked,
    async remove(keys) {
      if (keys.length === 0) return;
      await openStore()('readwrite', (s) => {
        for (const key of keys) s.delete(key as unknown as IDBValidKey);
        return promisifyRequest(s.transaction);
      });
    },
  };
}

/**
 * Expiry sweep over the WHOLE store: removes every row of every account whose `receivedAt + PARKED_TTL_MS` has
 * passed (the key's third component, so only keys are read). Expiry never depends on which account is signed in;
 * one readwrite transaction. Resolves the count removed.
 */
async function pruneAllParked(now: number): Promise<number> {
  let removed = 0;
  await openStore()('readwrite', (s) => {
    const cursor = s.openKeyCursor();
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (!at) return;
      const key = at.primaryKey as unknown as ParkedKey;
      if (Array.isArray(key) && typeof key[2] === 'number' && now >= key[2] + PARKED_TTL_MS) {
        s.delete(key as unknown as IDBValidKey);
        removed++;
      }
      at.continue();
    };
    return promisifyRequest(s.transaction);
  });
  return removed;
}

/** Wipe site: every parked message of one account (the multi-account full wipe). Other accounts are untouched. */
export async function clearParkedForAccount(account: string): Promise<void> {
  const owner = account.toLowerCase();
  await openStore()('readwrite', (s) => {
    s.delete(accountRange(owner));
    return promisifyRequest(s.transaction);
  });
}

/**
 * Wipe site: one group of one account (leave / purge). Parked rows are keyed by author, not group, so this scans the
 * account's rows (at most `MAX_PARKED_ADMIN_MESSAGES`) and deletes those whose `groupId` matches.
 */
export async function clearParkedForGroup(account: string, groupId: string): Promise<void> {
  const owner = account.toLowerCase();
  await openStore()('readwrite', (s) => {
    const cursor = s.openCursor(accountRange(owner));
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (!at) return;
      if ((at.value as ParkedMessage | undefined)?.groupId === groupId) at.delete();
      at.continue();
    };
    return promisifyRequest(s.transaction);
  });
}

/** Wipe site: the whole database (account reset / switch). */
export async function clearAllParked(): Promise<void> {
  await openStore()('readwrite', (s) => {
    s.clear();
    return promisifyRequest(s.transaction);
  });
}
