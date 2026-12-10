/**
 * Tombstone store (module `tombstones-parking`, seam `TombstoneStore`; AC-SEC-5, AC-ADM-4/5/7/8, AC-SEC-4/9).
 *
 * A tombstone records that a link, or one requester's request on a link, was resolved, so a late or replayed message
 * can never revive it. Three kinds, each scoped by `groupId` (another group's nonce is never affected):
 *   - `deleted`  `(groupId, nonce)`               a deleted link; suppresses every request on it
 *   - `denied`   `(groupId, nonce, requester)`    a denied request
 *   - `approved` `(groupId, nonce, requester)`    an approved request
 *
 * Lifetime (Terminology): kept until `expiresAt + 2 d`, where `expiresAt` is the link's expiry, or
 * `receivedAt + 24 h` when the link record is unknown (`tombstoneExpiryBasis`). A lapsed tombstone is invisible to
 * every query and removed by `prune` (and opportunistically by `add`).
 *
 * Cap: at most `MAX_TOMBSTONES_PER_GROUP` (default 500) entries per group, COUNTING the group's expired-record
 * stubs, which live in the link store (`few-invite-links`, decision D-S8). Overflow evicts the oldest-expiring entry
 * first, tombstone or stub. Stubs are listed, removed and pruned ONLY through the exported link-records functions
 * (`listExpiredStubs`, `removeExpiredStub`, `pruneExpiredStubs`), which only ever touch a record still flagged as a
 * stub: eviction never deletes a live link record.
 *
 * Merge: inserting an existing key keeps the LONGER lifetime (`max(expiresAt)`), which makes insertion idempotent
 * and commutative (AC-HAND-1, AC-XINV-3). The lifetime bound is enforced HERE: `add` clamps every incoming
 * `expiresAt` to `now + 24 h` (untrusted handover / `link-deleted` values included) and rejects negative or
 * non-finite values. The clamp bounds EVERY tombstone's lifetime to `now + 24 h + 2 d`, so a planted far-future entry
 * cannot hold a cap slot indefinitely. It does NOT stop a current admin from filling the cap with fresh entries and
 * evicting honest ones: that is accepted because admins are trusted (AC-SEC-1); see spec.md "Privacy Acknowledgements".
 *
 * `allowed` (optional) is evaluated inside the storage transaction before any write: an `add` in flight when the
 * session's account is cleared (S10/S12 wire a session-bound predicate) resolves `rejected: not-allowed` and commits
 * nothing under the old account. `prune` sweeps EVERY local account (expiry never depends on who is signed in).
 *
 * Pubkeys are lowercased at this boundary. Every method resolves for invalid input (`add` returns outcome
 * `rejected` with a reason code) and rejects only for a local storage failure. This module never logs.
 */
import { DAY_MS, EXPIRED_STUB_RETENTION_MS, listExpiredStubs, pruneExpiredStubs, removeExpiredStub, type ExpiredStubRef } from '../inviteLinkStorage';
import { createIdbTombstonePort, type Tombstone, type TombstoneIdbPort, type TombstoneKind } from './tombstoneIdbPort';

export type { Tombstone, TombstoneKind } from './tombstoneIdbPort';

/** Per-group cap, expired-record stubs included. */
export const MAX_TOMBSTONES_PER_GROUP = 500;

/** How long a tombstone outlives its `expiresAt` (the same constant the link store uses for stubs, D-S8). */
export const TOMBSTONE_RETENTION_MS = EXPIRED_STUB_RETENTION_MS;

/** Assumed link window when the link record is unknown: `receivedAt + 24 h`. */
export const UNKNOWN_LINK_WINDOW_MS = DAY_MS;

/** A usable storage key part: IndexedDB rejects a non-string group id with a `DataError`, which must never escape. */
const isGroupId = (groupId: unknown): groupId is string => typeof groupId === 'string';

const HEX64 = /^[0-9a-f]{64}$/;
const KINDS: readonly TombstoneKind[] = ['deleted', 'denied', 'approved'];

