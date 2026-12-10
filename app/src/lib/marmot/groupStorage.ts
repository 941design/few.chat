/** IndexedDB-backed app overlays for groups and member profiles. */
import { createStore, get, set, del, keys, clear, promisifyRequest } from 'idb-keyval';
import type { Group, MemberProfile } from '@/src/types';
import { clearProfileRequestMemos } from '@/src/lib/marmot/profileRequestStorage';
import { clearAllPendingDirectInvites } from '@/src/lib/marmot/pendingDirectInviteStorage';
import { sanitizeStoredAvatar } from '@/src/lib/dmProfile/kinds';
import { isDeprecated } from './deprecatedRow';
// ---------------------------------------------------------------------------
// IDB stores (separate IDB object stores for isolation)
// ---------------------------------------------------------------------------

const groupMetaStore = createStore('few-groups-meta', 'groups');
const memberProfileStore = createStore('few-member-profiles', 'profiles');
const groupKey = (id: string, owner?: string) => owner ? `${owner}:${id}` : id;
const deletedDeprecatedPrefix = (owner: string) => ['deleted-deprecated', owner.toLowerCase()];
const deletedDeprecatedKey = (id: string, owner: string) => [...deletedDeprecatedPrefix(owner), id];

// ---------------------------------------------------------------------------
// Group metadata (name, members, relays) — our own overlay, not MLS state
// ---------------------------------------------------------------------------

/**
 * Deprecation/recreation fields no overlay writer may drop. A stale pre-adoption
 * tab (or any older code path) rewrites rows from a shape that predates them;
 * `saveGroup` carries them over from the stored row. Through `saveGroup` a
 * preserved field can be changed but never removed: `undefined` means "not
 * given" and is filled from storage, so to empty a list write `[]` (except
 * `adminPubkeys`, where `[]` is normalized to "not given": it is never stored
 * empty). Only revival removes `deprecated` and `successor`: `reviveGroup`, applied by
 * `reviveStoredGroup`, `reviveStoredGroupIfDeprecated` and `saveGroup({live:true})` (the sync of a
 * group the library lists, AC-STATE-4).
 *
 * Serialization obligation: all writers of preserved fields (deprecate, revive,
 * recreate, waiting-list updates, syncOverlay, ...) for the same group id must be
 * serialized (per-group lock or the session job queue), and revival must happen
 * before the first syncOverlay of a re-listed id. Each storage call here is one
 * atomic IndexedDB transaction, so concurrent tabs cannot lose each other's
 * stored values, but a writer that resubmits a stale copy of a preserved field it
 * does not own still reverts it: writers must omit fields they do not own.
 */
const PRESERVED_FIELDS = [
  'deprecated', 'adminPubkeys', 'successor', 'recreatedFrom', 'recreatedTo', 'waitingMemberPubkeys', 'recreatedFromMembers',
] as const;

type PreservedField = (typeof PRESERVED_FIELDS)[number];

/**
 * Copy of `row` without the preserved fields (except those in `keep`). A writer that
 * does not own a preserved field passes its row through here before `saveGroup`, so
 * the stored (authoritative) value is carried over instead of a stale copy.
 */
export function withoutPreserved<R extends Group>(row: R, keep: readonly PreservedField[] = []): R {
  const copy: R = { ...row };
  for (const field of PRESERVED_FIELDS) if (!keep.includes(field)) delete copy[field];
  return copy;
}

const HEX_PUBKEY = /^[0-9a-f]{64}$/;

/**
 * Canonical admin snapshot: lowercased, 64-hex only, deduped, sorted. A list with nothing
 * valid left means "unknown", never a stored value: the key is dropped, so no writer can
 * persist a malformed (or empty) admin list.
 */
function normalizeAdmins(row: Group): Group {
  if (!row.adminPubkeys) return row;
  const valid = [...new Set(
    row.adminPubkeys.flatMap((key) => typeof key === 'string' && HEX_PUBKEY.test(key.toLowerCase()) ? [key.toLowerCase()] : []),
  )].sort();
  if (valid.length) return valid.length === row.adminPubkeys.length && valid.every((key, i) => key === row.adminPubkeys![i])
    ? row : { ...row, adminPubkeys: valid };
  const { adminPubkeys: _unknown, ...rest } = row;
  return rest;
}

