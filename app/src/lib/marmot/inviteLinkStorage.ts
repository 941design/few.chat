/**
 * IndexedDB-backed invite link storage using idb-keyval.
 *
 * Link copies are keyed by receiving account and nonce. A legacy nonce key
 * remains readable only by the owner recorded on it.
 */

import { settleCleanup } from '@/src/lib/settleCleanup';
import { createStore, get, set, del, entries, clear, promisifyRequest } from 'idb-keyval';
import { MAX_REPLICATED_RELAYS, MAX_REPLICATED_RELAY_URL_LENGTH, isRelayUrl } from './linkAdmission/relayLimits';

/** One day in milliseconds — the fixed (non-configurable) invite-link lifetime. */
export const DAY_MS = 86_400_000;

export interface InviteLink {
  /** Hex nonce — primary key */
  nonce: string;
  /** Group this link belongs to */
  groupId: string;
  /** Local receiving account. The maker is recorded separately in `makerPubkey`. */
  ownerPubkey?: string;
  /** When the link was created (Unix ms) */
  createdAt: number;
  /**
   * When the link stops admitting new join requests (Unix ms). Typed
   * required — every write this app performs from now on sets it at
   * creation (createdAt + DAY_MS) or via `migrateInviteLinks`. A record
   * already on disk from before this field existed will NOT actually carry
   * it at runtime despite the type; every read site MUST go through
   * `isExpired`'s `?? (createdAt + DAY_MS)` fallback rather than trusting
   * the type-level guarantee.
   */
  expiresAt: number;
  /**
   * Count of approved join requests that referenced this link's nonce. An
   * approval-event tally, not a live-membership figure — incremented only
   * on successful approval, never derived from group state.
   */
  usageCount: number;
  /** Whether the sweep has already stamped this link's expiry notification. */
  expiryNotified: boolean;
  /** Whether the admin has opened/acknowledged this link's expiry notification. */
  expiryAcknowledged: boolean;
  /** Human-readable label (optional, for admin's own tracking) */
  label?: string;
  /** Whether requests referencing this nonce are silently ignored */
  muted: boolean;
  /**
   * Link private key (lowercase hex). Optional on the type because records
   * written before cross-admin admission, and expired stubs, do not carry it.
   * Never part of the relay backup (BackupPayload is a fixed whitelist).
   */
  privateKey?: string;
  /** Link relay set: the link maker's inbox relay URLs captured at creation. */
  relays?: string[];
  /** Pubkey (lowercase hex) of the admin who created the link. */
  makerPubkey?: string;
  /**
   * Id (lowercase hex) of the link-key 10050 the maker published. Lets the deletion request carry an `e` tag
   * beside its `a` coordinate. Optional: older records, co-admins that never learned the id, and stubs lack it.
   */
  relayListEventId?: string;
  /**
   * Marks an expired-record stub: identity + createdAt + expiresAt only, no
   * private key. A stub is never re-inserted or re-dated by later messages.
   */
  expiredStub?: true;
  /**
   * Set on an expired stub left by an account's removal of a link whose nonce still has a shared ownerless row. The stub
   * rejects the link for that account, stops the claim from re-copying the row, and is hidden from the account's link
   * list; it is pruned with the normal stub retention.
   */
  removed?: true;
}

/** Name of the seam type consumed by link-key, admin-channel and handover code. */
export type LinkRecord = InviteLink;

/** A stub left behind for an expired link; carries no private key. */
export type ExpiredLinkStub = InviteLink & { expiredStub: true; privateKey?: undefined; relays?: undefined };

/**
 * How long a stub is kept beyond its `expiresAt` (tombstone lifetime rule:
 * `expiresAt + 2 d`). Pruning itself belongs to the tombstone store.
 */
export const EXPIRED_STUB_RETENTION_MS = 2 * DAY_MS;

/**
 * A stored link as the UI holds it: the record without its link private key. The key is a capability secret that only the
 * link-admission service may read; React state, props and devtools never carry it.
 */
export type InviteLinkView = Omit<InviteLink, 'privateKey'>;

export function toKeyFreeLinkView(link: InviteLink): InviteLinkView {
  const { privateKey: _privateKey, ...view } = link;
  return view;
}

/** True for a record that still holds its link private key (a legacy keyless record or a stub does not). Never returns the key. */
export function holdsLinkKey(link: Pick<InviteLink, 'privateKey'>): boolean {
  return typeof link.privateKey === 'string' && link.privateKey.length > 0;
}

export function isExpiredStub(link: Pick<InviteLink, 'expiredStub'>): boolean {
  return link.expiredStub === true;
}

// ---------------------------------------------------------------------------
// IDB store
// ---------------------------------------------------------------------------

const inviteLinkStore = createStore('few-invite-links', 'links');

type InviteLinkKey = string | [string, string];

const linkKey = (nonce: string, account?: string): InviteLinkKey => account ? [account.toLowerCase(), nonce] : nonce;
const belongsTo = (link: InviteLink | undefined, account: string) => link?.ownerPubkey?.toLowerCase() === account.toLowerCase();
const expiredCopy = (link: InviteLink, expiresAt: number): ExpiredLinkStub => {
  const { privateKey: _key, relays: _relays, relayListEventId: _event, ...rest } = link;
  return { ...rest, expiresAt, expiredStub: true };
};

async function keyForStoredLink(nonce: string, account?: string): Promise<InviteLinkKey> {
  const key = linkKey(nonce, account);
  if (!account || await get<InviteLink>(key, inviteLinkStore)) return key;
  return belongsTo(await get<InviteLink>(nonce, inviteLinkStore), account) ? nonce : key;
}

async function linkEntries(account?: string, includeShadowed = false): Promise<Array<[InviteLinkKey, InviteLink]>> {
  const stored = await entries<InviteLinkKey, InviteLink>(inviteLinkStore);
  if (!account) return stored.filter(([key]) => typeof key === 'string');
  const owner = account.toLowerCase();
  const scoped = stored.filter(([key]) => Array.isArray(key) && key[0] === owner);
  const scopedNonces = new Set(scoped.map(([, record]) => record.nonce));
  return [...scoped, ...stored.filter(([key, record]) => typeof key === 'string' && belongsTo(record, owner) && (includeShadowed || !scopedNonces.has(record.nonce)))];
}

