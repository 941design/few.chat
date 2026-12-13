/**
 * Pending requests and replay markers are isolated by the receiving admin account, except pre-scoping bare seen marks,
 * which are read device-wide until the last-owner wipe removes them.
 */
import { settleCleanup } from '@/src/lib/settleCleanup';
import { clear, createStore, del, delMany, get, promisifyRequest, set, type UseStore } from 'idb-keyval';
import { isPendingJoinRequestExpired } from './joinRequestTtl';

export interface PendingJoinRequest {
  /** Requester's pubkey (hex) */
  pubkeyHex: string;
  /** The nonce from the invite link */
  nonce: string;
  /** Group ID (resolved from nonce) */
  groupId: string;
  /** When the request was received (Unix ms) */
  receivedAt: number;
  /**
   * Requester's nickname, sourced exclusively from the `requesterName` field
   * of the requester's own gift-wrapped join-request rumor — never from a
   * kind-0 metadata lookup (this app's hard privacy invariant forbids
   * fetching or relying on public kind-0 for anything). May be `undefined`
   * when the requester is on an older client that doesn't send the field,
   * or when the field was malformed/empty and tolerantly dropped.
   */
  nickname?: string;
  /**
   * The join-request rumor ID identifies the request within an account
   * during approval or dismissal.
   */
  eventId: string;
}

const joinRequestStore = createStore('few-join-requests', 'requests');
const seenRumorStore = createStore('few-join-request-seen', 'ids');

function accountKey(account: string): string {
  if (!/^[0-9a-f]{64}$/i.test(account)) throw new TypeError('Invalid join-request account');
  return account.toLowerCase();
}

/** The second key component is always a string, which sorts before an array. */
function accountRange(account: string): IDBKeyRange {
  const key = accountKey(account);
  return IDBKeyRange.bound([key], [key, []], false, true);
}

function requestKey(account: string, eventId: string): [string, string] {
  return [accountKey(account), eventId];
}

export async function savePendingJoinRequest(account: string, request: PendingJoinRequest): Promise<void> {
  const rows = await loadAllPendingJoinRequests(account);
  if (rows.some((row) => row.pubkeyHex === request.pubkeyHex && row.groupId === request.groupId)) return;
  await putPendingJoinRequest(account, request);
}

/** The inbox handler has already applied its per-group deduplication and caps. */
export async function putPendingJoinRequest(account: string, request: PendingJoinRequest): Promise<void> {
  await set(requestKey(account, request.eventId), request, joinRequestStore);
}

export async function loadAllPendingJoinRequests(account: string): Promise<PendingJoinRequest[]> {
  const range = accountRange(account);
  return joinRequestStore('readonly', (store) => promisifyRequest(store.getAll(range)));
}

export async function loadPendingJoinRequests(account: string, groupId: string, now: number = Date.now()): Promise<PendingJoinRequest[]> {
  const rows = await loadAllPendingJoinRequests(account);
  const expired = rows.filter((row) => isPendingJoinRequestExpired(row, now));
  await Promise.all(expired.map(({ eventId }) => deletePendingJoinRequest(account, eventId).catch(() => undefined)));
  return rows.filter((row) => row.groupId === groupId && !isPendingJoinRequestExpired(row, now));
}

export async function deletePendingJoinRequest(account: string, eventId: string): Promise<void> {
  await del(requestKey(account, eventId), joinRequestStore);
}

export async function clearPendingJoinRequestsForGroup(account: string, groupId: string): Promise<void> {
  const keys = (await loadAllPendingJoinRequests(account))
    .filter((row) => row.groupId === groupId)
    .map(({ eventId }) => requestKey(account, eventId));
  await delMany(keys, joinRequestStore);
}

/** Legacy keys were strings; account-scoped keys are arrays. */
function legacyRange(): IDBKeyRange {
  return IDBKeyRange.bound('', [], false, true);
}

async function changeLegacyRows(groupId: string, update: (store: IDBObjectStore, key: IDBValidKey, row: PendingJoinRequest) => Promise<void>): Promise<void> {
  await joinRequestStore('readwrite', async (store) => {
    const range = legacyRange();
    const [keys, rows] = await Promise.all([
      promisifyRequest(store.getAllKeys(range)), promisifyRequest<PendingJoinRequest[]>(store.getAll(range)),
    ]);
    for (const [index, row] of rows.entries()) {
      if (row.groupId === groupId) await update(store, keys[index], row);
    }
    await promisifyRequest(store.transaction);
  });
}