/** Fills fields `incoming` lacks (undefined) from `stored`, never overriding a present value. */
function carryOver(incoming: Group, stored: Group | undefined): Group {
  if (!stored) return incoming;
  const source = normalizeAdmins(stored);
  let merged = incoming;
  for (const field of PRESERVED_FIELDS) {
    if (merged[field] === undefined && source[field] !== undefined) {
      merged = { ...merged, [field]: source[field] } as Group;
    }
  }
  return merged;
}

/**
 * The ONE rule for whether the bare (id-keyed) row belongs to `owner`: it is explicitly this account's, or it is
 * ownerless (pre-adoption) and its `memberPubkeys` names the account. A bare row naming only another account is
 * that account's unclaimed legacy group (AC-DEP-2): no other account may absorb, load, overwrite or delete it.
 */
export function bareRowBelongsTo(row: Pick<Group, 'accountPubkey' | 'memberPubkeys'> | null | undefined, owner: string): boolean {
  if (!row) return false;
  const account = owner.toLowerCase();
  if (row.accountPubkey) return row.accountPubkey.toLowerCase() === account;
  // Tolerates a malformed stored row (missing / non-array members, non-string entries): it simply belongs to nobody.
  return Array.isArray(row.memberPubkeys) && row.memberPubkeys.some((key) => typeof key === 'string' && key.toLowerCase() === account);
}

/** What a transactional overlay mutation decided after seeing the stored rows. */
type OverlayPlan<T> = {
  result: T;
  write?: Group;
  /** Delete the bare (ownerless or same-owner) row without writing the owner row. Ignored when `write` is set. */
  dropBare?: boolean;
};

/**
 * Runs read-decide-write on one account's row in ONE readwrite IndexedDB transaction,
 * so no other tab can interleave between the read and the write. `plan` is
 * synchronous (a transaction auto-commits across any non-IDB await). The bare
 * (ownerless, pre-adoption) key only counts when `bareRowBelongsTo` the owner (the rule
 * `loadGroup` and `deleteGroup` use); when `plan` writes, that bare key is deleted.
 * `assertLease` runs right before the first request and aborts the write by throwing.
 */
function mutateOverlay<T>(
  id: string, owner: string | undefined,
  plan: (current: Group | undefined, migrating: Group | undefined, blockedBare: boolean) => OverlayPlan<T>,
  assertLease?: () => void,
): Promise<T> {
  const key = groupKey(id, owner);
  return groupMetaStore<T>('readwrite', (store) => new Promise<T>((resolve, reject) => {
    const tx = store.transaction;
    let outcome: OverlayPlan<T> | undefined;
    const fail = (error: unknown) => { try { tx.abort(); } catch { /* already finished */ } reject(error); };
    tx.oncomplete = () => resolve(outcome!.result);
    tx.onabort = () => reject(tx.error ?? new DOMException('Overlay transaction aborted', 'AbortError'));
    // A failed request bubbles here before the transaction aborts, while tx.error is still null:
    // reject with the request's own error so callers keep the real DOMException.
    tx.onerror = (event) => reject((event.target as IDBRequest | null)?.error ?? tx.error);
    const decide = (current: Group | undefined, bare: Group | undefined, blockedBare = false) => {
      try {
        const migrating = blockedBare ? undefined : bare;
        outcome = plan(current, migrating, blockedBare);
        if (outcome.write) {
          store.put(outcome.write, key);
          if (migrating) store.delete(id);
        } else if (outcome.dropBare && bare) {
          store.delete(id);
        }
      } catch (error) { fail(error); }
    };
    try {
      assertLease?.();
      const currentReq = store.get(key);
      currentReq.onsuccess = () => {
        const current = currentReq.result as Group | undefined;
        if (!owner) { decide(current, undefined); return; }
        const bareReq = store.get(id);
        bareReq.onsuccess = () => {
          const bare = bareReq.result as Group | undefined;
          if (!bareRowBelongsTo(bare, owner)) { decide(current, undefined); return; }
          const deleted = store.getKey(deletedDeprecatedKey(id, owner));
          deleted.onsuccess = () => decide(current, bare, deleted.result !== undefined);
        };
      };
    } catch (error) { fail(error); }
  }));
}

/**
 * Merge-preserving overlay write: every overlay writer goes through here. The
 * read of the owner and bare keys, the merge, the put and the bare-key delete
 * happen in one transaction. Returns the merged row as stored. Optional
 * `assertLease` is re-checked right before the transaction's first request.
 * See PRESERVED_FIELDS for the serialization obligation.
 */
