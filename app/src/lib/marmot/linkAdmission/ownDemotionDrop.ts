/**
 * Drop on own demotion (module `handover-sync`; AC-HAND-4, decision DD19: an honest client drops everything immediately).
 *
 * When this account stops being an admin of a group (demotion, removal, leave of the admin role), it drops, for that group:
 *   - the link PRIVATE KEYS and the live link records that hold them (so nothing can unwrap a request addressed to a link
 *     any more) and, with them, the link-key subscriptions (the S3 hook that runs before this one stops the connections; the
 *     removal notice below also closes a late one and drops the link's seen-set, so a re-promotion backfills from scratch),
 *   - the pending join-request rows of those links and their badge contribution, and the core's remembered rumor ids of those
 *     rows (so a re-promotion shows the same undecided request again instead of rejecting it as `seen`),
 * and it KEEPS the tombstones (they hold no key and keep an already decided request decided) and the expired-record stubs
 * (identity and dates only; they are the "never re-insert or re-date" memory of the link store). The account re-obtains
 * everything else through a handover or a sync request after a re-promotion.
 *
 * Scope. The link store and the pending-request store are shared by every local account. Only records whose `ownerPubkey` is
 * the own account are touched; a row is dropped only when its link is one of those. A row whose link another local account
 * owns, and an ORPHAN row (its link record is gone, so no account can be attributed: it may belong to another local account
 * that still administers the group), are left alone; an orphan ends with the pending-request TTL prune.
 *
 * Authority. The drop runs only while the live group state says the account is NOT an active admin (`isActiveAdmin` is
 * `false`): never on an unreadable or unknown group, and never when the account is an admin again by the time the job runs.
 * The active list (listed AND holding a leaf) is what counts, never the raw listed admins.
 *
 * Concurrency. Runs on the inbound handler's serial chain (`inbound.runExclusive`), so no handover insert interleaves, and
 * takes the acceptance per-group lock for the rows (lock order: inbound chain, then the group lock). Rows go first, records
 * after: a crash in between leaves records that the session-start reconciliation sees as "demoted, still holding keys" and
 * drops again. Nothing here sends anything. Failures are reported by reason code; the drop never rejects.
 */
import type { InviteLink } from '../inviteLinkStorage';

interface OwnDemotionDropDeps {
  /** The session account (hex). */
  ownPubkey: string;
  links: {
    /** Every record of the group in the shared link store, whichever account owns it. */
    loadGroup(groupId: string): Promise<readonly InviteLink[]>;
    get(nonce: string): Promise<InviteLink | undefined>;
    /** Lease-guarded removal of one record. */
    remove(nonce: string): Promise<void>;
  };
  /**
   * Removes the pending rows of `groupId` for which `shouldDrop(nonce)` holds, under the acceptance per-group lock, with the
   * badge and the core's remembered rumor ids taken care of; resolves the number removed.
   */
  dropRows(groupId: string, shouldDrop: (nonce: string) => Promise<boolean>): Promise<number>;
  /** The inbound handler's serial chain (`AdminChannelInbound.runExclusive`). */
  inbound: { runExclusive<T>(job: () => Promise<T>): Promise<T> };
  /** The record of `nonce` left the store: the link-key receive path closes it and drops its seen-set. Synchronous, never throws. */
  notifyRemoved(groupId: string, nonce: string): void;
  /** `false` only when the live group state says the account is no active admin; `undefined` for an unknown or unreadable group. */
  isActiveAdmin(groupId: string): boolean | undefined;
  allowed(): boolean;
  /** Receives sanitized, reason-code-only errors. */
  onError(error: unknown): void;
}

interface OwnDemotionDropResult {
  status: 'dropped' | 'skipped';
  /** `skipped` only: why (`not-allowed`, `still-admin`, `group-unknown`, `failed`). */
  reason?: string;
  links: number;
  rows: number;
}

export function createOwnDemotionDrop(deps: OwnDemotionDropDeps) {
  if (!deps) throw new TypeError('createOwnDemotionDrop: dependencies are required');
  for (const [name, value] of [
    ['links.loadGroup', deps.links?.loadGroup], ['links.get', deps.links?.get], ['links.remove', deps.links?.remove], ['dropRows', deps.dropRows],
    ['inbound.runExclusive', deps.inbound?.runExclusive], ['notifyRemoved', deps.notifyRemoved], ['isActiveAdmin', deps.isActiveAdmin],
    ['allowed', deps.allowed], ['onError', deps.onError],
  ] as const) {
    if (typeof value !== 'function') throw new TypeError(`createOwnDemotionDrop: required dependency "${name}" is missing`);
  }
  if (typeof deps.ownPubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(deps.ownPubkey)) {
    throw new TypeError('createOwnDemotionDrop: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const own = deps.ownPubkey.toLowerCase();
  const ownRecord = (record: Pick<InviteLink, 'ownerPubkey'> | undefined) => record?.ownerPubkey?.toLowerCase() === own;

  const report = (message: string, code: string) => {
    try {
      deps.onError(Object.assign(new Error(message), { code }));
    } catch {
      /* diagnostics only */
    }
  };

  /** Never rejects. */
  const drop = async (groupId: string): Promise<OwnDemotionDropResult> => {
    const skipped = (reason: string): OwnDemotionDropResult => ({ status: 'skipped', reason, links: 0, rows: 0 });
    if (!deps.allowed()) return skipped('not-allowed');
    try {
      return await deps.inbound.runExclusive(async (): Promise<OwnDemotionDropResult> => {
        if (!deps.allowed()) return skipped('not-allowed');
        // Decided inside the chain, right before the work: an account that is an admin again keeps everything.
        const admin = deps.isActiveAdmin(groupId);
        if (admin === true) return skipped('still-admin');
        if (admin === undefined) return skipped('group-unknown');
        const mine = (await deps.links.loadGroup(groupId)).filter((record) => record.groupId === groupId && ownRecord(record));
        const mineNonces = new Set(mine.map((record) => record.nonce));
        // The rows first (a crash after them leaves records that the reconciliation drops again), then the records.
        const rows = await deps.dropRows(groupId, async (nonce) => mineNonces.has(nonce));
        let links = 0;
        for (const record of mine) {
          if (record.expiredStub === true) continue; // identity and dates only: kept, like a tombstone
          if (!deps.allowed()) return { status: 'dropped', links, rows };
          // Re-read: the record is dropped only while it still is this account's (another tab or a conflicting insert may have changed it).
          const current = await deps.links.get(record.nonce);
          if (!current || current.groupId !== groupId || !ownRecord(current) || current.expiredStub === true) continue;
          await deps.links.remove(record.nonce);
          links += 1;
          try {
            deps.notifyRemoved(groupId, record.nonce);
          } catch {
            report('own-demotion removal notice failed', 'notify-threw');
          }
        }
        return { status: 'dropped', links, rows };
      });
    } catch {
      report('own-demotion drop failed', 'drop-failed');
      return skipped('failed');
    }
  };

  return { drop };
}

