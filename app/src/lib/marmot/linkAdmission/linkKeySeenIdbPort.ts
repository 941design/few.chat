/**
 * The per-link-key seen-set (module `link-key-receive`, AC-RECV-4): the ids of the gift wraps a link key already
 * processed, persisted so a wrap redelivered by backfill (after a reload, a second tab's session, a relay replay) is
 * not processed again. Never part of the relay backup.
 *
 * Database `few-link-key-seen`, object store `seen`. ONE ROW PER WRAP, so an add is O(1) however many wraps the link
 * already remembers (a junk flood must not turn every wrap into a rewrite of a 5,000-id document). For the link
 * `(account, groupId, nonce)` the rows are
 *   - `[account, groupId, nonce]`                -> meta `{ v: 2, expiresAt, next, count }` (the prune basis, the next
 *                                                   sequence number, the number of remembered wraps);
 *   - `[account, groupId, nonce, wrapId]`        -> the wrap's sequence number (the O(1) "seen?" lookup);
 *   - `[account, groupId, nonce, seq: number]`   -> the wrap id (the insertion order: IndexedDB sorts numbers before
 *                                                   strings, so the order rows are one contiguous run, oldest first).
 * Every key of one link therefore sits in the range `[account, groupId, nonce]` .. `[account, groupId, nonce, []]`, and
 * the wipes (per link, per group, per account) stay key-range deletes: another local account's rows are never touched.
 * The link is bounded by `MAX_SEEN_WRAPS_PER_LINK`: the oldest order row (and its lookup row) is evicted in the same
 * transaction (an evicted id that is redelivered reaches the acceptance core again, which deduplicates by rumor id, so
 * the bound can never create a second row). Every add is ONE readwrite transaction, atomic across tabs.
 *
 * `idb-keyval`'s `update()` is banned (it can leave its promise pending forever): the transaction is the
 * store-callback pattern used by `tombstoneIdbPort.ts`. The database is opened lazily on first use, never at import.
 *
 * Lifetime: a link's rows are deleted once its `expiresAt` is more than `EXPIRED_STUB_RETENTION_MS` (2 d) past
 * (`pruneAll`, whatever account is signed in), when its link record is removed, and at every wipe site (see
 * `admissionStateWipe.ts`). Rows of an earlier single-document format are not read and are replaced by the first add.
 */
import { createStore, promisifyRequest, type UseStore } from 'idb-keyval';
import { EXPIRED_STUB_RETENTION_MS } from '../inviteLinkStorage';

/** Upper bound of remembered wrap ids per link key (a wrap id is 64 hex chars: about 350 KB at the bound). */
export const MAX_SEEN_WRAPS_PER_LINK = 5000;

const DB_NAME = 'few-link-key-seen';
const STORE_NAME = 'seen';

/** The seen-set of one account's link keys, as the receive path uses it. */
export interface LinkKeySeenStore {
  /** The wrap ids already processed for the link `(groupId, nonce)`, oldest first. */
  load(groupId: string, nonce: string): Promise<string[]>;
  /**
   * Remembers `wrapId` for the link, recording the link's `expiresAt` (Unix ms) as the prune basis. Resolves `false`
   * when the write was refused because the session is no longer writable (nothing was stored), else `true`.
   */
  add(groupId: string, nonce: string, expiresAt: number, wrapId: string): Promise<boolean>;
  /** Drops the link's whole seen-set (its record was removed). */
  remove(groupId: string, nonce: string): Promise<void>;
  /** Whole-store expiry sweep over EVERY account's documents; resolves the number of documents removed. */
  pruneAll(now: number): Promise<number>;
}

interface LinkMeta {
  v: 2;
  expiresAt: number;
  next: number;
  count: number;
}

let sharedStore: UseStore | undefined;
function openStore(): UseStore {
  return (sharedStore ??= createStore(DB_NAME, STORE_NAME));
}

function metaOf(value: unknown): LinkMeta | undefined {
  const meta = value as Partial<LinkMeta> | undefined;
  if (!meta || meta.v !== 2 || typeof meta.expiresAt !== 'number' || typeof meta.next !== 'number' || typeof meta.count !== 'number') return undefined;
  return { v: 2, expiresAt: meta.expiresAt, next: meta.next, count: meta.count };
}

/** Every key of one link: its meta row and both kinds of wrap rows. */
const linkRange = (owner: string, groupId: string, nonce: string) => IDBKeyRange.bound([owner, groupId, nonce], [owner, groupId, nonce, []]);
/** The order rows of one link (numeric fourth element), oldest first. */
const orderRange = (owner: string, groupId: string, nonce: string) => IDBKeyRange.bound([owner, groupId, nonce, 0], [owner, groupId, nonce, Infinity]);