/** Claim undifferentiated rows once, after the session confirms it actively administers the group. */
export async function claimLegacyPendingJoinRequests(
  account: string, groupId: string,
  canClaim: (row: PendingJoinRequest) => boolean,
  shouldAdopt: (row: PendingJoinRequest, adopted: readonly PendingJoinRequest[]) => boolean = () => true,
): Promise<PendingJoinRequest[]> {
  const owner = accountKey(account);
  const claimed: PendingJoinRequest[] = [];
  await changeLegacyRows(groupId, async (store, oldKey, row) => {
    const key = requestKey(owner, row.eventId);
    const exists = await promisifyRequest(store.getKey(key));
    if (!canClaim(row)) return;
    if (exists === undefined && !isPendingJoinRequestExpired(row, Date.now()) && shouldAdopt(row, claimed)) {
      store.put(row, key);
      claimed.push(row);
    }
    store.delete(oldKey);
  });
  return claimed;
}

/** Used when the group has no other local owner that could claim its legacy rows. */
export async function clearLegacyPendingJoinRequestsForGroup(groupId: string): Promise<void> {
  await changeLegacyRows(groupId, async (store, key) => { store.delete(key); });
}

/** A wipe with no other local group owner also removes unclaimed legacy data. */
export async function clearLegacyPendingJoinRequests(): Promise<void> {
  await settleCleanup([joinRequestStore, seenRumorStore].map((db) => db('readwrite', (store) => {
    store.delete(legacyRange());
    return promisifyRequest(store.transaction);
  })));
}

export async function clearAccountPendingJoinRequests(account: string): Promise<void> {
  const range = accountRange(account);
  const clearOwned = (db: UseStore) => db('readwrite', (store) => {
    store.delete(range);
    return promisifyRequest(store.transaction);
  });
  await settleCleanup([clearOwned(joinRequestStore), clearOwned(seenRumorStore)]);
}

/** Device-wide reset. Also clears any unclaimed legacy rows and replay IDs. */
export async function clearAllPendingJoinRequests(): Promise<void> {
  await settleCleanup([clear(joinRequestStore), clear(seenRumorStore)]);
}

/** Most remembered rumor IDs per receiving account; legacy bare marks are outside the cap. */
export const SEEN_JOIN_REQUEST_CAP = 512;

export async function hasSeenJoinRequestRumor(account: string, rumorId: string): Promise<boolean> {
  if ((await get<number>(requestKey(account, rumorId), seenRumorStore)) !== undefined) return true;
  // Pre-account-scoping seen marks are bare string keys with no owner. They were device-wide then, so they still count
  // as seen here until the last-owner wipe removes them; `forgetJoinRequestRumorsSeen` drops them too.
  return (await get<number>(rumorId, seenRumorStore)) !== undefined;
}

/**
 * Forget undecided requests dropped on demotion so a later promotion can recover them.
 * Also deletes the device-wide bare legacy key for each id.
 */
export async function forgetJoinRequestRumorsSeen(account: string, rumorIds: readonly string[]): Promise<void> {
  await delMany([...rumorIds.map((id) => requestKey(account, id)), ...rumorIds], seenRumorStore);
}

/** Remember the first time and prune the oldest IDs in one transaction. */
export async function markJoinRequestRumorSeen(account: string, rumorId: string, now: number): Promise<void> {
  const key = requestKey(account, rumorId);
  const range = accountRange(account);
  await seenRumorStore('readwrite', async (store) => {
    if (await promisifyRequest(store.getKey(key)) === undefined) {
      store.put(now, key);
      const [keys, times] = await Promise.all([
        promisifyRequest(store.getAllKeys(range)) as Promise<[string, string][]>,
        promisifyRequest<number[]>(store.getAll(range)),
      ]);
      if (keys.length > SEEN_JOIN_REQUEST_CAP) {
        const oldest = keys.map((id, i) => ({ id, at: times[i] }))
          .filter(({ id }) => id[1] !== rumorId)
          .sort((a, b) => a.at - b.at);
        for (const { id } of oldest.slice(0, keys.length - SEEN_JOIN_REQUEST_CAP)) store.delete(id);
      }
    }
    await promisifyRequest(store.transaction);
  });
}