export function saveGroup(group: Group, assertLease?: () => void, options: { live?: boolean; initializeRecreation?: boolean } = {}): Promise<Group> {
  const incoming = normalizeAdmins(group);
  return mutateOverlay(group.id, group.accountPubkey, (current, migrating) => {
    // Carrying preserved fields over from the migrating bare row is defensive only: a real
    // pre-adoption row predates these fields, and every writer of them sets accountPubkey.
    let update = incoming;
    if (options.initializeRecreation && current?.recreatedFrom) {
      const { recreatedFrom: _source, recreatedFromMembers: _former, waitingMemberPubkeys: _waiting, ...rest } = incoming;
      update = rest;
    }
    const merged = carryOver(carryOver(update, current), migrating);
    // `live`: the group is listed by the library (the sync). Revival is decided HERE, on the row this transaction sees,
    // so a claim that landed after the caller's own read can never leave a listed group deprecated.
    const stored = options.live ? reviveGroup(merged) : merged;
    return { result: stored, write: stored };
  }, assertLease);
}

/**
 * Revives the account's own row inside one transaction, only when the STORED row is deprecated (no write otherwise).
 * For a sync whose own content did not change: it still must end live (the row it read may have been claimed since).
 */
export function reviveStoredGroupIfDeprecated(id: string, owner: string, assertLease?: () => void): Promise<boolean> {
  return mutateOverlay<boolean>(id, owner, (current) => {
    if (!current || !current.deprecated) return { result: false };
    const revived = reviveGroup(current);
    return { result: true, write: revived };
  }, assertLease);
}

export { isDeprecated };

/**
 * Marks a row deprecated. Idempotent: an already-deprecated row is returned
 * unchanged, keeping the FIRST reason and `at`. Pure; history is not touched.
 */
export function markDeprecated(row: Group, reason: 'legacy' | 'incompatible', at: number = Date.now()): Group {
  return row.deprecated ? row : { ...row, deprecated: { reason, at } };
}

/** Removes `deprecated` and `successor` only; every other field (and all history) is kept. */
export function reviveGroup(row: Group): Group {
  const { deprecated: _deprecated, successor: _successor, ...rest } = row;
  return rest;
}

/**
 * Loads, deprecates and persists the account's row in one transaction. Returns the
 * stored row, or undefined when none exists. See PRESERVED_FIELDS for the
 * serialization obligation.
 */
export function deprecateStoredGroup(
  id: string, owner: string, reason: 'legacy' | 'incompatible', at: number = Date.now(),
): Promise<Group | undefined> {
  return mutateOverlay<Group | undefined>(id, owner, (current, migrating) => {
    const row = current ?? migrating;
    if (!row) return { result: undefined };
    const owned = row.accountPubkey === owner ? row : { ...row, accountPubkey: owner };
    const marked = markDeprecated(owned, reason, at);
    return marked !== row ? { result: marked, write: marked } : { result: marked };
  });
}

/**
 * Persists a revival in one transaction. This bypasses the merge-preserving write
 * on purpose: it is the only path allowed to remove `deprecated` and `successor`
 * from a stored row. See PRESERVED_FIELDS for the serialization obligation.
 */
export function reviveStoredGroup(id: string, owner: string): Promise<Group | undefined> {
  // Only the account's OWN row can be revived. An unclaimed bare (pre-adoption) row is not deprecated, so there is
  // nothing to revive, and migrating it here would bypass the claim (its decoded admins and its `legacy` deprecation):
  // a revival that raced a claim would then store a different row than the other order (AC-INV-4).
  return mutateOverlay<Group | undefined>(id, owner, (current) => {
    const row = current;
    if (!row) return { result: undefined };
    const revived = reviveGroup({ ...row, accountPubkey: owner });
    return { result: revived, write: revived };
  });
}

/** What `updateRecreationFields` shows its callback: the three recreation fields plus the row's deprecation state. */
type RecreationFields = Pick<Group, 'recreatedFrom' | 'recreatedTo' | 'waitingMemberPubkeys'>;
type RecreationView = RecreationFields & Pick<Group, 'deprecated'>;