/** The account's seen store. `account` is lowercased; an empty account is a programming error. */
export function createLinkKeySeenStore(account: string, options: { allowed?: () => boolean; maxWraps?: number } = {}): LinkKeySeenStore {
  if (typeof account !== 'string' || account.length === 0) throw new TypeError('createLinkKeySeenStore: "account" is required');
  const owner = account.toLowerCase();
  const allowed = options.allowed ?? (() => true);
  const maxWraps = options.maxWraps ?? MAX_SEEN_WRAPS_PER_LINK;
  return {
    async load(groupId, nonce) {
      let values: unknown[] = [];
      await openStore()('readonly', (s) => {
        const request = s.getAll(orderRange(owner, groupId, nonce));
        request.onsuccess = () => { values = request.result as unknown[]; };
        return promisifyRequest(s.transaction);
      });
      return values.filter((id): id is string => typeof id === 'string');
    },
    async add(groupId, nonce, expiresAt, wrapId) {
      let stored = true;
      await openStore()('readwrite', (s) => {
        const metaKey = [owner, groupId, nonce];
        const lookupKey = [owner, groupId, nonce, wrapId];
        const lookup = s.get(lookupKey);
        lookup.onsuccess = () => {
          // Evaluated inside the transaction: a write queued behind an account wipe or a lost lease commits nothing.
          if (!allowed()) { stored = false; return; }
          const read = s.get(metaKey);
          read.onsuccess = () => {
            const meta = metaOf(read.result);
            if (typeof lookup.result === 'number' && meta) {
              if (meta.expiresAt !== expiresAt) s.put({ ...meta, expiresAt } satisfies LinkMeta, metaKey);
              return;
            }
            const seq = meta?.next ?? 1;
            s.put(seq, lookupKey);
            s.put(wrapId, [owner, groupId, nonce, seq]);
            let count = (meta?.count ?? 0) + 1;
            const finish = () => { s.put({ v: 2, expiresAt, next: seq + 1, count } satisfies LinkMeta, metaKey); };
            if (count <= maxWraps) { finish(); return; }
            // Over the bound: evict the oldest order rows (and their lookup rows) in this same transaction.
            const cursor = s.openCursor(orderRange(owner, groupId, nonce));
            cursor.onsuccess = () => {
              const at = cursor.result;
              if (!at || count <= maxWraps) { finish(); return; }
              if (typeof at.value === 'string') s.delete([owner, groupId, nonce, at.value]);
              at.delete();
              count -= 1;
              at.continue();
            };
          };
        };
        return promisifyRequest(s.transaction);
      });
      return stored;
    },
    async remove(groupId, nonce) {
      await openStore()('readwrite', (s) => {
        s.delete(linkRange(owner, groupId, nonce));
        return promisifyRequest(s.transaction);
      });
    },
    pruneAll: pruneAllLinkKeySeen,
  };
}

/**
 * Drops every link whose `expiresAt + EXPIRED_STUB_RETENTION_MS` has passed, for EVERY account (expiry never depends
 * on which account is signed in). One readwrite transaction that reads only the meta rows (the cursor jumps over each
 * link's wrap rows). Resolves the number of links removed.
 */
async function pruneAllLinkKeySeen(now: number): Promise<number> {
  let removed = 0;
  await openStore()('readwrite', (s) => {
    const cursor = s.openCursor();
    const dead: IDBKeyRange[] = [];
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (!at) {
        for (const range of dead) s.delete(range);
        return;
      }
      const key = at.key as unknown[];
      if (!Array.isArray(key) || key.length < 3) { at.delete(); at.continue(); return; }
      const [owner, groupId, nonce] = key as [string, string, string];
      const meta = key.length === 3 ? metaOf(at.value) : undefined;
      // A link without a readable meta row has no known expiry: keeping it forever would break the storage bound.
      if (!meta || now >= meta.expiresAt + EXPIRED_STUB_RETENTION_MS) {
        removed += meta ? 1 : 0;
        dead.push(linkRange(owner, groupId, nonce));
      }
      at.continue([owner, groupId, nonce, []]);
    };
    return promisifyRequest(s.transaction);
  });
  return removed;
}

/** Every key `[account, <anything>...]`: arrays sort after strings, so `[account, []]` bounds them from above. */
function accountRange(owner: string): IDBKeyRange {
  return IDBKeyRange.bound([owner], [owner, []]);
}

/** Wipe site: every link of one group of one account (leave / purge). Other groups and other accounts are untouched. */
export async function clearLinkKeySeenForGroup(account: string, groupId: string): Promise<void> {
  const owner = account.toLowerCase();
  await openStore()('readwrite', (s) => {
    s.delete(IDBKeyRange.bound([owner, groupId], [owner, groupId, []]));
    return promisifyRequest(s.transaction);
  });
}

/** Wipe site: every group of one account (the multi-account full wipe). Other accounts are untouched. */
export async function clearLinkKeySeenForAccount(account: string): Promise<void> {
  const owner = account.toLowerCase();
  await openStore()('readwrite', (s) => {
    s.delete(accountRange(owner));
    return promisifyRequest(s.transaction);
  });
}

/** Wipe site: the whole database (account reset / switch). */
export async function clearAllLinkKeySeen(): Promise<void> {
  await openStore()('readwrite', (s) => {
    s.clear();
    return promisifyRequest(s.transaction);
  });
}
