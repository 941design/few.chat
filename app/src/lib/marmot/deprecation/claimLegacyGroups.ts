/**
 * claimLegacyGroups: turns the pre-adoption (ownerless) overlay rows an account is a member
 * of into that account's deprecated groups, instead of letting startup purge them.
 *
 * Contract (AC-DEP-1, 2, 11, 12, 13; AC-STATE-5):
 * - A bare row is claimed only when its `memberPubkeys` contains the account; any other
 *   row stays untouched (not deprecated, not purged, not shown).
 * - The claim moves the row to the owner key (`<account>:<id>`) as `deprecated: legacy`, with
 *   `adminPubkeys` from the legacy decoder (absent on 'unknown'), history untouched.
 * - When the account already holds a row for the id, the bare row is a stale duplicate
 *   (a pre-adoption tab wrote it) and is dropped; the owner's row is not modified.
 * - Idempotent and monotonic: a second or concurrent run finds nothing left to claim; the
 *   first `deprecated.at` is kept. Runs are serialised per account by a Web Lock (and
 *   in-process), and every row change is one atomic IndexedDB transaction, so two tabs
 *   converge even without the lock.
 * - Needs no client, signer or lease: it works on the stored overlay alone.
 * - Local only; nothing is published.
 * - One legacy row has exactly one owner (AC-DEP-1): the first local account named in it to start the
 *   new build claims it; a later account named in the same row gets no row (history stays intact).
 *
 * The library-dependent state of a newly claimed group (AC-DEP-8) is cleared BEFORE the row
 * is marked: a stop in between leaves the bare row, and the next claim redoes both steps.
 */
import { del, get, set } from 'idb-keyval';
import { bareRowBelongsTo, claimBareGroup, loadAllGroups, loadGroup, loadOwnerRow } from '../groupStorage';
import { clearDeprecatedGroupState, defaultStatePorts, type DeprecatedStatePorts } from './clearDeprecatedState';
import { serialByKey, withAccountLock } from './serial';

/**
 * The running session of the claiming account, when there is one. The claim of an id then runs under
 * the session's per-group lock (exclusive with sync/accept/purge), and held invite contexts are
 * discarded through the session's own contexts store so its pending view drops them.
 */
export interface ClaimSessionPort {
  withGroupLock<T>(groupId: string, task: () => Promise<T>): Promise<T>;
  discardInviteContexts(groupId: string): Promise<void>;
  /** Group ids with a pending invitation (see `readPendingGroupIds`); absent when the session cannot tell. */
  pendingInvitationGroupIds?: PendingGroupIds;
}

/** Lists the group ids that have a pending invitation. */
export type PendingGroupIds = () => Promise<ReadonlySet<string>>;

/**
 * THE rule for held invite contexts of a group the account claims: the context of a group with a pending invitation
 * belongs to that invitation and is kept. Returns the pending ids, or `null` when they cannot be read, in which case
 * nothing is discarded. Used by the claim itself and by the post-listing discard, so both sites agree.
 */
export async function readPendingGroupIds(source: PendingGroupIds | undefined): Promise<ReadonlySet<string> | null> {
  if (!source) return new Set();
  try { return await source(); } catch { return null; }
}

/** How often a row may be deferred by an unreadable legacy state before it is claimed with the admins unknown. */
const MAX_CLAIM_DEFERRALS = 3;

/** Persisted per-row deferral count: a tiny idb-keyval entry per account and group; absent means 0. */
interface DeferralStore {
  count(owner: string, groupId: string): Promise<number>;
  record(owner: string, groupId: string, count: number): Promise<void>;
  clear(owner: string, groupId: string): Promise<void>;
}

const deferralKey = (owner: string, groupId: string) => `few:legacy-claim-deferrals:${owner}:${groupId}`;

const idbDeferralStore: DeferralStore = {
  async count(owner, groupId) {
    const value = await get(deferralKey(owner, groupId));
    return typeof value === 'number' && value > 0 ? value : 0;
  },
  record: (owner, groupId, count) => set(deferralKey(owner, groupId), count),
  clear: (owner, groupId) => del(deferralKey(owner, groupId)),
};

interface ClaimDeps {
  /** Resolved per row, inside the run (a session may open while the run is in flight); undefined when none of the account is running. */
  session?: () => ClaimSessionPort | undefined;
  /**
   * The legacy decoder (`legacy` module, seam LegacyAdminReader). `'unknown'` is definitive (nothing decodable: the row
   * is claimed without admins); `'unavailable'` is a transient read failure (the row stays bare and the next startup
   * retries). Never rejects by contract; a rejection is treated as 'unknown'.
   */
  readLegacyAdmins(groupId: string): Promise<string[] | 'unknown' | 'unavailable'>;
  /**
   * Group ids with a pending invitation, for the standalone (session-less) claim; a running session supplies its own.
   * When neither exists the held contexts are cleared as before; when the read fails nothing is discarded.
   */
  pendingInvitationGroupIds?: PendingGroupIds;
  /** Called for every id this run moved into the owner's deprecated groups, whether or not the run later rejects. */
  onClaimed?: (groupId: string) => void;
  /** Override the persisted deferral counter (tests); defaults to idb-keyval. */
  deferrals?: DeferralStore;
  /** Override the AC-DEP-8 clearing (tests); defaults to the real stores. */
  statePorts?: DeprecatedStatePorts;
  /** Override the per-account lock (tests); defaults to `navigator.locks`. */
  withLock?: <T>(account: string, task: () => Promise<T>) => Promise<T>;
  now?: () => number;
}