/**
 * Atomic read-modify-write of the recreation link fields of the account's OWN row (AC-REC-3/4): the row is read, `update`
 * decides the new field values from the STORED ones, and only those fields are written back, all in one transaction.
 * Nothing else of the row is resubmitted, so a concurrent sync, deprecation or revival is never reverted, and a
 * shrinking waiting list cannot lose a concurrent writer's removal. `update` may throw to abort (nothing is written; the
 * call rejects with that error), e.g. when the stored row is no longer deprecated. `waitingMemberPubkeys` is stored
 * lowercased and deduplicated. Returns the stored row, or undefined when the account has NO row under its own key for
 * `id`: an absent row, or only an unclaimed ownerless (bare) row, is a no-op, never a re-key. `update` returning an
 * empty object, or values equal to the stored ones, writes nothing.
 */
export function updateRecreationFields(
  id: string, owner: string, update: (current: RecreationView) => Partial<RecreationFields>, assertLease?: () => void,
): Promise<Group | undefined> {
  return mutateOverlay<Group | undefined>(id, owner, (current) => {
    const row = current;
    if (!row) return { result: undefined };
    const patch = update({
      recreatedFrom: row.recreatedFrom, recreatedTo: row.recreatedTo, deprecated: row.deprecated,
      waitingMemberPubkeys: row.waitingMemberPubkeys ? [...row.waitingMemberPubkeys] : undefined,
    });
    const next: Group = { ...row };
    if (patch.recreatedFrom !== undefined) next.recreatedFrom = patch.recreatedFrom;
    if (patch.recreatedTo !== undefined) next.recreatedTo = patch.recreatedTo;
    if (patch.waitingMemberPubkeys !== undefined) {
      next.waitingMemberPubkeys = [...new Set(patch.waitingMemberPubkeys.flatMap((key) =>
        typeof key === 'string' && HEX_PUBKEY.test(key.toLowerCase()) ? [key.toLowerCase()] : []))];
    }
    const changed = next.recreatedFrom !== row.recreatedFrom || next.recreatedTo !== row.recreatedTo ||
      JSON.stringify(next.waitingMemberPubkeys) !== JSON.stringify(row.waitingMemberPubkeys);
    return changed ? { result: next, write: next } : { result: row };
  }, assertLease);
}

/** What `linkSuccessorStored` did: wrote the link, found the same link already stored, or refused (not deprecated / absent / not accepted). */
export type SuccessorLinkResult = 'linked' | 'same' | 'refused';

/**
 * Records the successor link of a DEPRECATED row (AC-REC-7), atomically: in one transaction, only when the account's own
 * row exists, is still deprecated and `accept(row)` (the eligibility rule, evaluated on the stored row) holds. A live or
 * revived row, a missing row or a refused row is a no-op ('refused'), so a link can never resurrect, override or mark a
 * revived row. Writes only `successor` (merge-preserving: nothing else of the row is resubmitted). The same link is
 * 'same' (no write); a newer eligible invitation replaces an older link.
 */
export function linkSuccessorStored(
  id: string, owner: string, successor: { groupId: string; inviter: string }, accept: (row: Group) => boolean, assertLease?: () => void,
): Promise<SuccessorLinkResult> {
  return mutateOverlay<SuccessorLinkResult>(id, owner, (current) => {
    if (!current || !current.deprecated || !accept(current)) return { result: 'refused' };
    if (current.successor?.groupId === successor.groupId && current.successor.inviter === successor.inviter) return { result: 'same' };
    return { result: 'linked', write: { ...current, successor: { groupId: successor.groupId, inviter: successor.inviter } } };
  }, assertLease);
}

/** How `claimBareGroup` settled one ownerless row. */
type BareClaim = 'claimed' | 'dropped' | 'skipped';

/**
 * Atomically claims the ownerless (pre-adoption) row of `id` for `owner`, in ONE transaction:
 * - no bare row, or its `memberPubkeys` lacks `owner` -> 'skipped', nothing changes;
 * - the owner already holds a row for `id` -> 'dropped': the bare row is a stale duplicate and
 *   is deleted; the owner's row is not written (AC-STATE-5);
 * - otherwise the bare row moves to the owner key as a `legacy` deprecated group, with
 *   `adminPubkeys` when the caller decoded them (AC-DEP-1).
 * One legacy row has exactly one owner (AC-DEP-1): the first local account named in its members to claim
 * it. A later local account named in the same row gets 'skipped' (the bare row is gone), no row; the
 * group's history, keyed by group id, is untouched. A concurrent claim or sync of the same id sees either the
 * bare row or the owner row, never a half state.
 */