/**
 * Attribution of a group's legacy links. With `account`, a nonce this account holds its own scoped copy of is attributed to
 * it (the shared ownerless row stays ownerless so every other local admin can still copy it).
 */
export async function legacyInviteLinkOwners(groupId: string, account?: string): Promise<Map<string, string | undefined>> {
  const owners = new Map((await loadInviteLinks(groupId)).map(({ nonce, ownerPubkey }) => [nonce, ownerPubkey?.toLowerCase()]));
  if (account) {
    const scoped = (await linkEntries(account)).filter(([key]) => Array.isArray(key));
    for (const [, { nonce, groupId: group, removed }] of scoped) if (removed !== true && group === groupId && owners.has(nonce) && !owners.get(nonce)) owners.set(nonce, account.toLowerCase());
  }
  return owners;
}

/**
 * Give an account that was verified to actively administer the group its own account-scoped copy of each ownerless legacy
 * link. The shared nonce-keyed row is NOT stamped: it stays ownerless so every other verified local admin gets a copy too,
 * until `clearOwnerlessInviteLinks` removes it. An existing scoped row (live or stub) is never overwritten, and a row whose
 * stub retention has already passed is not copied (the sweep would only prune it again). `skipNonce` excludes nonces the
 * caller knows were deleted (live `deleted` tombstone). The shared row is stubbed (key dropped) when the link expires.
 */
export async function claimOwnerlessInviteLinks(groupId: string, account: string, allowed: () => boolean, skipNonce: (nonce: string) => boolean = () => false): Promise<void> {
  const ownerPubkey = account.toLowerCase();
  await inviteLinkStore('readwrite', async (store) => {
    const raw = await promisifyRequest<InviteLink[]>(store.getAll(IDBKeyRange.bound('', [], false, true)));
    for (const link of raw) {
      if (link.groupId !== groupId || link.ownerPubkey) continue;
      if (Date.now() >= (link.expiresAt ?? link.createdAt + DAY_MS) + EXPIRED_STUB_RETENTION_MS) continue;
      if (skipNonce(link.nonce)) continue;
      const key = linkKey(link.nonce, account);
      const current = await promisifyRequest<InviteLink | undefined>(store.get(key));
      if (!current && allowed()) store.put({ ...link, ownerPubkey }, key);
      // The account already holds this link as an expired stub: the shared row is the same expired link, so it loses its key too.
      else if (current?.expiredStub && !current.removed && current.groupId === groupId && isExpired(link, Date.now()) && allowed()) store.put(expiredCopy(link, link.expiresAt ?? link.createdAt + DAY_MS), link.nonce);
    }
    await promisifyRequest(store.transaction);
  });
}

export function createInviteLinkStore() {
  return inviteLinkStore;
}

// ---------------------------------------------------------------------------
// Expiry predicate
// ---------------------------------------------------------------------------

/**
 * The single expiry predicate every read site (join-request gate, manage
 * overlay, expiry sweep) must use instead of recomputing expiry inline.
 *
 * The `expiresAt ?? createdAt + DAY_MS` fallback is load-bearing: the
 * join-request gate resolves a link via a single `getInviteLink(nonce)` call
 * that never passes through `migrateInviteLinks`, so a legacy record with no
 * `expiresAt` must still evaluate correctly on its very first read.
 */
export function isExpired(link: Pick<InviteLink, 'expiresAt' | 'createdAt'> & { expiredStub?: true }, now: number): boolean {
  // An expired-record stub is expired regardless of its stored `expiresAt` (D-S8).
  if (link.expiredStub === true) return true;
  const effectiveExpiry = link.expiresAt ?? link.createdAt + DAY_MS;
  return now >= effectiveExpiry;
}

/**
 * True only for a record that may travel as a live wire link record: not expired (`isExpired`, which also covers
 * expired-record stubs), holding its `privateKey`, and with a non-empty `relays` list. A legacy keyless record that is
 * still within its window is NOT replicable (a receiver could not unwrap requests addressed to it). Senders filter with
 * this before calling the admin channel's `toWireLinkRecord`, which throws for a record that is not live.
 */
export function isReplicableLink(record: InviteLink, now: number): boolean {
  if (isExpired(record, now)) return false;
  if (record.expiredStub === true) return false;
  if (typeof record.privateKey !== 'string' || record.privateKey.length === 0) return false;
  return Array.isArray(record.relays) && record.relays.length > 0;
}

/**
 * Builds a freshly-created link record with the fixed one-day expiry window
 * and default usage/notification fields (AC-MODEL-2). The sole construction
 * site for a new `InviteLink` — `GenerateInviteLinkModal` calls this instead
 * of inlining `createdAt + DAY_MS` itself, so the creation-time contract has
 * exactly one implementation to keep correct and unit-test.
 */
export function buildNewInviteLink(params: {
  nonce: string;
  groupId: string;
  createdAt: number;
  label?: string;
  ownerPubkey?: string;
  privateKey?: string;
  relays?: string[];
  makerPubkey?: string;
  relayListEventId?: string;
}): InviteLink {
  const makerPubkey = (params.makerPubkey ?? params.ownerPubkey)?.toLowerCase();
  return {
    nonce: params.nonce,
    groupId: params.groupId,
    ...(params.ownerPubkey ? { ownerPubkey: params.ownerPubkey } : {}),
    createdAt: params.createdAt,
    expiresAt: params.createdAt + DAY_MS,
    usageCount: 0,
    expiryNotified: false,
    expiryAcknowledged: false,
    label: params.label,
    muted: false,
    ...(params.privateKey ? { privateKey: params.privateKey.toLowerCase() } : {}),
    ...(params.relays ? { relays: [...params.relays] } : {}),
    ...(makerPubkey ? { makerPubkey } : {}),
    ...(params.relayListEventId ? { relayListEventId: params.relayListEventId.toLowerCase() } : {}),
  };
}