/** The prune basis for a new tombstone: the link's `expiresAt` when its record is known, else `receivedAt + 24 h`. */
export function tombstoneExpiryBasis(link: { expiresAt: number } | undefined, receivedAt: number): number {
  return link !== undefined && Number.isFinite(link.expiresAt) ? link.expiresAt : receivedAt + UNKNOWN_LINK_WINDOW_MS;
}

/** The instant a tombstone stops existing: `expiresAt + 2 d`. */
export function tombstoneLapsesAt(tombstone: Pick<Tombstone, 'expiresAt'>): number {
  return tombstone.expiresAt + TOMBSTONE_RETENTION_MS;
}

/** Link-records port (D-S8). The default binds the exported `inviteLinkStorage` functions. */
export interface ExpiredStubPort {
  list(groupId: string): Promise<ExpiredStubRef[]>;
  /** Removes the record only while it is still an expired-record stub; resolves `false` for a live record or none. */
  remove(nonce: string): Promise<boolean>;
  pruneExpired(now: number): Promise<number>;
}

function makeStubPort(account?: string): ExpiredStubPort {
  return {
    list: (groupId) => listExpiredStubs(groupId, account),
    remove: (nonce) => removeExpiredStub(nonce, account),
    pruneExpired: (now) => pruneExpiredStubs(now, account),
  };
}

export const linkRecordStubPort = makeStubPort();

export interface NewTombstone {
  kind: TombstoneKind;
  groupId: string;
  nonce: string;
  /** Required for `denied` / `approved`; ignored for `deleted`. */
  requester?: string;
  /** Prune basis, see `tombstoneExpiryBasis`. */
  expiresAt: number;
  /** `approved` only: the Add was observed (see `Tombstone.addObserved`). Merge is a union: a stored `true` is never cleared. */
  addObserved?: boolean;
}

export type TombstoneRejectReason = 'invalid-kind' | 'invalid-group' | 'invalid-nonce' | 'invalid-requester' | 'invalid-expiry' | 'not-allowed';

export type AddTombstoneResult =
  | { outcome: 'added' | 'merged' | 'unchanged'; evictedTombstones: number; evictedStubs: number }
  /** `evicted`: the cap dropped the incoming entry itself (it is the oldest-expiring): nothing of it is stored. */
  | { outcome: 'evicted'; evictedTombstones: number; evictedStubs: number }
  /** `expired`: already past `expiresAt + 2 d`, nothing stored. `rejected`: malformed input, nothing stored. */
  | { outcome: 'expired' }
  | { outcome: 'rejected'; reason: TombstoneRejectReason };

/** Every `add` outcome (the discriminant of `AddTombstoneResult`). */
export type AddTombstoneOutcome = AddTombstoneResult['outcome'];

/**
 * True exactly when the tombstone is now held: `added`, `merged`, `unchanged`. `evicted`, `rejected` and `expired`
 * mean nothing of it is stored. The `Record` forces every outcome to be classified at compile time.
 */
export function isStored(result: Pick<AddTombstoneResult, 'outcome'>): boolean {
  return STORED_OUTCOMES[result.outcome] === true;
}

const STORED_OUTCOMES: Record<AddTombstoneOutcome, boolean> = {
  added: true,
  merged: true,
  unchanged: true,
  evicted: false,
  rejected: false,
  expired: false,
};