export function claimBareGroup(
  id: string, owner: string, claim: { at: number; adminPubkeys?: readonly string[] },
): Promise<BareClaim> {
  const account = owner.toLowerCase();
  return mutateOverlay<BareClaim>(id, owner, (current, bare, blockedBare) => {
    if (current && (bare || blockedBare)) return { result: 'dropped', dropBare: true };
    if (!bare || !bareRowBelongsTo(bare, account)) return { result: 'skipped' };
    const marked = markDeprecated({ ...bare, accountPubkey: owner }, 'legacy', claim.at);
    const claimed = normalizeAdmins(claim.adminPubkeys?.length ? { ...marked, adminPubkeys: [...claim.adminPubkeys] } : marked);
    return { result: 'claimed', write: claimed };
  });
}

export function loadGroup(id: string, owner?: string): Promise<Group | undefined> {
  if (!owner) return get<Group>(groupKey(id), groupMetaStore);
  // Owner key, then the account's own bare (pre-adoption) row, in ONE readonly transaction: another tab's claim moves
  // the bare row to the owner key atomically, and two separate reads could straddle it. One snapshot never misses a
  // row that is being moved.
  return groupMetaStore<Group | undefined>('readonly', (store) => new Promise<Group | undefined>((resolve, reject) => {
    const tx = store.transaction;
    tx.onabort = () => reject(tx.error ?? new DOMException('Overlay read aborted', 'AbortError'));
    const current = store.get(groupKey(id, owner));
    current.onerror = () => reject(current.error);
    current.onsuccess = () => {
      if (current.result) { resolve(current.result as Group); return; }
      const bare = store.get(id);
      bare.onerror = () => reject(bare.error);
      bare.onsuccess = () => {
        const row = bare.result as Group | undefined;
        if (!bareRowBelongsTo(row, owner)) { resolve(undefined); return; }
        const deleted = store.getKey(deletedDeprecatedKey(id, owner));
        deleted.onerror = () => reject(deleted.error);
        deleted.onsuccess = () => resolve(deleted.result === undefined ? row : undefined);
      };
    };
  }));
}

/** The row stored under exactly the owner key (no fallback to the ownerless bare row `loadGroup` would use). */
export function loadOwnerRow(id: string, owner: string): Promise<Group | undefined> {
  return get<Group>(groupKey(id, owner), groupMetaStore);
}

export async function loadAllGroups(excludeDeletedFor?: string): Promise<Group[]> {
  // One readonly snapshot of every row: reading the keys and then each row separately could miss a row that another
  // tab moves (claims) in between, which matters to the per-row branch of the explicit wipe (AC-DEP-9).
  return groupMetaStore('readonly', async (store) => {
    const rows = promisifyRequest<Array<Group | undefined>>(store.getAll());
    const prefix = excludeDeletedFor ? deletedDeprecatedPrefix(excludeDeletedFor) : undefined;
    const deletedKeys = prefix ? promisifyRequest(store.getAllKeys(IDBKeyRange.bound(prefix, [...prefix, []], false, true))) : [];
    const [groups, deleted] = await Promise.all([rows, deletedKeys]);
    const ids = new Set(deleted.flatMap((key) => Array.isArray(key) ? [key[2]] : []));
    return groups.filter((row): row is Group => !!row && (!!row.accountPubkey || !ids.has(row.id)));
  });
}

/**
 * Whether another account has an overlay for this group: an explicit owner-scoped row, or an unclaimed bare row
 * that does not belong to `owner` (another account's legacy group, which a purge by `owner` must not take the
 * id-keyed history of).
 */
export async function hasOtherGroupOwner(id: string, owner: string): Promise<boolean> {
  const bare = await get<Group>(id, groupMetaStore);
  if (bare && !bareRowBelongsTo(bare, owner)) return true;
  const groupKeys = await keys<string>(groupMetaStore);
  const suffix = `:${id}`;
  const candidates = groupKeys.filter((key) => typeof key === 'string' && key.endsWith(suffix));
  const groups = await Promise.all(candidates.map((key) => get<Group>(key, groupMetaStore)));
  return groups.some((group, index) => !!group?.accountPubkey && group.id === id &&
    candidates[index] === groupKey(id, group.accountPubkey) &&
    group.accountPubkey.toLowerCase() !== owner.toLowerCase());
}

export async function deleteGroup(id: string, owner?: string): Promise<void> {
  await del(groupKey(id, owner), groupMetaStore);
  if (!owner) return;
  const previous = await get<Group>(id, groupMetaStore);
  if (previous && bareRowBelongsTo(previous, owner)) await del(id, groupMetaStore);
}

