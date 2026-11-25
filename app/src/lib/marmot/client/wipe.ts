import type { WritableStores, WipeMarker } from '@941design/marmot/storage';

/** Durable intent, written before the library's atomic wipe transaction. */
export interface WipeCheckpoint {
  read(pubkey: string): Promise<{ previousMarker: WipeMarker | null } | undefined>;
  write(pubkey: string, previousMarker: WipeMarker | null): Promise<void>;
  clear(pubkey: string): Promise<void>;
}

/**
 * Seam `IncompatibleWipePlan`: the app-side step of an incompatible wipe, injected by the composition root
 * through `AccountLifecycleOptions`. This module never imports the overlay or the deprecation module.
 *
 * `deprecateAccount` MUST leave every overlay row the account owns deprecated (reason `incompatible`, first
 * `reason`/`at` kept, group history untouched) with its library-dependent state cleared (AC-DEP-4/8), MUST NOT
 * touch another account's rows (AC-DEP-6) and MUST be idempotent: it is the tail that a resume replays. It never
 * deletes history (AC-DEP-9 is the explicit wipe's job, `clearAllGroupData`, and is not part of this path).
 *
 * ORDERING PRECONDITION (deprecation ledger obligation): session disposal has been ATTEMPTED when either
 * caller runs the plan. `wipe` runs inside `beforeStoresClose`, which `createTeardown` calls after it has tried
 * the history sink (= the session, whose `dispose` awaits in-flight writes and gates later ones) and the client
 * dispose; a rejecting step does NOT stop `beforeStoresClose` from running. A session whose dispose failed may
 * therefore still issue a late overlay write. Such a write is refused once the session's `disposed` flag is set
 * (its `assertLease`), and `MarmotContext` disposes the membership even when an earlier dispose step rejects. A
 * session that is genuinely never disposed is not guarded by the overlay writer: `saveGroup({live:true})` revives a
 * deprecated row it sees as listed, so disposal, not `PRESERVED_FIELDS`, is the guard.
 * `resumeWipeCleanup` runs in `beforeClientConstruction`, before the session is built. The library lease
 * (`stores.lease.held`, checked by both) keeps any other tab's session of the account away.
 */
export interface IncompatibleWipePlan {
  deprecateAccount(account: string): Promise<void>;
}

/** `proceed`, or the reason the wipe must not start (AC-VER-2). */
type BuildGuardVerdict = 'proceed' | 'stale-build' | 'unverifiable';

/** Why a wipe was refused: the published build differs from this tab's bundle, or could not be read. */
export type BuildRefusal = Exclude<BuildGuardVerdict, 'proceed'>;

/**
 * Port consulted first by `StoreWipeGuard.wipe`: no destructive or stateful step (attempt flag, checkpoint,
 * deprecation, library wipe) runs unless it answers `proceed`. A refusal ends the wipe as `unsupported` and
 * does not use up the page's single attempt, so a later check (the lifecycle's refusal retry, or the next
 * startup) can still wipe once. The composition root supplies the `fetchPublishedBuildId`-backed implementation
 * (`createPublishedBuildGuard`).
 */
export interface BuildGuard {
  /** `signal` aborts a pending check (the lifecycle was stopped): the check then answers `unverifiable`. */
  check(signal?: AbortSignal): Promise<BuildGuardVerdict>;
}

function sameMarker(a: WipeMarker | null | undefined, b: WipeMarker | null | undefined): boolean {
  return (a == null && b == null) || (a != null && b != null &&
    a.at === b.at && a.reason === b.reason && a.engine === b.engine && a.tsMls === b.tsMls);
}

/**
 * The idempotent tail of an incompatible wipe: once the library wipe is known to be committed, (re)deprecate the
 * account's rows and clear the intent. An intent whose wipe never committed is left alone (the incompatible
 * store makes the next startup wipe again, and every row was deprecated before the library wipe could commit).
 */
export async function resumeWipeCleanup(stores: WritableStores, checkpoint: WipeCheckpoint, plan: IncompatibleWipePlan): Promise<void> {
  if (!stores.lease.held) throw new Error('Cannot recover wipe without the account lease');
  const pubkey = stores.account.account;
  const intent = await checkpoint.read(pubkey);
  if (!intent) return;
  const marker = await stores.account.wipeMarker();
  if (!marker || marker.reason !== 'incompatible' || sameMarker(marker, intent.previousMarker)) return;
  if (!stores.lease.held) throw new Error('Account lease lost during wipe recovery');
  await plan.deprecateAccount(pubkey);
  if (!stores.lease.held) throw new Error('Account lease lost during wipe recovery');
  await checkpoint.clear(pubkey);
}

export interface StoreWipeGuard {
  /**
   * `wiped`; a {@link BuildRefusal} when the build guard refused (nothing was touched, the attempt is kept); or
   * `unsupported` when the page already used its attempt, the lease is not held, or the caller is no longer live
   * (`isLive` false after the build verdict: the lifecycle was stopped or the device reset).
   */
  wipe(stores: WritableStores, plan: IncompatibleWipePlan, checkpoint: WipeCheckpoint, isLive?: () => boolean, signal?: AbortSignal): Promise<'wiped' | 'unsupported' | BuildRefusal>;
}

/**
 * One guard per page load: it allows at most one incompatible wipe (AC-DEP-10 / adoption AC-WIPE-3).
 *
 * Order of a wipe: build guard -> attempt flag -> checkpoint -> `plan.deprecateAccount` -> library wipe ->
 * (resume tail: deprecate again, a no-op by idempotency) -> checkpoint clear. A failing plan rejects BEFORE the
 * library store is wiped, so no stop point can leave a wiped library with live (undeprecated) rows.
 */
export function createStoreWipeGuard(deps: { buildGuard: BuildGuard }): StoreWipeGuard {
  let attempted = false;
  return {
    async wipe(stores, plan, checkpoint, isLive = () => true, signal) {
      if (attempted || !stores.lease.held) return 'unsupported';
      const verdict = await deps.buildGuard.check(signal);
      if (verdict !== 'proceed') return isLive() ? verdict : 'unsupported';
      // Re-check: the guard may have awaited a network round trip, during which the lifecycle may have stopped.
      if (attempted || !stores.lease.held || !isLive()) return 'unsupported';
      attempted = true;
      const pubkey = stores.account.account;
      const previousMarker = await stores.account.wipeMarker() ?? null;
      // The library uses millisecond timestamps, so an equal or future prior
      // timestamp cannot safely distinguish a committed wipe after a crash.
      if (previousMarker && previousMarker.at >= Date.now()) throw new Error('Cannot distinguish the next wipe marker');
      await checkpoint.write(pubkey, previousMarker);
      if (!stores.lease.held) throw new Error('Account lease lost before wipe');
      await plan.deprecateAccount(pubkey);
      if (!stores.lease.held) throw new Error('Account lease lost before wipe');
      const committed = await stores.account.wipe({ reason: 'incompatible' });
      if (sameMarker(committed, previousMarker)) throw new Error('Cannot distinguish committed wipe marker');
      await resumeWipeCleanup(stores, checkpoint, plan);
      return 'wiped';
    },
  };
}