export interface TombstoneStore {
  /** Idempotent, commutative insert; enforces the lifetime rule and the per-group cap. */
  add(tombstone: NewTombstone): Promise<AddTombstoneResult>;
  /**
   * True when `(groupId, nonce)` is deleted or, with a `requester`, when `(groupId, nonce, requester)` is denied or
   * approved: i.e. "a request on this triple must never yield a pending row".
   */
  has(groupId: string, nonce: string, requester?: string): Promise<boolean>;
  isDeleted(groupId: string, nonce: string): Promise<boolean>;
  isDenied(groupId: string, nonce: string, requester: string): Promise<boolean>;
  isApproved(groupId: string, nonce: string, requester: string): Promise<boolean>;
  /** The group's live tombstones in a deterministic order (kind, nonce, requester): the handover payload (AC-HAND-1). */
  listForHandover(groupId: string): Promise<Tombstone[]>;
  /**
   * Records, on the live `approved` tombstone of the triple, that the Add was observed (durable, N-S4). Idempotent;
   * resolves whether a live tombstone exists (false: nothing to flag, nothing written).
   */
  markAddObserved(groupId: string, nonce: string, requester: string): Promise<boolean>;
  /** True when the live `approved` tombstone of the triple carries the durable Add-observed flag. */
  isAddObserved(groupId: string, nonce: string, requester: string): Promise<boolean>;
  /** Removes one `approved` tombstone; resolves whether one existed. Never touches a denial or deletion. */
  removeApproval(groupId: string, nonce: string, requester: string): Promise<boolean>;
  /** Enforces the per-group cap (tombstones + stubs) without inserting: S4/S5 call it after inserting a stub. */
  enforceCap(groupId: string): Promise<{ evictedTombstones: number; evictedStubs: number }>;
  /** Drops every lapsed tombstone of EVERY local account (whole-store sweep) and every lapsed expired-record stub (through link-records). */
  prune(now?: number): Promise<{ tombstones: number; stubs: number }>;
}

export interface TombstoneStoreDeps {
  /** Account-scoped storage; production passes `createIdbTombstonePort(account)`. */
  port: TombstoneIdbPort;
  stubs?: ExpiredStubPort;
  now?: () => number;
  /** Test seam for the cap; production uses `MAX_TOMBSTONES_PER_GROUP`. */
  maxPerGroup?: number;
  /** Evaluated inside the `add` transaction before any write; `false` commits nothing (`rejected: not-allowed`). */
  allowed?: () => boolean;
}

/** The production store of one account over IndexedDB. */
export function createAccountTombstoneStore(account: string, overrides: Partial<Omit<TombstoneStoreDeps, 'port'>> = {}): TombstoneStore {
  return createTombstoneStore({ port: createIdbTombstonePort(account), stubs: makeStubPort(account), ...overrides });
}

function identity(t: Pick<Tombstone, 'kind' | 'nonce' | 'requester'>): string {
  return `${t.kind}\u0000${t.nonce}\u0000${t.requester ?? ''}`;
}