/** AC-SEC-3 clamp: a replicated link lives at most 24 h from the earlier of createdAt and receipt. */
function clampReplicatedExpiry(createdAt: number, expiresAt: number, receivedAt: number): number | null {
  const validTs = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!validTs(createdAt) || !validTs(expiresAt) || !validTs(receivedAt)) return null;
  const clamped = Math.min(expiresAt, Math.min(createdAt, receivedAt) + DAY_MS);
  return Number.isSafeInteger(clamped) ? clamped : null;
}

// The relay-set limits and URL check are defined once in linkAdmission/relayLimits.ts and shared with the
// maker side (linkKey.ts), so the two can never disagree about what a valid link relay set is.
export { MAX_REPLICATED_RELAYS, MAX_REPLICATED_RELAY_URL_LENGTH };

const HEX64 = /^[0-9a-f]{64}$/i;

function isHex64(v: unknown): v is string {
  return typeof v === 'string' && HEX64.test(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function validRelayList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > MAX_REPLICATED_RELAYS) return null;
  return v.every(isRelayUrl) ? [...v] : null;
}

/**
 * Builds the record a receiving co-admin stores for a replicated link.
 *
 * Every field comes off the wire and is treated as untrusted: this returns
 * null (never throws) when `nonce`/`groupId` are not non-empty strings, when
 * `privateKey`/`makerPubkey`/`receiverPubkey` are not 64-char hex, when `relays`
 * is not a bounded array of ws:// or wss:// URLs, when any timestamp is not a
 * non-negative safe integer, or when the clamped expiry is already past.
 *
 * `ownerPubkey` is the RECEIVING account (account scope) so existing
 * `ownerPubkey`-scoped readers (unreadStore, scopeInviteExpiriesToOwner) still
 * surface the record; the link maker is kept in `makerPubkey`. Usage, label and
 * mute state are not replicated. Expiry notifications fire only on the maker,
 * so both notification flags are pre-set (suppression = notified AND
 * acknowledged, as in the legacy migration).
 */
export function buildReplicatedLinkRecord(params: {
  nonce: string;
  groupId: string;
  createdAt: number;
  expiresAt: number;
  privateKey: string;
  relays: string[];
  makerPubkey: string;
  receiverPubkey: string;
  receivedAt: number;
  /** Optional id of the maker's published 10050; kept only when it is 64-char hex, otherwise dropped (never a reason to reject). */
  relayListEventId?: string;
}): InviteLink | null {
  if (!isNonEmptyString(params.nonce) || !isNonEmptyString(params.groupId)) return null;
  if (!isHex64(params.privateKey) || !isHex64(params.makerPubkey) || !isHex64(params.receiverPubkey)) return null;
  const relays = validRelayList(params.relays);
  if (!relays) return null;
  const expiresAt = clampReplicatedExpiry(params.createdAt, params.expiresAt, params.receivedAt);
  if (expiresAt === null || expiresAt <= params.receivedAt) return null;
  return {
    nonce: params.nonce,
    groupId: params.groupId,
    ownerPubkey: params.receiverPubkey.toLowerCase(),
    createdAt: params.createdAt,
    expiresAt,
    usageCount: 0,
    expiryNotified: true,
    expiryAcknowledged: true,
    muted: false,
    privateKey: params.privateKey.toLowerCase(),
    relays,
    makerPubkey: params.makerPubkey.toLowerCase(),
    ...(isHex64(params.relayListEventId) ? { relayListEventId: params.relayListEventId.toLowerCase() } : {}),
  };
}

/**
 * LOCAL use only: builds an expired-record stub from trusted, in-process
 * values (e.g. the maker expiring its own link). Performs no validation or
 * clamping. A stub that arrives from another admin (S5 handover) MUST be built
 * through `buildReplicatedExpiredStub` instead (D-S8).
 */
export function buildExpiredStub(params: {
  nonce: string;
  groupId: string;
  createdAt: number;
  expiresAt: number;
  ownerPubkey?: string;
  makerPubkey?: string;
}): ExpiredLinkStub {
  return {
    nonce: params.nonce,
    groupId: params.groupId,
    ...(params.ownerPubkey ? { ownerPubkey: params.ownerPubkey.toLowerCase() } : {}),
    createdAt: params.createdAt,
    expiresAt: params.expiresAt,
    usageCount: 0,
    expiryNotified: true,
    expiryAcknowledged: true,
    muted: false,
    ...(params.makerPubkey ? { makerPubkey: params.makerPubkey.toLowerCase() } : {}),
    expiredStub: true,
  };
}

/**
 * Receive-side stub builder for a stub that arrived from another admin. Same
 * untrusted-input contract and AC-SEC-3 clamp as `buildReplicatedLinkRecord`
 * (null instead of throwing; non-safe-integer or negative timestamps rejected;
 * `expiresAt` clamped to `min(createdAt, receivedAt) + 24 h`), but a stub is
 * expired by definition so an already-past clamped expiry is accepted. Carries
 * no private key and no relays. `ownerPubkey` is the receiving account.
 */
export function buildReplicatedExpiredStub(params: {
  nonce: string;
  groupId: string;
  createdAt: number;
  expiresAt: number;
  makerPubkey?: string;
  receiverPubkey: string;
  receivedAt: number;
}): ExpiredLinkStub | null {
  if (!isNonEmptyString(params.nonce) || !isNonEmptyString(params.groupId)) return null;
  if (!isHex64(params.receiverPubkey)) return null;
  if (params.makerPubkey !== undefined && !isHex64(params.makerPubkey)) return null;
  const expiresAt = clampReplicatedExpiry(params.createdAt, params.expiresAt, params.receivedAt);
  if (expiresAt === null) return null;
  return buildExpiredStub({
    nonce: params.nonce,
    groupId: params.groupId,
    ownerPubkey: params.receiverPubkey,
    createdAt: params.createdAt,
    expiresAt,
    makerPubkey: params.makerPubkey,
  });
}