interface ClaimResult {
  /** Ids moved to the owner key as deprecated groups by this run. */
  claimed: string[];
  /** Ids whose stale bare duplicate was dropped by this run. */
  dropped: string[];
  /** Ids left bare because the decoder could not read their state right now; the next run retries them. */
  deferred: string[];
}

/** `'unavailable'` is the decoder's transient failure: the caller must not claim the row yet. */
async function adminsOf(read: ClaimDeps['readLegacyAdmins'], groupId: string): Promise<string[] | undefined | 'unavailable'> {
  try {
    const admins = await read(groupId);
    if (admins === 'unavailable') return 'unavailable';
    return Array.isArray(admins) && admins.length ? admins : undefined;
  } catch {
    return undefined;
  }
}

/** Claims every legacy row of `account`; rejects (after attempting all rows) when any row failed. */
export function claimLegacyGroups(account: string, deps: ClaimDeps): Promise<ClaimResult> {
  if (typeof account !== 'string' || !/^[0-9a-f]{64}$/i.test(account)) return Promise.reject(new TypeError('claimLegacyGroups: invalid account'));
  if (typeof deps?.readLegacyAdmins !== 'function') return Promise.reject(new TypeError('claimLegacyGroups: readLegacyAdmins is required'));
  const owner = account.toLowerCase();
  const lock = deps.withLock ?? withAccountLock;
  return lock(owner, () => run(owner, deps));
}

async function run(owner: string, deps: ClaimDeps): Promise<ClaimResult> {
  const rows = await loadAllGroups();
  const held = new Set(rows.filter((row) => row?.accountPubkey?.toLowerCase() === owner).map((row) => row.id));
  // The shared ownership rule (tolerates malformed stored rows): one bad row never stops the others.
  const bare = new Map(rows
    .filter((row) => row && !row.accountPubkey && bareRowBelongsTo(row, owner))
    .map((row) => [row.id, row] as const));
  const at = (deps.now ?? Date.now)();
  const basePorts = deps.statePorts ?? defaultStatePorts;
  const deferrals = deps.deferrals ?? idbDeferralStore;
  const result: ClaimResult = { claimed: [], dropped: [], deferred: [] };
  const failures: unknown[] = [];
  await Promise.all([...bare.keys()].map((id) => {
    return serialByKey(`${owner}:${id}`, () => {
      // The session is looked up when this row's task starts, not once per run: a session opened mid-run joins the later rows.
      const session = deps.session?.();
      const pendingSource = session?.pendingInvitationGroupIds ?? deps.pendingInvitationGroupIds;
      const discard = (groupId: string, account: string) => session ? session.discardInviteContexts(groupId) : basePorts.clearInviteContexts(groupId, account);
      const ports: DeprecatedStatePorts = session || pendingSource
        ? { ...basePorts, clearInviteContexts: async (groupId, account) => {
          if (pendingSource) {
            const pending = await readPendingGroupIds(pendingSource);
            if (!pending || pending.has(groupId)) return;
          }
          await discard(groupId, account);
        } }
        : basePorts;
      const exclusive = <T,>(task: () => Promise<T>) => (session ? session.withGroupLock(id, task) : task());
      return exclusive(async () => {
        try {
          // `held` is a snapshot: an owner row may have appeared since (rejoin/sync). Re-check the owner key BEFORE
          // anything else, so a now-live group never has its state cleared nor its admins decoded; claimBareGroup
          // then drops the bare duplicate. Admins are decoded only after the state clearing succeeded, so a row
          // whose clearing keeps failing costs no repeated (up to 5 s) decoder read.
          let admins: string[] | undefined;
          // Accepted residual window: the owner-key check above and the clearing below are not one
          // transaction (the cleared stores live in several databases), so a rejoin of this group in ANOTHER tab
          // between them is not excluded. The session group lock covers this tab only. Cost if it happens: only the
          // library-dependent state of the just-rejoined group (join requests, invite links, pending invites, held
          // contexts) is cleared; no overlay row is lost, and claimBareGroup then drops the bare duplicate.
          // A deleted group's bare row is masked for this account, so leave it alone before clearing any stores.
          if (!(await loadGroup(id, owner))) return;
          if (!held.has(id) && !(await loadOwnerRow(id, owner))) {
            await clearDeprecatedGroupState(owner, id, ports);
            const read = await adminsOf(deps.readLegacyAdmins, id);
            // A transient read failure must not record "no admins": the row stays bare so the next startup decodes it,
            // but only MAX_CLAIM_DEFERRALS times: a state that never becomes readable must not hide the group (and
            // cost the read timeout at every start) forever, so the row is then claimed with the admins unknown.
            if (read === 'unavailable') {
              const deferred = await deferrals.count(owner, id);
              if (deferred < MAX_CLAIM_DEFERRALS) {
                await deferrals.record(owner, id, deferred + 1);
                result.deferred.push(id);
                return;
              }
              admins = undefined;
            } else {
              admins = read;
            }
          }
          const outcome = await claimBareGroup(id, owner, { at, adminPubkeys: admins });
          if (outcome === 'claimed') { result.claimed.push(id); deps.onClaimed?.(id); }
          else if (outcome === 'dropped') result.dropped.push(id);
          await Promise.resolve().then(() => deferrals.clear(owner, id)).catch(() => {});
        } catch (error) {
          failures.push(error);
        }
      });
    });
  }));
  if (failures.length) throw new AggregateError(failures, `claimLegacyGroups: ${failures.length} group(s) could not be claimed`);
  return result;
}
