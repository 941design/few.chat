/**
 * Local link expiry (module `admission-outcomes`; AC-ADM-8).
 *
 * Every admin evaluates a link's expiry on its own clock and sends NOTHING. When a live, keyed link of this account
 * expires, the record becomes an expired-record stub through the LOCKED `expireLinkToStub` (private key and relay list
 * dropped, `expiresAt`, `usageCount` and `label` kept, decision D-S8), the link-key subscription is stopped (reported to
 * the service as a `removed` link change, which S3's receive path already turns into a `stop`), and the group's
 * tombstone + stub cap is enforced because a stub was added (`tombstones.enforceCap`).
 *
 * When it runs: a timer armed for each watched link (set when a link is added, and for every live link at session
 * start), and a sweep at session start and after every prune. Stub and tombstone PRUNING (`expiresAt + 2 d`) is the
 * prune schedule of the link-admission service (S9 stores, S12 schedule), not this module.
 *
 * Pure module: ports are injected and validated at construction; it logs nothing and never names a link private key
 * (the record is read through `links.loadAll` / `links.get`; whether it holds a key is answered by `holdsLinkKey`).
 */
import { holdsLinkKey, type InviteLink } from '../inviteLinkStorage';
import type { TombstoneStore } from './tombstoneStore';

/** The longest delay a platform timer accepts (a link lives 24 h, so this only bounds a corrupt `expiresAt`). */
const MAX_TIMER_MS = 2 ** 31 - 1;

interface LinkExpiryDeps {
  ownPubkey: string;
  links: {
    get(nonce: string): Promise<InviteLink | undefined>;
    loadAll(): Promise<readonly InviteLink[]>;
    /** Production: the locked `expireLinkToStub`. Resolves the stub identity, `undefined` when nothing was expired. */
    expireToStub(nonce: string, now: number): Promise<{ groupId: string; nonce: string; expiresAt: number } | undefined>;
  };
  tombstones: Pick<TombstoneStore, 'enforceCap'>;
  /** A live link became a stub: the key must stop listening (production: the service's `onLinksChanged` removed). */
  onExpired(change: { groupId: string; nonce: string }): void;
  /** False once the session is disposed or the lease is lost. */
  allowed(): boolean;
  now(): number;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  onError(error: unknown): void;
}

interface LinkExpiry {
  /** Hook slots to register with the link-admission service. */
  hooks: {
    onLinksChanged(change: { groupId: string; nonce: string; change: 'added' | 'removed' }): Promise<void>;
    onSessionStart(): Promise<void>;
    onPrune(): Promise<void>;
  };
  /** Expires every live link of the account that is due, and arms a timer for the rest. */
  sweep(): Promise<void>;
  /** Awaits the expiries started by fired timers. */
  settled(): Promise<void>;
  dispose(): void;
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createLinkExpiry: required dependency "${name}" is missing`);
}

export function createLinkExpiry(deps: LinkExpiryDeps): LinkExpiry {
  if (!deps) throw new TypeError('createLinkExpiry: dependencies are required');
  for (const [name, value] of [
    ['links.get', deps.links?.get], ['links.loadAll', deps.links?.loadAll], ['links.expireToStub', deps.links?.expireToStub],
    ['tombstones.enforceCap', deps.tombstones?.enforceCap], ['onExpired', deps.onExpired], ['allowed', deps.allowed],
    ['now', deps.now], ['onError', deps.onError],
  ] as const) requireFn(value, name);
  const own = deps.ownPubkey.toLowerCase();
  const timers = deps.timers ?? {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const watched = new Map<string, unknown>();
  const running = new Set<Promise<void>>();
  let disposed = false;

  const report = (error: unknown) => {
    try {
      deps.onError(error);
    } catch {
      /* diagnostics only */
    }
  };
  const writable = () => !disposed && deps.allowed();

  /** A live record of THIS account that still holds its key: the only kind that can expire into a stub. */
  const isWatchable = (link: InviteLink | undefined): link is InviteLink =>
    link !== undefined && link.expiredStub !== true && holdsLinkKey(link) &&
    (link.ownerPubkey === undefined || link.ownerPubkey.toLowerCase() === own);

  const unwatch = (nonce: string) => {
    const handle = watched.get(nonce);
    if (handle === undefined) return;
    timers.clearTimeout(handle);
    watched.delete(nonce);
  };

  const expire = async (nonce: string): Promise<void> => {
    if (!writable()) return;
    const stub = await deps.links.expireToStub(nonce, deps.now());
    if (!stub) return;
    unwatch(nonce);
    try {
      deps.onExpired({ groupId: stub.groupId, nonce: stub.nonce });
    } catch (error) {
      report(error);
    }
    // A stub was inserted: it counts toward the per-group cap (an over-cap oldest-expiring entry is evicted).
    try {
      await deps.tombstones.enforceCap(stub.groupId);
    } catch (error) {
      report(error);
    }
  };

  const watch = (link: InviteLink) => {
    unwatch(link.nonce);
    const expiresAt = link.expiresAt ?? link.createdAt + 86_400_000;
    const delay = Math.min(Math.max(expiresAt - deps.now(), 0), MAX_TIMER_MS);
    const handle = timers.setTimeout(() => {
      watched.delete(link.nonce);
      if (deps.now() < expiresAt) {
        // A platform timer can fire early (or the clock moved back): look again instead of expiring too soon.
        void sweepOne(link.nonce);
        return;
      }
      const run = expire(link.nonce).catch(report).finally(() => { running.delete(run); });
      running.add(run);
    }, delay);
    (handle as { unref?: () => void } | undefined)?.unref?.();
    watched.set(link.nonce, handle);
  };

  const consider = async (link: InviteLink | undefined): Promise<void> => {
    if (!writable() || !isWatchable(link)) return;
    const expiresAt = link.expiresAt ?? link.createdAt + 86_400_000;
    if (deps.now() >= expiresAt) await expire(link.nonce);
    else watch(link);
  };

  const sweepOne = async (nonce: string): Promise<void> => {
    try {
      await consider(await deps.links.get(nonce));
    } catch (error) {
      report(error);
    }
  };

  const sweep = async (): Promise<void> => {
    if (!writable()) return;
    let all: readonly InviteLink[];
    try {
      all = await deps.links.loadAll();
    } catch (error) {
      report(error);
      return;
    }
    for (const link of all) {
      try {
        await consider(link);
      } catch (error) {
        report(error);
      }
    }
  };

  return {
    hooks: {
      async onLinksChanged(change) {
        if (change.change === 'removed') {
          unwatch(change.nonce);
          return;
        }
        await sweepOne(change.nonce);
      },
      onSessionStart: sweep,
      onPrune: sweep,
    },
    sweep,
    async settled() {
      while (running.size > 0) await Promise.all([...running]);
    },
    dispose() {
      disposed = true;
      for (const handle of watched.values()) timers.clearTimeout(handle);
      watched.clear();
    },
  };
}