// ---------------------------------------------------------------------------
// Per-nonce serialization
// ---------------------------------------------------------------------------

/**
 * idb-keyval's get/set on a single key has an await gap between read and
 * write. Two concurrent mutators targeting the same nonce (e.g. two rapid
 * `approveJoinRequest` calls referencing the same invite link) would
 * otherwise both read the same stale record and one write would clobber the
 * other, losing an increment. Chaining each mutation onto a per-nonce
 * promise serializes the read-modify-write within this module/tab. It is NOT
 * a cross-tab lock: two tabs of one device share the IndexedDB store but not
 * this map. The insert-only writers (`insertLinkRecordIfAbsent`,
 * `insertExpiredStubIfAbsent`) therefore do their check-and-insert in one
 * IndexedDB readwrite transaction which is atomic
 * across tabs; the other read-modify-write mutators remain per-tab.
 */
const nonceLocks = new Map<string, Promise<void>>();

/**
 * Gate-remediation fix (P2, epic invite-link-lifecycle): `clearAllInviteLinks`
 * bypassed every per-nonce lock above, calling the raw idb-keyval `clear()`
 * directly. If a per-nonce RMW (e.g. `markInviteLinkExpiryNotified` from the
 * expiry sweep) was between its `get` and `set` when a clear ran, the clear
 * would land first and the RMW's `set` would land AFTER it — resurrecting a
 * stale record onto what was supposed to become a fresh/empty store (e.g. on
 * account reset/wipe).
 *
 * `clearInFlight` is the barrier: non-null exactly while a clear is
 * in-progress (draining prior locks, then physically clearing). Every RMW
 * funnels through `withNonceLock`, so gating happens in exactly one place.
 *
 * Why there is no ordering hole: JS is single-threaded and neither
 * `withNonceLock`'s prelude (capturing `barrier`/`prior`, computing `run`,
 * registering it in `nonceLocks`) nor `clearAllInviteLinks`'s prelude
 * (snapshotting `drain`, assigning `clearInFlight`) contains an `await` —
 * each runs to completion as one atomic synchronous block with no
 * interleaving possible. That leaves exactly two cases for any given
 * `withNonceLock` call relative to a `clearAllInviteLinks` call:
 *
 *  1. It starts (registers into `nonceLocks`) BEFORE `clearAllInviteLinks`
 *     takes its `drain` snapshot: the drain snapshot captures this call's
 *     settled-wrapper promise, so the clear's `drain` wait — and therefore
 *     the actual `clear()` — cannot proceed until this call's `fn` (its full
 *     get+set) has completed. Its `set` is therefore always ordered BEFORE
 *     the clear.
 *  2. It starts AFTER `clearAllInviteLinks` has assigned `clearInFlight`:
 *     `barrier = clearInFlight` captures the non-null barrier synchronously
 *     at call time, so `gated` (and therefore `fn`, and therefore this
 *     call's own `get`) cannot run until the barrier — drain-then-clear —
 *     has fully resolved. Its `get` therefore always observes the
 *     post-clear (empty) state. A mutator of an existing record then no-ops
 *     via its "nonce does not resolve" guard. An insert-style writer does NOT
 *     no-op by itself — an absent nonce is exactly what it writes into — so
 *     it must pass the caller-supplied `allowed()` predicate (evaluated inside
 *     the lock, after the barrier) to refuse a write queued behind a clear.
 *
 * There is no third case (e.g. "registered before the drain snapshot but
 * whose `set` lands after the clear") because case 1 above guarantees the
 * clear cannot even begin running until every lock present at drain time —
 * including this one — has fully settled.
 */
let clearInFlight: Promise<void> | null = null;

