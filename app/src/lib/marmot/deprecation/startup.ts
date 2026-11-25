/**
 * Startup composition of the legacy claim, kept out of the React provider so it is testable as behaviour:
 * the shared claim run, the account whose claim is safe to start, the client-less listing, and the
 * claim -> reconcile -> sync sequence run once a client has listed its groups.
 */
import type { Group } from '@/src/types';
import { isDeprecated, loadAllGroups } from '../groupStorage';
import { claimLegacyGroups, readPendingGroupIds, type ClaimSessionPort, type PendingGroupIds } from './claimLegacyGroups';

type SessionGetter = () => ClaimSessionPort | undefined;
type Warn = (message: string, error: unknown) => void;
const warnToConsole: Warn = (message, error) => console.warn(message, error);

type LegacyAdminReader = Parameters<typeof claimLegacyGroups>[1]['readLegacyAdmins'];

interface ClaimOnceDeps {
  /** The legacy decoder (`legacy` module), injected by the composition root: this module never imports `legacy`. */
  readLegacyAdmins: LegacyAdminReader;
  claim?: typeof claimLegacyGroups;
}

/** Ids this page load moved into the owner's deprecated groups, per owner: the only ones whose held invite contexts can be stale. */
const claimedThisPage = new Map<string, Set<string>>();

function noteClaimedId(owner: string, id: string): void {
  const known = claimedThisPage.get(owner) ?? new Set<string>();
  known.add(id);
  claimedThisPage.set(owner, known);
}

/** The ids of a resolved run (a claim seam that reports only through its result). */
function noteClaimed(owner: string, result: unknown): void {
  const claimed = (result as { claimed?: unknown } | null | undefined)?.claimed;
  if (Array.isArray(claimed)) for (const id of claimed) if (typeof id === 'string') noteClaimedId(owner, id);
}

/**
 * The account that owns the stored group rows: the live session's account, else the one its client resolved, else the
 * overlay owner read before any client runs. One rule, lowercased once, for the overlay reads and the exposed account.
 */
export function accountOwnerOf(input: { session?: string | null; resolved?: string | null; listOwner?: string | null }): string | null {
  return (input.session ?? input.resolved ?? input.listOwner)?.toLowerCase() ?? null;
}

const claimsInFlight = new Map<string, { run: Promise<unknown>; getters: Set<SessionGetter> }>();

/**
 * Claims the account's legacy overlay rows as deprecated groups (AC-DEP-1). Needs no client, signer or
 * lease, so every caller (the claim effect, the lifecycle effect, the post-listing step) may call it;
 * calls overlapping in this tab share one run, and the claim itself is idempotent and serialised across tabs.
 * Every caller's session getter joins the shared run: each row uses the first getter that yields a session
 * when that row is reached, so a session that opens after the run began (or a later caller's) is not dropped.
 * `deps` (decoder, `claim`) apply only to the caller that starts the run: a caller joining a run already in
 * flight shares that run and its deps, and its own `deps` are ignored (only its session getter joins).
 */
export function claimLegacyOnce(owner: string, session: SessionGetter | undefined, deps: ClaimOnceDeps): Promise<unknown> {
  const key = owner.toLowerCase();
  let entry = claimsInFlight.get(key);
  if (!entry) {
    const getters = new Set<SessionGetter>();
    const started: { run: Promise<unknown>; getters: Set<SessionGetter> } = {
      getters,
      run: (deps.claim ?? claimLegacyGroups)(key, {
        readLegacyAdmins: deps.readLegacyAdmins,
        onClaimed: (id) => noteClaimedId(key, id),
        session: () => {
          for (const getter of getters) {
            const port = getter();
            if (port) return port;
          }
          return undefined;
        },
      }).then((result) => { noteClaimed(key, result); return result; })
        .finally(() => { if (claimsInFlight.get(key) === started) claimsInFlight.delete(key); }),
    };
    claimsInFlight.set(key, started);
    entry = started;
  }
  if (session) entry.getters.add(session);
  return entry.run;
}

/** The claim's view of a running session: exclusive with sync/accept per group, and contexts discarded through its own store. */
export function claimPortOf(
  session: { membership: { purger: { withGroupLock<T>(id: string, task: () => Promise<T>): Promise<T> }; contexts: { discard(match: { groupId: string }): Promise<unknown> } } } | null | undefined,
  pendingInvitationGroupIds?: PendingGroupIds,
): ClaimSessionPort | undefined {
  if (!session) return undefined;
  const { purger, contexts } = session.membership;
  return {
    withGroupLock: (groupId, task) => purger.withGroupLock(groupId, task),
    discardInviteContexts: async (groupId) => { await contexts.discard({ groupId }); },
    pendingInvitationGroupIds,
  };
}

/**
 * The account whose legacy rows may be claimed now, or null to defer. Only a VERIFIED account claims:
 * local = the stored key's own pubkey; NIP-46 = the `get_public_key`-verified binding; NIP-07 = the
 * extension's pubkey, which is only known once the signer is active (before that the stored value may be a
 * previous extension account). A deferred account is claimed by `onAccountResolved` once its client resolves it.
 */