/** Record an explicit deletion and remove its overlay in the same transaction. */
export async function deleteDeprecatedOverlay(id: string, owner: string, assertLease: () => void): Promise<void> {
  await groupMetaStore('readwrite', async (store) => {
    assertLease();
    const bare = await promisifyRequest<Group | undefined>(store.get(id));
    assertLease();
    if (bareRowBelongsTo(bare, owner)) store.delete(id);
    store.delete(groupKey(id, owner));
    // Older builds enumerate this store and already skip undefined values.
    store.put(undefined, deletedDeprecatedKey(id, owner));
    await promisifyRequest(store.transaction);
  });
}

export async function clearAllGroupMeta(): Promise<void> {
  await clear(groupMetaStore);
}

// ---------------------------------------------------------------------------
// Member profiles
// ---------------------------------------------------------------------------

const memberProfileKey = (groupId: string) => `group:${groupId}`;

export async function loadMemberProfiles(groupId: string): Promise<MemberProfile[]> {
  const stored = await get<unknown>(memberProfileKey(groupId), memberProfileStore);
  if (!Array.isArray(stored)) return [];
  // Bug stored-group-avatars-not-resanitized: rows stored before the avatar-URL
  // check are re-validated on every read (drop an unsafe avatar, keep the rest
  // of the profile). The next write through mergeMemberProfile persists the
  // sanitized row.
  return stored.map((p) =>
    p && typeof p === 'object' ? { ...(p as MemberProfile), avatar: sanitizeStoredAvatar((p as MemberProfile).avatar) } : p,
  ) as MemberProfile[];
}

export async function saveMemberProfiles(groupId: string, profiles: MemberProfile[]): Promise<void> {
  await set(memberProfileKey(groupId), profiles, memberProfileStore);
}

/**
 * Merge an incoming MemberProfile using last-writer-wins by updatedAt timestamp.
 * Returns true if the incoming profile was newer and replaced/added the stored one;
 * false if the stored profile was equally or more recent (no update performed).
 */
export async function mergeMemberProfile(
  groupId: string,
  profile: MemberProfile
): Promise<boolean> {
  const existing = await loadMemberProfiles(groupId);
  const idx = existing.findIndex((p) => p.pubkeyHex === profile.pubkeyHex);

  if (idx === -1) {
    existing.push(profile);
  } else {
    // LWW by ISO timestamp; preserve signedEvent if incoming has none
    if (profile.updatedAt > existing[idx].updatedAt) {
      existing[idx] = {
        ...profile,
        ...(profile.signedEvent ? {} : { signedEvent: existing[idx].signedEvent }),
      };
    } else {
      return false; // stored profile is equally or more recent — no-op, zero IDB write (AC-039)
    }
  }

  await saveMemberProfiles(groupId, existing);
  return true;
}

export async function clearMemberProfiles(groupId: string): Promise<void> {
  await del(memberProfileKey(groupId), memberProfileStore);
}

/**
 * Remove a single member's profile entry from a group's stored profile list.
 * Mirrors mergeMemberProfile's read-filter-rewrite pattern: only writes back
 * to IDB when the target pubkey was actually present (no-op-write avoidance).
 * Never throws when the pubkey has no stored entry, or when the group has no
 * stored profiles at all.
 */
export async function deleteMemberProfile(groupId: string, pubkey: string): Promise<void> {
  const existing = await loadMemberProfiles(groupId);
  const filtered = existing.filter((p) => p.pubkeyHex.toLowerCase() !== pubkey.toLowerCase());

  if (filtered.length !== existing.length) {
    await saveMemberProfiles(groupId, filtered);
  }
}

// ---------------------------------------------------------------------------
// Clear all group data (for resetAllData)
// ---------------------------------------------------------------------------

export async function clearAllGroupData(sponsorPubkey?: string): Promise<void> {
  if (sponsorPubkey === undefined) await clearAllGroupMeta();
  else await groupMetaStore('readwrite', (store) => {
    // Account cleanup may remove all remaining overlays. Only a device-wide reset removes the deletion markers.
    store.delete(IDBKeyRange.bound('', [], false, true));
    return promisifyRequest(store.transaction);
  });
  await clear(memberProfileStore);
  await clearProfileRequestMemos('*'); // clear all — groupId filter handled internally
  if (sponsorPubkey === undefined) await clearAllPendingDirectInvites();
  else await clearAllPendingDirectInvites(sponsorPubkey);
}