function withNonceLock<T>(nonce: string, fn: () => Promise<T>, account?: string): Promise<T> {
  const lockKey = JSON.stringify(linkKey(nonce, account));
  const barrier = clearInFlight;
  const prior = nonceLocks.get(lockKey) ?? Promise.resolve();
  const gated = barrier ? Promise.all([prior, barrier]).then(() => undefined) : prior;
  const run = gated.then(fn, fn);
  nonceLocks.set(
    lockKey,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export async function saveInviteLink(link: InviteLink): Promise<void> {
  await set(link.nonce, link, inviteLinkStore);
}

export async function createInviteLinkIfAbsent(link: InviteLink): Promise<void> {
  await withNonceLock(link.nonce, async () => {
    if (!await get<InviteLink>(link.nonce, inviteLinkStore)) {
      await set(link.nonce, link, inviteLinkStore);
    }
  });
}

/**
 * Outcome of an insert-only write: new nonce, same record already stored, a
 * conflicting record, or `not-allowed` (the caller's `allowed()` predicate
 * refused the write inside the lock, e.g. the account was wiped meanwhile).
 */
export type LinkInsertOutcome = 'inserted' | 'exists-same' | 'exists-conflict' | 'not-allowed';

function sameLinkIdentity(existing: InviteLink, incoming: InviteLink): boolean {
  if (existing.groupId !== incoming.groupId) return false;
  // A stub on either side carries no key: same group is the whole identity.
  if (existing.expiredStub === true || incoming.expiredStub === true) return true;
  return (existing.privateKey ?? '').toLowerCase() === (incoming.privateKey ?? '').toLowerCase();
}

/**
 * Insert-only write for the LinkRecord seam. An existing record or stub for
 * the nonce (live or expired) is never overwritten, re-inserted or re-dated.
 * The check-and-insert is ONE IndexedDB readwrite transaction, so
 * it is atomic across tabs, not just within this module. groupId and
 * privateKey are compared inside that transaction: a match (a stub with the
 * same groupId counts) is `exists-same`, a mismatch `exists-conflict`.
 *
 * `allowed(link)` runs inside the per-nonce lock, after any clear barrier, as
 * in `markInviteLinkExpiryNotified`: a caller whose account/session has gone
 * away returns false and nothing is written (`not-allowed`).
 */
export async function insertLinkRecordIfAbsent(link: InviteLink, allowed: (link: InviteLink) => boolean = () => true, account?: string): Promise<LinkInsertOutcome> {
  return withNonceLock(link.nonce, async () => {
    const record = account ? { ...link, ownerPubkey: account.toLowerCase() } : link;
    const key = linkKey(record.nonce, account);
    let outcome: LinkInsertOutcome = 'inserted';
    // One readwrite transaction: get, then put only if absent. (idb-keyval's
    // `update()` is banned — it can leave its promise pending forever.)
    await inviteLinkStore('readwrite', async (store) => {
      let existing = await promisifyRequest<InviteLink | undefined>(store.get(key));
      if (!existing && account) {
        const legacy = await promisifyRequest<InviteLink | undefined>(store.get(record.nonce));
        if (belongsTo(legacy, account)) existing = legacy;
      }
      if (!allowed(record)) outcome = 'not-allowed';
      else if (existing) outcome = sameLinkIdentity(existing, record) ? 'exists-same' : 'exists-conflict';
      else store.put(record, key);
      await promisifyRequest(store.transaction);
    });
    return outcome;
  }, account);
}

/** Insert-only stub write; never replaces a live record or an existing stub. Same atomicity and `allowed()` contract as `insertLinkRecordIfAbsent`. */
export function insertExpiredStubIfAbsent(stub: ExpiredLinkStub, allowed: (link: InviteLink) => boolean = () => true, account?: string): Promise<LinkInsertOutcome> {
  return insertLinkRecordIfAbsent(stub, allowed, account);
}

export async function getInviteLink(nonce: string, account?: string): Promise<InviteLink | undefined> {
  if (!account) return get<InviteLink>(nonce, inviteLinkStore);
  const scoped = await get<InviteLink>(linkKey(nonce, account), inviteLinkStore);
  if (scoped) return scoped;
  const legacy = await get<InviteLink>(nonce, inviteLinkStore);
  return belongsTo(legacy, account) ? legacy : undefined;
}

export async function loadInviteLinks(groupId: string, account?: string): Promise<InviteLink[]> {
  const all = await linkEntries(account);
  return all
    .map(([, link]) => link)
    .filter((link) => link.groupId === groupId && link.removed !== true);
}

/**
 * True while the store holds a record of `groupId` owned by `ownerPubkey` (the receiving account; the store is shared by
 * all local accounts) that carries a link private key (an expired stub carries none).
 */
export async function groupHoldsKeyedLinks(groupId: string, ownerPubkey: string): Promise<boolean> {
  const owner = ownerPubkey.toLowerCase();
  return (await loadInviteLinks(groupId, owner)).some(
    (link) => link.ownerPubkey?.toLowerCase() === owner && typeof link.privateKey === 'string' && link.privateKey.length > 0,
  );
}

export async function loadAllInviteLinks(account?: string): Promise<InviteLink[]> {
  const all = await linkEntries(account);
  return all.map(([, link]) => link);
}

// ---------------------------------------------------------------------------
// Expired-record stubs: the operations the tombstone store needs (D-S8)
// ---------------------------------------------------------------------------

/** What the tombstone store sees of a stub: identity and expiry only, never key material. */
export interface ExpiredStubRef {
  nonce: string;
  groupId: string;
  expiresAt: number;
}

/**
 * The expired-record stubs (never a live record), optionally for one group. The tombstone store counts these toward
 * `MAX_TOMBSTONES_PER_GROUP` and prunes them by the tombstone lifetime rule, through this and the two functions below.
 *
 * Account-scoped calls count and prune only the receiving account's stubs.
 */
export async function listExpiredStubs(groupId?: string, account?: string): Promise<ExpiredStubRef[]> {
  const all = await linkEntries(account);
  return all
    .map(([, link]) => link)
    .filter((link) => link.expiredStub === true && (groupId === undefined || link.groupId === groupId))
    .map((link) => ({ nonce: link.nonce, groupId: link.groupId, expiresAt: link.expiresAt ?? link.createdAt + DAY_MS }));
}

/**
 * Removes the record for `nonce` ONLY while it is still an expired-record stub; resolves whether it did. A live
 * record (or no record) is left untouched, so cap eviction and pruning can never delete a link that is still in use.
 * Under the per-nonce lock, and the flag check and delete are one readwrite transaction (atomic across tabs).
 */
export function removeExpiredStub(nonce: string, account?: string): Promise<boolean> {
  return withNonceLock(nonce, async () => {
    const key = await keyForStoredLink(nonce, account);
    let removed = false;
    await inviteLinkStore('readwrite', async (store) => {
      const current = await promisifyRequest<InviteLink | undefined>(store.get(key));
      if (current?.expiredStub === true) {
        if (account && key !== nonce) {
          const legacy = await promisifyRequest<InviteLink | undefined>(store.get(nonce));
          if (legacy?.groupId === current.groupId && belongsTo(legacy, account)) store.delete(nonce);
        }
        store.delete(key);
        removed = true;
      }
      await promisifyRequest(store.transaction);
    });
    return removed;
  }, account);
}

/**
 * AC-ADM-8 local expiry (D-S8): turns a LIVE record that has expired into an expired-record stub, in ONE readwrite
 * transaction under the per-nonce lock. The private key and the relay list are dropped; `expiresAt`, `usageCount`,
 * `label` and every other management field are kept, so the maker's management view is unchanged. A record that is
 * absent, already a stub, or not expired at `now` is left untouched (resolves `undefined`). `allowed(link)` runs inside
 * the lock like the insert writers (a session that went away writes nothing). The unlocked `saveInviteLink` must never
 * be used for this. Resolves the stub identity (never the key).
 */
export function expireLinkToStub(
  nonce: string,
  now: number = Date.now(),
  allowed: (link: InviteLink) => boolean = () => true,
  account?: string,
): Promise<{ groupId: string; nonce: string; expiresAt: number } | undefined> {
  return withNonceLock(nonce, async () => {
    const key = await keyForStoredLink(nonce, account);
    let result: { groupId: string; nonce: string; expiresAt: number } | undefined;
    await inviteLinkStore('readwrite', async (store) => {
      const current = await promisifyRequest<InviteLink | undefined>(store.get(key));
      if (current && !current.expiredStub && isExpired(current, now)) {
        const legacy = account && key !== nonce ? await promisifyRequest<InviteLink | undefined>(store.get(nonce)) : undefined;
        if (allowed(current)) {
          const expiresAt = current.expiresAt ?? current.createdAt + DAY_MS;
          store.put(expiredCopy(current, expiresAt), key);
          if (account && legacy?.groupId === current.groupId) {
            // The shared ownerless row is stubbed only once it has itself expired, with its own expiry.
            if (belongsTo(legacy, account)) store.put(expiredCopy(legacy, expiresAt), nonce);
            else if (!legacy.ownerPubkey && isExpired(legacy, now)) store.put(expiredCopy(legacy, legacy.expiresAt ?? legacy.createdAt + DAY_MS), nonce);
          }
          result = { groupId: current.groupId, nonce, expiresAt };
        }
      }
      await promisifyRequest(store.transaction);
    });
    return result;
  }, account);
}

/**
 * Removes every stub whose lifetime is over (`now >= expiresAt + EXPIRED_STUB_RETENTION_MS`); resolves the count.
 * Live records are never touched, however old (turning them into stubs is the expiry sweep's job).
 */
export async function pruneExpiredStubs(now: number, account?: string): Promise<number> {
  const lapsed = (await listExpiredStubs(undefined, account)).filter((stub) => now >= stub.expiresAt + EXPIRED_STUB_RETENTION_MS);
  let removed = 0;
  for (const stub of lapsed) if (await removeExpiredStub(stub.nonce, account)) removed++;
  return removed;
}

export async function updateInviteLinkMuted(nonce: string, muted: boolean): Promise<void> {
  await withNonceLock(nonce, async () => {
    const link = await get<InviteLink>(nonce, inviteLinkStore);
    if (!link) return;
    await set(nonce, { ...link, muted }, inviteLinkStore);
  });
}

export async function updateInviteLinkLabel(nonce: string, label: string | undefined, account?: string): Promise<void> {
  await withNonceLock(nonce, async () => {
    const key = await keyForStoredLink(nonce, account);
    const link = await get<InviteLink>(key, inviteLinkStore);
    if (!link) return;
    await set(key, { ...link, label }, inviteLinkStore);
  }, account);
}

/**
 * Gate-remediation fix (Finding 2, epic invite-link-lifecycle): routed
 * through the same per-nonce lock every other mutator (increment, the
 * mark-* helpers, migration) already uses. A prior revision called `del()`
 * raw, bypassing the lock entirely — if an in-flight
 * `incrementInviteLinkUsage` had already read the record before this delete
 * landed, its subsequent `set()` would write the stale (pre-delete)
 * snapshot back, resurrecting a link the admin had just removed. Under the
 * lock, whichever of delete/increment registers first for a nonce completes
 * fully before the other starts, so a losing increment's `get()` always
 * observes the delete and no-ops (it already no-ops on a missing nonce).
 */
export async function deleteInviteLink(nonce: string, account?: string): Promise<void> {
  await withNonceLock(nonce, async () => {
    if (!account) { await del(nonce, inviteLinkStore); return; }
    await inviteLinkStore('readwrite', async (store) => {
      const key = linkKey(nonce, account);
      const [current, legacy] = await Promise.all([
        promisifyRequest<InviteLink | undefined>(store.get(key)), promisifyRequest<InviteLink | undefined>(store.get(nonce)),
      ]);
      if (belongsTo(legacy, account) && (!current || current.groupId === legacy?.groupId)) store.delete(nonce);
      const shared = legacy && !legacy.ownerPubkey && (!current || current.groupId === legacy.groupId) ? legacy : undefined;
      const basis = current ?? (shared && { ...shared, ownerPubkey: account.toLowerCase() });
      // Removal is a revocation: while the shared ownerless row survives, leave a stub so the claim cannot re-copy it. Its
      // expiry is the shared row's, so the stub's prune time equals the claim's retention cutoff.
      if (shared && basis) store.put({ ...expiredCopy(basis, shared.expiresAt ?? shared.createdAt + DAY_MS), expiryNotified: true, expiryAcknowledged: true, removed: true }, key);
      else store.delete(key);
      await promisifyRequest(store.transaction);
    });
  }, account);
}

/**
 * Delete every invite link belonging to `groupId`. Mirrors
 * clearPendingJoinRequestsForGroup. Each per-nonce delete is routed through
 * `withNonceLock` for the same reason as `deleteInviteLink` above (Finding
 * 2) — a raw `del()` here could race a concurrent `incrementInviteLinkUsage`
 * for one of this group's links and let a stale write resurrect it after a
 * group leave/abandon clears the group's links.
 */
export async function clearInviteLinksForGroup(groupId: string, account?: string): Promise<void> {
  if (account) { await clearOwnedInviteLinkRows(account, groupId); return; }
  const links = await loadInviteLinks(groupId, account);
  await Promise.all(links.map(({ nonce }) => deleteInviteLink(nonce, account)));
}

async function clearOwnedInviteLinkRows(account: string, groupId?: string): Promise<void> {
  const rows = (await linkEntries(account, true)).filter(([, link]) => groupId === undefined || link.groupId === groupId);
  await settleCleanup(rows.map(([key, link]) => withNonceLock(link.nonce, () => inviteLinkStore('readwrite', async (store) => {
    const current = await promisifyRequest<InviteLink | undefined>(store.get(key));
    if (current && (Array.isArray(key) || belongsTo(current, account)) && (groupId === undefined || current.groupId === groupId)) store.delete(key);
    await promisifyRequest(store.transaction);
  }), account)));
}

export const clearAccountInviteLinks = (account: string): Promise<void> => clearOwnedInviteLinkRows(account);

export async function clearOwnerlessInviteLinks(groupId?: string): Promise<void> {
  await inviteLinkStore('readwrite', async (store) => {
    const raw = await promisifyRequest<InviteLink[]>(store.getAll(IDBKeyRange.bound('', [], false, true)));
    for (const link of raw) {
      if (!link.ownerPubkey && (groupId === undefined || link.groupId === groupId)) store.delete(link.nonce);
    }
    await promisifyRequest(store.transaction);
  });
}

/**
 * Gate-remediation fix (P2, epic invite-link-lifecycle): see the
 * `clearInFlight` doc comment above `withNonceLock` for the full barrier
 * design and the ordering-hole walkthrough. Summary of this half:
 *
 *  1. `drain` synchronously snapshots every currently in-flight per-nonce
 *     lock promise (each already registered in `nonceLocks` by the time this
 *     line runs, per the atomicity argument above).
 *  2. `clearInFlight` is assigned synchronously, in the same tick as the
 *     `drain` snapshot — no `await` separates them, so no RMW can start
 *     "in the gap" between snapshotting and publishing the barrier.
 *  3. Only after every locked-at-snapshot-time RMW has settled does the
 *     actual `clear(inviteLinkStore)` run, and only after THAT does this
 *     function's own await resolve.
 *
 * `run` (not a fresh read of `clearInFlight`) is compared in the `finally`
 * so that overlapping `clearAllInviteLinks()` calls can't have an earlier
 * call's cleanup clobber a later call's still-active barrier.
 */
/**
 * Gate-remediation fix (P2, epic invite-link-lifecycle): see the
 * `clearInFlight` doc comment above `withNonceLock` for the full barrier
 * design and the ordering-hole walkthrough. Summary of this half:
 *
 *  1. `drain` synchronously snapshots every currently in-flight per-nonce
 *     lock promise (each already registered in `nonceLocks` by the time this
 *     line runs, per the atomicity argument above).
 *  2. `clearInFlight` is assigned synchronously, in the same tick as the
 *     `drain` snapshot — no `await` separates them, so no RMW can start
 *     "in the gap" between snapshotting and publishing the barrier.
 *  3. Only after every locked-at-snapshot-time RMW has settled does the
 *     actual `clear(inviteLinkStore)` run, and only after THAT does this
 *     function's own await resolve.
 *
 * `run` (not a fresh read of `clearInFlight`) is compared in the `finally`
 * so that overlapping `clearAllInviteLinks()` calls can't have an earlier
 * call's cleanup clobber a later call's still-active barrier.
 */
export async function clearAllInviteLinks(): Promise<void> {
  const drain = settleCleanup([...nonceLocks.values()]);
  const run = drain.then(() => clear(inviteLinkStore));
  clearInFlight = run;
  try {
    await run;
  } finally {
    if (clearInFlight === run) {
      clearInFlight = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Usage + notification-flag mutators
// ---------------------------------------------------------------------------

/**
 * Increases the resolved record's `usageCount` by exactly 1 and persists it.
 * Silent no-op (never throws, never creates a record) when `nonce` does not
 * resolve to a stored record — the approve-join-request path must never be
 * blocked or crashed by a link that was deleted or already expired.
 */
export async function incrementInviteLinkUsage(nonce: string, account?: string): Promise<void> {
  await withNonceLock(nonce, async () => {
    const key = await keyForStoredLink(nonce, account);
    const link = await get<InviteLink>(key, inviteLinkStore);
    if (!link) return;
    await set(key, { ...link, usageCount: (link.usageCount ?? 0) + 1 }, inviteLinkStore);
  }, account);
}

/**
 * Sets `expiryNotified` to true and persists it, leaving `expiryAcknowledged`,
 * `usageCount`, and `expiresAt` unchanged. Silent no-op when `nonce` does not
 * resolve.
 */
/**
 * Stamps `expiryNotified: true`. Returns `true` when a record was actually
 * persisted, `false` when the nonce no longer resolves (the link was deleted
 * or cleared between the caller's read and this write). The sweep uses the
 * return to avoid bumping the unread badge for a link that no longer exists.
 */
export async function markInviteLinkExpiryNotified(nonce: string, allowed: (link: InviteLink) => boolean = () => true, account?: string): Promise<boolean> {
  return withNonceLock(nonce, async () => {
    const key = await keyForStoredLink(nonce, account);
    const link = await get<InviteLink>(key, inviteLinkStore);
    if (!link || !allowed(link)) return false;
    await set(key, { ...link, expiryNotified: true }, inviteLinkStore);
    return true;
  }, account);
}

/**
 * Sets `expiryAcknowledged` to true and persists it, leaving `expiryNotified`,
 * `usageCount`, and `expiresAt` unchanged. Silent no-op when `nonce` does not
 * resolve.
 */
export async function markInviteLinkExpiryAcknowledged(nonce: string, allowed: (link: InviteLink) => boolean = () => true, account?: string): Promise<void> {
  await withNonceLock(nonce, async () => {
    const key = await keyForStoredLink(nonce, account);
    const link = await get<InviteLink>(key, inviteLinkStore);
    if (!link || !allowed(link)) return;
    await set(key, { ...link, expiryAcknowledged: true }, inviteLinkStore);
  }, account);
}

// ---------------------------------------------------------------------------
// One-shot migration
// ---------------------------------------------------------------------------

type LegacyInviteLink = Omit<InviteLink, 'expiresAt' | 'usageCount' | 'expiryNotified' | 'expiryAcknowledged'> &
  Partial<Pick<InviteLink, 'expiresAt' | 'usageCount' | 'expiryNotified' | 'expiryAcknowledged'>>;

/**
 * Computes the migrated field set for a single record, or `null` when the
 * record needs no write at all.
 *
 * A non-muted record that already carries all four new fields is a total
 * no-op (the fast path below) — this is what keeps `migrateInviteLinks` safe
 * to call again at every app startup without ever re-stamping
 * `expiryNotified` on a link the sweep is now responsible for (Design
 * Decision 3: the migration's notification suppression applies only to
 * genuinely legacy records, never to a link that already had its own
 * `expiresAt`).
 *
 * A muted record is always recomputed (never fast-pathed), but the clamp
 * `expiresAt = min(effectiveExpiry, now)` is a mathematical fixed point
 * under a non-decreasing `now` — once clamped, reprocessing an
 * already-fully-migrated muted record on a later call yields the identical
 * value, so the final equality check below still produces zero writes.
 */
function migrateRecord(link: LegacyInviteLink, now: number): InviteLink | null {
  const isLegacyExpiresAt = link.expiresAt === undefined;
  const fullyMigrated =
    link.expiresAt !== undefined &&
    link.usageCount !== undefined &&
    link.expiryNotified !== undefined &&
    link.expiryAcknowledged !== undefined;

  if (fullyMigrated && !link.muted) {
    return null;
  }

  const backfilledExpiresAt = link.expiresAt ?? link.createdAt + DAY_MS;
  const usageCount = link.usageCount ?? 0;
  let expiryNotified = link.expiryNotified ?? false;
  let expiryAcknowledged = link.expiryAcknowledged ?? false;
  let expiresAt = backfilledExpiresAt;

  if (link.muted) {
    // Legacy muted links are treated as already-expired (Design Decision 4):
    // clamp regardless of whether the un-clamped effectiveExpiry is future.
    //
    // Gate-remediation fix (Finding 1, epic invite-link-lifecycle): stamping
    // expiryNotified alone is NOT suppression. `initInviteExpiries` derives
    // the bell badge as `isExpired && expiryNotified && !expiryAcknowledged`
    // — leaving expiryAcknowledged=false on a suppressed link means it still
    // counts as an unread badge on the very next derivation, reproducing the
    // retroactive-expiry flood this branch exists to prevent. "Suppressed"
    // must mean "already notified AND already dismissed", so both flags are
    // stamped together here.
    expiresAt = Math.min(backfilledExpiresAt, now);
    expiryNotified = true;
    expiryAcknowledged = true;
  } else if (isLegacyExpiresAt && backfilledExpiresAt <= now) {
    // Only a record whose expiresAt was itself the missing field (a
    // genuinely legacy record) is stamped here — a record that already
    // carried its own expiresAt is never re-derived as "already expired" by
    // this path, so a later migrateInviteLinks call can never steal a
    // notification the sweep owns for a normally-created, since-expired link.
    //
    // Gate-remediation fix (Finding 1): same suppression-must-mean-dismissed
    // reasoning as the muted branch above — see that comment.
    expiryNotified = true;
    expiryAcknowledged = true;
  }

  const unchanged =
    expiresAt === link.expiresAt &&
    usageCount === link.usageCount &&
    expiryNotified === link.expiryNotified &&
    expiryAcknowledged === link.expiryAcknowledged;
  if (unchanged) {
    return null;
  }

  return { ...link, expiresAt, usageCount, expiryNotified, expiryAcknowledged } as InviteLink;
}

const migrationInFlight = new Map<string | undefined, Promise<void>>();

/**
 * Gate-remediation fix (Finding 2, epic invite-link-lifecycle): a prior
 * revision bulk-read every record via `entries()` and wrote each migrated
 * snapshot with a raw `set()`, bypassing `withNonceLock` entirely. That left
 * a read-to-write race window: if `incrementInviteLinkUsage` (or a mark-*
 * helper) landed on a record between the bulk read and migration's write,
 * migration's stale snapshot — computed from the pre-increment read — would
 * overwrite the concurrent write, losing it (e.g. a fresh `usageCount: 1`
 * clobbered back to `0`).
 *
 * The fix closes the window by using the SAME per-nonce lock as every other
 * mutator and re-reading the current persisted value from inside the lock,
 * immediately before recomputing and writing. Because `incrementInviteLinkUsage`
 * and the mark-* helpers also serialize through `withNonceLock` for the same
 * nonce, this guarantees migration's write and a concurrent mutation can
 * never interleave for a single record — whichever acquires the lock first
 * completes fully before the other starts, so the later writer always
 * recomputes from the freshest state and no update is ever lost.
 * `migrateRecord` itself needs no change: it already derives every migrated
 * field from the record it is given (`link.usageCount ?? 0`, etc.), so
 * feeding it the freshly re-read record is sufficient to preserve any field
 * a concurrent writer already set.
 */
async function runMigration(now: number, belongsToSession: (groupId: string) => boolean, allowed: (link: LegacyInviteLink) => boolean, account?: string): Promise<void> {
  const all = await linkEntries(account);
  await Promise.all(
    all.map(([key, { nonce }]) =>
      withNonceLock(nonce, async () => {
        const fresh = await get<LegacyInviteLink>(key, inviteLinkStore);
        if (!fresh || !belongsToSession(fresh.groupId) || !allowed(fresh)) return;
        const migrated = migrateRecord(fresh, now);
        if (migrated) {
          await set(key, migrated, inviteLinkStore);
        }
      }, account)
    )
  );
}

/**
 * One-shot, idempotent migration that backfills `expiresAt`/`usageCount`/
 * `expiryNotified`/`expiryAcknowledged` onto legacy records and resolves
 * pre-existing `muted: true` records (Design Decisions 2–4). Safe to call at
 * every app startup: a fully-migrated, non-muted record is never rewritten.
 *
 * Concurrent invocations (React StrictMode double-effects, overlapping
 * startup calls) are deduplicated onto a single in-flight promise so two
 * simultaneous callers never walk the store independently.
 */
export function migrateInviteLinks(now: number, belongsToSession: (groupId: string) => boolean = () => true, allowed: (link: LegacyInviteLink) => boolean = () => true, account?: string): Promise<void> {
  const scope = account?.toLowerCase();
  const previous = migrationInFlight.get(scope);
  if (previous) return previous;
  const run = runMigration(now, belongsToSession, allowed, scope).finally(() => {
    migrationInFlight.delete(scope);
  });
  migrationInFlight.set(scope, run);
  return run;
}