export function claimOwnerOf(input: {
  signerMode: string; pubkeyHex: string | null | undefined; signerAccountPubkey: string | null; signerAvailable: boolean;
}): string | null {
  if (input.signerMode === 'local') return input.pubkeyHex ?? null;
  if (input.signerMode === 'nip07') return input.signerAvailable ? input.signerAccountPubkey : null;
  return input.signerAccountPubkey;
}

/**
 * The account whose stored groups may be listed while no client runs (AC-DEP-11), or null to list nothing.
 * A verified account (local key, NIP-46 binding) lists without a client. A NIP-07 account lists only once the
 * extension reports it (`signerAvailable`): until then the stored value may be a previous extension account,
 * so no group of it is shown and the waiting state stands in.
 */
export function listOwnerOf(input: {
  signerMode: string; pubkeyHex: string | null | undefined; signerAccountPubkey: string | null; signerAvailable: boolean;
}): string | null {
  const owner = input.signerMode === 'local' ? input.pubkeyHex
    : input.signerMode === 'nip07' && !input.signerAvailable ? null
    : input.signerAccountPubkey;
  return owner?.toLowerCase() ?? null;
}

/**
 * Lists the owner's stored groups (deprecated ones included) while no client runs, and again after the claim.
 * Returns the cleanup: afterwards a still-pending claim or read publishes nothing and the refresh slot is
 * released (only when it still holds this run's closure, so a newer run's closure is never cleared).
 */
export function listStoredGroupsWithoutClient(options: {
  /** Lower-case owner of the listing; null lists nothing. */
  owner: string | null;
  /** Verified claim owner (see `claimOwnerOf`); null skips the claim. */
  claimOwner: string | null;
  claim: (owner: string) => Promise<unknown>;
  refreshSlot: { current: (() => void) | null };
  publish(own: Group[], active: Group[]): void;
  loadRows?: () => Promise<Group[]>;
  warn?: Warn;
}): () => void {
  const { owner, refreshSlot } = options;
  if (!owner) return () => {};
  const warn = options.warn ?? warnToConsole;
  let live = true;
  const refresh = () => {
    void (options.loadRows ?? loadAllGroups)().then((rows) => {
      if (!live) return;
      const own = rows.filter((group) => group.accountPubkey === owner);
      options.publish(own, own.filter((group) => !isDeprecated(group)));
    }).catch((error) => warn('[marmot] stored group listing failed', error));
  };
  refreshSlot.current = refresh;
  refresh();
  if (options.claimOwner) {
    void options.claim(options.claimOwner)
      .catch((error) => warn('[marmot] legacy group claim failed', error))
      .then(() => { if (live) refresh(); });
  }
  return () => {
    live = false;
    if (refreshSlot.current === refresh) refreshSlot.current = null;
  };
}

/**
 * Runs once a client has listed its groups: claim -> discard held invite contexts of the owner's deprecated
 * rows -> reconcile -> sync. A failed claim never blocks the rest (reconcile only ever purges rows the owner
 * holds, so an unclaimed legacy row survives); the claim happens-before reconcile reads the rows.
 */
export async function claimThenReconcile(options: {
  owner: string;
  /** The legacy decoder, injected by the composition root (see `claimLegacyOnce`). */
  readLegacyAdmins: LegacyAdminReader;
  /** Test seam: replaces the real claim run. */
  claim?: typeof claimLegacyGroups;
  session: ClaimSessionPort;
  /**
   * Group ids with a pending invitation: their held contexts belong to that invitation and are never discarded.
   * When the list cannot be read nothing is discarded.
   */
  pendingInvitationGroupIds?: () => Promise<ReadonlySet<string>>;
  loadRows: () => Promise<Group[]>;
  reconcile: (rows: Group[]) => Promise<void>;
  syncListed: () => Promise<void>;
  warn?: Warn;
}): Promise<void> {
  const warn = options.warn ?? warnToConsole;
  await claimLegacyOnce(options.owner, () => options.session, { readLegacyAdmins: options.readLegacyAdmins, claim: options.claim })
    .catch((error) => warn('[marmot] legacy group claim failed', error));
  const rows = await options.loadRows();
  const owner = options.owner.toLowerCase();
  // The claim may have started before this session existed and so cleared held contexts through a standalone
  // store the session's pending view never saw; discard through the session's own store (idempotent, local), but
  // only for groups this page load claimed: contexts of a group claimed in an earlier run are already gone, and one
  // that belongs to a pending invitation is that invitation's context.
  const claimed = claimedThisPage.get(owner);
  const toDiscard = [...new Set(rows
    .filter((row) => row.accountPubkey?.toLowerCase() === owner && isDeprecated(row) && claimed?.has(row.id)).map((row) => row.id))];
  if (toDiscard.length) {
    const pending = await readPendingGroupIds(options.pendingInvitationGroupIds ?? options.session.pendingInvitationGroupIds);
    if (!pending) warn('[marmot] reading pending invitations failed; no invite context is discarded', undefined);
    const ids = pending ? toDiscard.filter((id) => !pending.has(id)) : [];
    await Promise.all(ids.map((id) => options.session.discardInviteContexts(id)
      .catch((error) => warn(`[marmot] discarding invite contexts of ${id} failed`, error))));
  }
  await options.reconcile(rows);
  await options.syncListed();
}
