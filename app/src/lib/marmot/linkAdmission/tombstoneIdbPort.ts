/**
 * IndexedDB port of the tombstone store (AC-CHAN-6: persists across reload, never part of the relay backup).
 *
 * Database `few-link-tombstones`, object store `tombstones`. Account scoping: ONE document per
 * `(account, groupId)` under the array key `[account, groupId]`, so a wipe of one account (or of one group of one
 * account) is a key-range delete and another local account's rows are never touched. The document holds that
 * group's whole tombstone set (capped at `MAX_TOMBSTONES_PER_GROUP`, a few tens of KB at most), which makes every
 * read-modify-write (insert + prune + cap eviction) ONE readwrite transaction, atomic across tabs.
 *
 * `idb-keyval`'s `update()` is banned (it can leave its promise pending forever): the transaction is the
 * store-callback pattern used by `inviteLinkStorage.ts`. The database is opened lazily on first use, never at import.
 */
import { createStore, promisifyRequest, type UseStore } from 'idb-keyval';
import { EXPIRED_STUB_RETENTION_MS } from '../inviteLinkStorage';

export type TombstoneKind = 'deleted' | 'denied' | 'approved';

/**
 * One persisted tombstone. `deleted` is keyed `(groupId, nonce)`; `denied` / `approved` are keyed
 * `(groupId, nonce, requester)` with a lowercase hex requester. `expiresAt` is the prune basis (Unix ms): the link's
 * expiry when known, else `receivedAt + 24 h`; the record is kept until `expiresAt + 2 d`.
 */
export interface Tombstone {
  kind: TombstoneKind;
  groupId: string;
  nonce: string;
  requester?: string;
  expiresAt: number;
  /**
   * `approved` only: this account observed the Add (the requester held a leaf) or the approval arrived by handover.
   * Durable evidence for the handover builder (lead note N-S4): it survives the requester's removal and a restart.
   * Absent on rows written before the flag existed: absent means `false`.
   */
  addObserved?: boolean;
}

/** What a mutation decides for one group's document: the next set, or `null` for "unchanged, do not write". */
type TombstoneMutation<T> = { next: Tombstone[] | null; result: T };

/** Storage port. `mutate`'s `fn` is SYNCHRONOUS: it runs inside the IndexedDB transaction. */
export interface TombstoneIdbPort {
  read(groupId: string): Promise<Tombstone[]>;
  /** Every group id this account holds tombstones for (the prune sweep). */
  groups(): Promise<string[]>;
  /** Atomic read-modify-write of one group's document; an empty `next` deletes the document. */
  mutate<T>(groupId: string, fn: (current: Tombstone[]) => TombstoneMutation<T>): Promise<T>;
  /** Whole-store expiry sweep over EVERY account's documents (see `pruneAllTombstones`); resolves the count removed. */
  pruneAll(now: number): Promise<number>;
}

const DB_NAME = 'few-link-tombstones';
const STORE_NAME = 'tombstones';

let sharedStore: UseStore | undefined;
function openStore(): UseStore {
  return (sharedStore ??= createStore(DB_NAME, STORE_NAME));
}

interface StoredDoc {
  v: 1;
  tombstones: Tombstone[];
}

function docOf(value: unknown): Tombstone[] {
  const list = (value as Partial<StoredDoc> | undefined)?.tombstones;
  return Array.isArray(list) ? list : [];
}

/** The account's port. `account` is lowercased; an empty account is a programming error. */
export function createIdbTombstonePort(account: string): TombstoneIdbPort {
  if (typeof account !== 'string' || account.length === 0) throw new TypeError('createIdbTombstonePort: "account" is required');
  const owner = account.toLowerCase();
  return {
    pruneAll: pruneAllTombstones,
    async read(groupId) {
      const store = openStore();
      let value: unknown;
      await store('readonly', (s) => {
        const request = s.get([owner, groupId]);
        request.onsuccess = () => { value = request.result; };
        return promisifyRequest(s.transaction);
      });
      return docOf(value);
    },
    async groups() {
      const store = openStore();
      const groups: string[] = [];
      await store('readonly', (s) => {
        const request = s.openKeyCursor(accountRange(owner));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const key = cursor.primaryKey;
          if (Array.isArray(key) && typeof key[1] === 'string') groups.push(key[1]);
          cursor.continue();
        };
        return promisifyRequest(s.transaction);
      });
      return groups;
    },
    async mutate<T>(groupId: string, fn: (current: Tombstone[]) => TombstoneMutation<T>): Promise<T> {
      const store = openStore();
      let outcome: T | undefined;
      await store('readwrite', (s) => {
        const key = [owner, groupId];
        const request = s.get(key);
        request.onsuccess = () => {
          const mutation = fn(docOf(request.result));
          outcome = mutation.result;
          if (mutation.next === null) return;
          if (mutation.next.length === 0) s.delete(key);
          else s.put({ v: 1, tombstones: mutation.next } satisfies StoredDoc, key);
        };
        return promisifyRequest(s.transaction);
      });
      return outcome as T;
    },
  };
}

/**
 * Expiry sweep over the WHOLE store: for every account's document, drops entries whose
 * `expiresAt + retention` (`EXPIRED_STUB_RETENTION_MS`, 2 d) has passed; an emptied document is deleted. Expiry never
 * depends on which account is signed in. One readwrite transaction (each document rewritten in place). Resolves the
 * count of entries removed.
 */
async function pruneAllTombstones(now: number): Promise<number> {
  let removed = 0;
  await openStore()('readwrite', (s) => {
    const cursor = s.openCursor();
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (!at) return;
      const current = docOf(at.value);
      const kept = current.filter((t) => now < t.expiresAt + EXPIRED_STUB_RETENTION_MS);
      if (kept.length !== current.length) {
        removed += current.length - kept.length;
        if (kept.length === 0) at.delete();
        else s.put({ v: 1, tombstones: kept } satisfies StoredDoc, at.primaryKey);
      }
      at.continue();
    };
    return promisifyRequest(s.transaction);
  });
  return removed;
}

/** Every key `[account, <anything string>]`: arrays sort after strings, so `[account, []]` bounds them from above. */
function accountRange(owner: string): IDBKeyRange {
  return IDBKeyRange.bound([owner], [owner, []]);
}

/** Wipe site: one group of one account (leave / purge). Other groups and other accounts are untouched. */
export async function clearTombstonesForGroup(account: string, groupId: string): Promise<void> {
  const owner = account.toLowerCase();
  await openStore()('readwrite', (s) => {
    s.delete([owner, groupId]);
    return promisifyRequest(s.transaction);
  });
}

/** Wipe site: every group of one account (the multi-account full wipe). Other accounts are untouched. */
export async function clearTombstonesForAccount(account: string): Promise<void> {
  const owner = account.toLowerCase();
  await openStore()('readwrite', (s) => {
    s.delete(accountRange(owner));
    return promisifyRequest(s.transaction);
  });
}

/** Wipe site: the whole database (account reset / switch). */
export async function clearAllTombstones(): Promise<void> {
  await openStore()('readwrite', (s) => {
    s.clear();
    return promisifyRequest(s.transaction);
  });
}
