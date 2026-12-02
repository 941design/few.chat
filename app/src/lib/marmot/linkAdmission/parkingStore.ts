/**
 * Parking store (module `tombstones-parking`; AC-SEC-5). Holds admin-channel messages that failed the admin check
 * but may become valid when the group's admin list changes, so a promotion that overtakes its message is not lost.
 *
 * WHAT to park is decided by the inbound handler (S10: receiver is a member of `groupId` AND the seal author is a
 * current member; everything else is dropped silently) and WHEN to release is decided on an admin-list change (S12).
 * This module is only the bounded container:
 *
 *   - at most `MAX_PARKED_ADMIN_MESSAGES` (200) rows per account;
 *   - at most `MAX_PARKED_PER_AUTHOR` (20) rows per seal author;
 *   - each row expires `PARKED_TTL_MS` (24 h) after receipt;
 *   - overflow of the per-author quota evicts that author's OWN oldest row first; when the ACCOUNT is full, the victim
 *     is always the oldest row of the author holding the most rows (ties between equally heavy authors: the oldest
 *     row overall, so the choice is deterministic). The sender is the victim only when it is itself the heaviest
 *     author or tied for heaviest, so a newcomer's 3-part handover is never sacrificed to protect a flooder.
 *
 * Because every quota is applied per author before the account cap, one author (a flood of 1 000) can never hold more
 * than 20 rows and so can never push another author's parked `link-handover` out; the account cap only matters once
 * at least 10 distinct authors are parked, and then it trims the heaviest author, not the lightest.
 *
 * `allowed` (optional) is evaluated INSIDE the storage transaction before anything is written: a `park` in flight when
 * the session's account is cleared (S10/S12 wire a session-bound predicate) resolves `rejected: not-allowed` and
 * commits nothing under the old account.
 *
 * `park` is idempotent on `(author, sourceId)`: a redelivery of the same wrap is a `duplicate`, not a second row.
 * Pubkeys are lowercased at this boundary; invalid input resolves with outcome `rejected` + a reason code (the inbox
 * handler must never reject on bad input); only a local storage failure rejects. Parked payloads may contain a link
 * private key (D-S1V): this module never logs, and its results carry reason codes and counts only.
 */
import type { AdminMessage } from './adminChannel';
import { PARKED_TTL_MS, createIdbParkingPort, parkedKey, type ParkedKey, type ParkedMessage, type ParkedRef, type ParkingIdbPort } from './parkingIdbPort';

export type { ParkedMessage, ParkedRef } from './parkingIdbPort';

export const MAX_PARKED_ADMIN_MESSAGES = 200;
export const MAX_PARKED_PER_AUTHOR = 20;
/** Each parked message expires this long after receipt (defined beside the whole-store sweep in the port). */
export { PARKED_TTL_MS };

const HEX64 = /^[0-9a-f]{64}$/;

export interface ParkInput {
  /** Seal author (hex pubkey, any case; stored lowercase). */
  author: string;
  groupId: string;
  message: AdminMessage;
  /** Id of the delivery this came from (wrap / rumor id); a repeat of `(author, sourceId)` is a `duplicate`. */
  sourceId: string;
}

export type ParkRejectReason = 'invalid-author' | 'invalid-group' | 'invalid-source' | 'invalid-message' | 'not-allowed';

export type ParkResult =
  | { outcome: 'parked'; evicted: number }
  | { outcome: 'duplicate' }
  | { outcome: 'rejected'; reason: ParkRejectReason };

export interface ParkingStore {
  park(input: ParkInput): Promise<ParkResult>;
  /** Unexpired parked messages of one group, oldest receipt first (S12 re-evaluates them on an admin-list change). */
  listForGroup(groupId: string): Promise<ParkedMessage[]>;
  /** Removes released or dropped rows; absent rows are fine. */
  remove(refs: readonly ParkedRef[]): Promise<void>;
  /** Drops every expired row of EVERY local account (expiry must not depend on who is signed in); resolves the count. */
  prune(now?: number): Promise<number>;
}

export interface ParkingStoreDeps {
  /** Lowercase-normalised account the port is scoped to (its key prefix). */
  account: string;
  port: ParkingIdbPort;
  now?: () => number;
  /** Test seams for the quotas; production uses the exported constants. */
  maxPerAccount?: number;
  maxPerAuthor?: number;
  /** Evaluated inside the `park` transaction before any write; `false` commits nothing (`rejected: not-allowed`). */
  allowed?: () => boolean;
}

/** The production store of one account over IndexedDB. */
export function createAccountParkingStore(account: string, overrides: Partial<Omit<ParkingStoreDeps, 'account' | 'port'>> = {}): ParkingStore {
  return createParkingStore({ account, port: createIdbParkingPort(account), ...overrides });
}