function compareTombstones(a: Tombstone, b: Tombstone): number {
  const left = identity(a);
  const right = identity(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalize(input: NewTombstone): { tombstone: Tombstone } | { reason: TombstoneRejectReason } {
  if (!KINDS.includes(input?.kind)) return { reason: 'invalid-kind' };
  if (typeof input.groupId !== 'string' || input.groupId === '') return { reason: 'invalid-group' };
  if (typeof input.nonce !== 'string' || input.nonce === '') return { reason: 'invalid-nonce' };
  if (typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt) || input.expiresAt < 0) return { reason: 'invalid-expiry' };
  const base = { kind: input.kind, groupId: input.groupId, nonce: input.nonce, expiresAt: input.expiresAt };
  if (input.kind === 'deleted') return { tombstone: base };
  const requester = typeof input.requester === 'string' ? input.requester.toLowerCase() : '';
  if (!HEX64.test(requester)) return { reason: 'invalid-requester' };
  return { tombstone: { ...base, requester, ...(input.kind === 'approved' && input.addObserved === true ? { addObserved: true } : {}) } };
}

export function createTombstoneStore(deps: TombstoneStoreDeps): TombstoneStore {
  if (!deps?.port) throw new TypeError('createTombstoneStore: "port" is required');
  const { port } = deps;
  const stubs = deps.stubs ?? linkRecordStubPort;
  const now = deps.now ?? Date.now;
  const cap = deps.maxPerGroup ?? MAX_TOMBSTONES_PER_GROUP;
  if (!Number.isInteger(cap) || cap < 1) throw new RangeError('createTombstoneStore: "maxPerGroup" must be a positive integer');

  const alive = (t: Tombstone, at: number) => at < tombstoneLapsesAt(t);

  async function liveOf(groupId: string): Promise<Tombstone[]> {
    const at = now();
    return (await port.read(groupId)).filter((t) => alive(t, at));
  }

  async function has(groupId: string, nonce: string, requester?: string): Promise<boolean> {
    if (!isGroupId(groupId)) return false;
    const who = typeof requester === 'string' ? requester.toLowerCase() : undefined;
    return (await liveOf(groupId)).some((t) => t.nonce === nonce && (t.kind === 'deleted' || (who !== undefined && t.requester === who)));
  }

  /** Cap: tombstones + stubs, oldest-expiring first (ties: stable by identity / nonce). Live records are not candidates. */
  function applyCap(next: Tombstone[], liveStubs: ExpiredStubRef[]): { next: Tombstone[]; dropped: Set<Tombstone>; evictStubs: string[] } {
    const overflow = next.length + liveStubs.length - cap;
    const evictStubs: string[] = [];
    const dropped = new Set<Tombstone>();
    if (overflow <= 0) return { next, dropped, evictStubs };
    const candidates = [
      ...next.map((t) => ({ expiresAt: t.expiresAt, order: `0${identity(t)}`, tombstone: t as Tombstone | undefined, nonce: '' })),
      ...liveStubs.map((s) => ({ expiresAt: s.expiresAt, order: `1${s.nonce}`, tombstone: undefined, nonce: s.nonce })),
    ].sort((a, b) => a.expiresAt - b.expiresAt || (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
    for (const v of candidates.slice(0, overflow)) {
      if (v.tombstone) dropped.add(v.tombstone);
      else evictStubs.push(v.nonce);
    }
    return { next: next.filter((t) => !dropped.has(t)), dropped, evictStubs };
  }

  async function liveStubsOf(groupId: string, at: number): Promise<ExpiredStubRef[]> {
    return (await stubs.list(groupId)).filter((s) => at < s.expiresAt + TOMBSTONE_RETENTION_MS);
  }

  async function removeStubs(nonces: string[]): Promise<number> {
    let removed = 0;
    for (const nonce of nonces) if (await stubs.remove(nonce)) removed++;
    return removed;
  }

  return {
    async add(input) {
      const checked = normalize(input);
      if ('reason' in checked) return { outcome: 'rejected', reason: checked.reason };
      const at = now();
      // The lifetime bound is the store's own invariant: never trust the caller to have clamped.
      const incoming: Tombstone = { ...checked.tombstone, expiresAt: Math.min(checked.tombstone.expiresAt, at + UNKNOWN_LINK_WINDOW_MS) };
      if (!alive(incoming, at)) return { outcome: 'expired' };

      // Stubs share the cap (D-S8) but live in another database: read them first, evict the chosen ones afterwards.
      const liveStubs = await liveStubsOf(incoming.groupId, at);

      type AddDecision =
        | { blocked: true }
        | { blocked: false; outcome: 'added' | 'merged' | 'unchanged' | 'evicted'; evictedTombstones: number; evictStubs: string[] };
      const decision = await port.mutate<AddDecision>(incoming.groupId, (current) => {
        if (deps.allowed && !deps.allowed()) return { next: null, result: { blocked: true } };
        const kept = current.filter((t) => alive(t, at));
        const lapsed = kept.length !== current.length;
        const key = identity(incoming);
        const existing = kept.find((t) => identity(t) === key);
        let outcome: 'added' | 'merged' | 'unchanged';
        let next: Tombstone[];
        if (!existing) {
          outcome = 'added';
          next = [...kept, incoming];
        } else if (incoming.expiresAt > existing.expiresAt || (incoming.addObserved === true && existing.addObserved !== true)) {
          // Union merge: the longer lifetime wins and an observed Add is never forgotten.
          outcome = 'merged';
          next = kept.map((t) => (t === existing
            ? { ...t, expiresAt: Math.max(t.expiresAt, incoming.expiresAt), ...(incoming.addObserved === true || t.addObserved === true ? { addObserved: true } : {}) }
            : t));
        } else {
          outcome = 'unchanged';
          next = kept;
        }

        const capped = applyCap(next, liveStubs);
        const evictedTombstones = capped.dropped.size;
        const selfEvicted = [...capped.dropped].some((t) => identity(t) === key);
        next = capped.next;
        const evictStubs = capped.evictStubs;
        const changed = outcome !== 'unchanged' || lapsed || evictedTombstones > 0;
        return {
          next: changed ? next : null,
          result: { blocked: false, outcome: selfEvicted ? ('evicted' as const) : outcome, evictedTombstones, evictStubs },
        };
      });

      if (decision.blocked) return { outcome: 'rejected', reason: 'not-allowed' };
      const evictedStubs = await removeStubs(decision.evictStubs);
      return { outcome: decision.outcome, evictedTombstones: decision.evictedTombstones, evictedStubs };
    },

    has,
    isDeleted: (groupId, nonce) => has(groupId, nonce),
    async isDenied(groupId, nonce, requester) {
      if (!isGroupId(groupId)) return false;
      const who = String(requester).toLowerCase();
      return (await liveOf(groupId)).some((t) => t.kind === 'denied' && t.nonce === nonce && t.requester === who);
    },
    async isApproved(groupId, nonce, requester) {
      if (!isGroupId(groupId)) return false;
      const who = String(requester).toLowerCase();
      return (await liveOf(groupId)).some((t) => t.kind === 'approved' && t.nonce === nonce && t.requester === who);
    },

    async listForHandover(groupId) {
      if (!isGroupId(groupId)) return [];
      return (await liveOf(groupId)).sort(compareTombstones);
    },

    async markAddObserved(groupId, nonce, requester) {
      if (!isGroupId(groupId)) return false;
      const who = String(requester).toLowerCase();
      const at = now();
      return port.mutate(groupId, (current) => {
        // Same in-transaction gate as `add`: a cleared account must not be written to.
        if (deps.allowed && !deps.allowed()) return { next: null, result: false };
        const kept = current.filter((t) => alive(t, at));
        const target = kept.find((t) => t.kind === 'approved' && t.nonce === nonce && t.requester === who);
        if (!target) return { next: kept.length !== current.length ? kept : null, result: false };
        if (target.addObserved === true) return { next: kept.length !== current.length ? kept : null, result: true };
        return { next: kept.map((t) => (t === target ? { ...t, addObserved: true } : t)), result: true };
      });
    },

    async isAddObserved(groupId, nonce, requester) {
      if (!isGroupId(groupId)) return false;
      const who = String(requester).toLowerCase();
      return (await liveOf(groupId)).some((t) => t.kind === 'approved' && t.nonce === nonce && t.requester === who && t.addObserved === true);
    },

    async removeApproval(groupId, nonce, requester) {
      if (!isGroupId(groupId)) return false;
      const who = String(requester).toLowerCase();
      const at = now();
      return port.mutate(groupId, (current) => {
        // Report only on LIVE entries, and drop lapsed ones in the same write.
        const live = current.filter((t) => alive(t, at));
        const kept = live.filter((t) => !(t.kind === 'approved' && t.nonce === nonce && t.requester === who));
        const existed = kept.length !== live.length;
        return { next: existed || live.length !== current.length ? kept : null, result: existed };
      });
    },

    async enforceCap(groupId) {
      if (!isGroupId(groupId)) return { evictedTombstones: 0, evictedStubs: 0 };
      const at = now();
      const liveStubs = await liveStubsOf(groupId, at);
      const decision = await port.mutate(groupId, (current) => {
        const kept = current.filter((t) => alive(t, at));
        const capped = applyCap(kept, liveStubs);
        const changed = capped.dropped.size > 0 || kept.length !== current.length;
        return { next: changed ? capped.next : null, result: { evictedTombstones: capped.dropped.size, evictStubs: capped.evictStubs } };
      });
      return { evictedTombstones: decision.evictedTombstones, evictedStubs: await removeStubs(decision.evictStubs) };
    },

    async prune(at = now()) {
      return { tombstones: await port.pruneAll(at), stubs: await stubs.pruneExpired(at) };
    },
  };
}