const expired = (key: ParkedKey, at: number) => at >= key[2] + PARKED_TTL_MS;

function byAge(a: ParkedKey, b: ParkedKey): number {
  return a[2] - b[2] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0);
}

export function createParkingStore(deps: ParkingStoreDeps): ParkingStore {
  if (typeof deps?.account !== 'string' || deps.account === '') throw new TypeError('createParkingStore: "account" is required');
  if (!deps.port) throw new TypeError('createParkingStore: "port" is required');
  const { port } = deps;
  const account = deps.account.toLowerCase();
  const now = deps.now ?? Date.now;
  const perAccount = deps.maxPerAccount ?? MAX_PARKED_ADMIN_MESSAGES;
  const perAuthor = deps.maxPerAuthor ?? MAX_PARKED_PER_AUTHOR;
  if (!Number.isInteger(perAccount) || perAccount < 1 || !Number.isInteger(perAuthor) || perAuthor < 1) {
    throw new RangeError('createParkingStore: quotas must be positive integers');
  }

  return {
    async park(input) {
      const author = typeof input?.author === 'string' ? input.author.toLowerCase() : '';
      if (!HEX64.test(author)) return { outcome: 'rejected', reason: 'invalid-author' };
      if (typeof input.groupId !== 'string' || input.groupId === '') return { outcome: 'rejected', reason: 'invalid-group' };
      if (typeof input.sourceId !== 'string' || input.sourceId === '') return { outcome: 'rejected', reason: 'invalid-source' };
      const message = input.message;
      if (typeof message !== 'object' || message === null || typeof message.type !== 'string' || message.groupId !== input.groupId) {
        return { outcome: 'rejected', reason: 'invalid-message' };
      }
      const receivedAt = now();
      const ref: ParkedRef = { author, receivedAt, sourceId: input.sourceId };
      const key = parkedKey(account, ref);

      return port.apply((existing) => {
        if (deps.allowed && !deps.allowed()) return { remove: [], result: { outcome: 'rejected', reason: 'not-allowed' } as ParkResult };
        const remove: ParkedKey[] = existing.filter((k) => expired(k, receivedAt));
        const gone = new Set(remove);
        const live = existing.filter((k) => !gone.has(k));
        if (live.some((k) => k[1] === author && k[3] === input.sourceId)) return { remove, result: { outcome: 'duplicate' } as ParkResult };

        // Per-author quota first: the author's own oldest rows make room for the author's new one.
        const own = live.filter((k) => k[1] === author).sort(byAge);
        let evicted = 0;
        while (own.length >= perAuthor) {
          const oldest = own.shift()!;
          remove.push(oldest);
          gone.add(oldest);
          evicted++;
        }
        // Account quota: only reachable with many distinct authors.
        const rest = live.filter((k) => !gone.has(k));
        while (rest.length + 1 > perAccount) {
          // Heaviest author loses its oldest row; the sender is a candidate only through its own row count.
          const counts = new Map<string, number>();
          for (const k of rest) counts.set(k[1], (counts.get(k[1]) ?? 0) + 1);
          const most = Math.max(...counts.values());
          const victim = rest.filter((k) => counts.get(k[1]) === most).sort(byAge)[0];
          rest.splice(rest.indexOf(victim), 1);
          remove.push(victim);
          evicted++;
        }
        const value: ParkedMessage = { ...ref, groupId: input.groupId, message };
        return { remove, insert: { key, value }, result: { outcome: 'parked', evicted } as ParkResult };
      });
    },

    async listForGroup(groupId) {
      const at = now();
      // Lapsed rows may hold link private keys: drop them from disk now rather than waiting for a `prune` call.
      await port.apply((existing) => {
        const remove = existing.filter((k) => expired(k, at));
        return { remove, result: remove.length };
      });
      return (await port.list())
        .filter((row) => row.groupId === groupId && at < row.receivedAt + PARKED_TTL_MS)
        .sort((a, b) => a.receivedAt - b.receivedAt || (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0));
    },

    async remove(refs) {
      // Malformed refs cannot name a stored row: skip them rather than reject (a non-string author would throw).
      if (!Array.isArray(refs)) return;
      const valid = refs.filter(
        (ref) => typeof ref?.author === 'string' && typeof ref.sourceId === 'string' && typeof ref.receivedAt === 'number' && Number.isFinite(ref.receivedAt),
      );
      if (valid.length === 0) return;
      await port.remove(valid.map((ref) => parkedKey(account, { ...ref, author: ref.author.toLowerCase() })));
    },

    async prune(at = now()) {
      return port.pruneAll(at);
    },
  };
}
