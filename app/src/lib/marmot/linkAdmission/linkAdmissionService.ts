/**
 * The link-admission service (module `link-admission-service`; AC-CHAN-4, AC-HAND-3, AC-PRIV-2): the per-session
 * composition of the admission modules. `groupSessionMembership.ts` (the composition root) builds exactly one per
 * account session and hands it the session's own ports: link relay set, link-key publish, guarded link-store writes,
 * the session tombstone and parking stores, the inbound handler's serial chain, and the v1 admin channel.
 *
 * Owned behaviour:
 *   - `createLink`: the maker-side creation path. Order is `createMakerLink`'s (10050 published and acknowledged, then an
 *     insert-only persist under a session-bound `allowed()`, then the URL) and only then `link-created` goes to the other
 *     admins through `AdminChannel.send`, built by `toWireLinkRecord` (so usageCount, label, muted, expiryNotified and
 *     expiryAcknowledged never leave). The relay set and publish port are ALWAYS the session's. The keypair is generated
 *     here and never leaves this call except inside the stored record, the 10050 signing and the gift wraps.
 *   - `deleteLink`: `deleteMakerLink` (local removal first, then the NIP-09 deletion) with the removal run on the inbound
 *     handler's serial chain together with the AC-ADM-7 deletion tombstone (tombstone BEFORE removal), then `link-deleted`
 *     to the other admins from `onRemoved`.
 *   - `onAdminsChanged` / `onMembersChanged`: re-evaluate the group's parked messages (AC-HAND-3), then run the hooks.
 *   - the prune schedule: both stores are pruned at session start and on an interval, then the `onPrune` hooks run (S3 drops
 *     the expired link-key seen-sets); the interval starts its sweep through `defer`, like every hook.
 *   - the session-start gate: hooks of `onSessionStart` run only once every held group is attached (or after a grace
 *     period), because a held-but-unattached admin-channel delivery is only retried on the library's inbox passes.
 *
 * Hooks owned by other stories (S3 link-key subscriptions, S5 handover / sync / own-demotion drop) register with `registerHooks`;
 * a slot with no registered hook is a no-op. The relay-recovery signal reaches the `onRelayReconnect` slot through
 * `onRelayReconnect()` (only once the session-start hooks ran: before that, the start itself asks).
 *
 * Calling context (one contract for every hook slot): a hook NEVER runs inside the library frame, so it may send on the
 * admin channel directly. `onAdminsChanged` / `onMembersChanged` / `onOwnDemotion` run as jobs the session enqueued;
 * `onSessionStart` runs from `onSessionStart()` (itself an enqueued job) or, once a late group attaches or the grace
 * timer fires, from a job started through the `defer` port (production: the session queue); `onLinksChanged` is started
 * through `defer` as well, because the inbound handler reports link changes from inside the frame. Nothing here starts a
 * hook inline from a group listener, an inbound handler or a timer callback.
 *
 * Deadlock hazard: the inbound ports `onSyncRequest` and `onRequestForwarded` run INSIDE the inbound serial chain, so
 * they may enqueue work but must never await enqueued work (the enqueued job can itself wait on that chain).
 *
 * `createLink` and `deleteLink` are called from UI handlers, never from an inbox handler (`sendInboxRumor` rejects
 * `reentrant` inside one).
 *
 * Secrets: the link private key is read only from the link record (`toWireLinkRecord`, `createMakerLink`). Nothing here
 * logs a record, a message or a raw error: failures are reported as a sanitized error carrying a name/code only.
 */
import { isReplicableLink, type InviteLink, type LinkInsertOutcome } from '../inviteLinkStorage';
import type { AdminChannel, AdminSendResult } from './adminChannel';
import { toWireLinkRecord } from './adminChannel';
import type { AdminInboundLinkChange } from './adminChannelInbound';
import { createMakerLink } from './createMakerLink';
import { deleteMakerLink } from './deleteMakerLink';
import { generateLinkKeyPair, LinkKeyPublishError, type LinkKeyPair, type LinkKeyPublish } from './linkKey';
import { isStored, tombstoneExpiryBasis, type TombstoneStore } from './tombstoneStore';
import type { ParkingStore } from './parkingStore';

/** How often both stores are pruned while the session lives (they are also pruned at session start). */
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** After this long the session-start hooks run even if a held group never attached (a stuck group must not silence them). */
export const SESSION_START_ATTACH_GRACE_MS = 30_000;

/**
 * What an admin-list or roster change carries (lowercase hex). `previous` is the last list this session saw; on the
 * group's first sync of a session an admin change carries the stored overlay snapshot instead (so a change made while no
 * session ran is still an edge), and it is undefined only when nothing was known (a fresh install).
 */
interface GroupRosterChange {
  groupId: string;
  previous: readonly string[] | undefined;
  current: readonly string[];
}

/** Hooks later stories register. Every one is optional; a throwing or rejecting hook is reported and never breaks the service. */
export interface LinkAdmissionHooks {
  /** A link record was added to or removed from the local store (S3 keeps its link-key subscriptions in step). */
  onLinksChanged?(change: AdminInboundLinkChange): void | Promise<void>;
  /** The group's admin list changed (S5: every observing admin hands a newly promoted admin the handover; the own promotion arms the AC-HAND-2(b) wait). */
  onAdminsChanged?(change: GroupRosterChange): void | Promise<void>;
  onMembersChanged?(change: GroupRosterChange): void | Promise<void>;
  /** The own account stopped being an admin of `groupId` (S5 drops what it held for it). */
  onOwnDemotion?(groupId: string): void | Promise<void>;
  /** Runs once per session, after every held group attached (S5 sends the AC-HAND-2(c) sync requests). */
  onSessionStart?(session: { groupIds: readonly string[] }): void | Promise<void>;
  /** After every prune sweep (session start and each prune interval): S3 drops the expired link-key seen-sets. */
  onPrune?(): void | Promise<void>;
  /** A relay of the session's public set recovered after an outage (S5 sends the AC-HAND-2(c) sync requests, rate limited). */
  onRelayReconnect?(): void | Promise<void>;
}

export interface LinkAdmissionServiceDeps {
  /** The session account (hex). */
  ownPubkey: string;
  channel: AdminChannel;
  /** The session's relay set for new links (production: `membership.linkRelaySet`). */
  linkRelaySet: () => readonly string[];
  /** Publishes a link-key-signed event through the session transport (production: `membership.publishLinkKeyEvent`). */
  publish: LinkKeyPublish;
  links: {
    get(nonce: string): Promise<InviteLink | undefined>;
    /** Insert-only; production binds `insertLinkRecordIfAbsent` behind the lease guard. */
    insert(link: InviteLink, allowed: (link: InviteLink) => boolean): Promise<LinkInsertOutcome>;
    remove(nonce: string): Promise<void>;
  };
  tombstones: Pick<TombstoneStore, 'add' | 'prune'>;
  parking: Pick<ParkingStore, 'prune'>;
  inbound: {
    reevaluateParked(groupId: string): Promise<unknown>;
    runExclusive<T>(job: () => Promise<T>): Promise<T>;
  };
  /** Session-bound: false once the account is cleared, the lease is lost or the session disposed. */
  allowed: () => boolean;
  /** Group ids that are held locally (non-deprecated overlay row) but not attached yet. */
  heldUnattachedGroupIds: () => Promise<readonly string[]>;
  /** Group ids attached to the live set. */
  attachedGroupIds: () => readonly string[];
  /**
   * The group's ACTIVE admins (lowercase hex) from the live handle; throws or rejects when the group cannot be read.
   * With `groupHoldsKeyedLinks` it drives the session-start own-demotion reconciliation; either one missing disables it.
   */
  activeAdminsOf?: (groupId: string) => readonly string[] | Promise<readonly string[]>;
  /** True while the link store still holds a record of `groupId` that carries a link private key (stubs carry none). */
  groupHoldsKeyedLinks?: (groupId: string) => Promise<boolean>;
  now: () => number;
  /**
   * Starts a job outside the library frame (production: the session queue). Every firing the service does not already
   * run inside an enqueued job (a late group attach, the grace timer) goes through it; the job reports its own errors.
   */
  defer: (job: () => Promise<void>) => void;
  /** Receives sanitized errors only (a name / code, never a chain that could carry key material). */
  onError: (error: unknown) => void;
  /** Test seams. */
  generateKeyPair?: () => LinkKeyPair;
  publishOptions?: { attempts?: number; retryDelayMs?: number; sleep?: (ms: number) => Promise<void> };
  timers?: {
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
  pruneIntervalMs?: number;
  sessionStartGraceMs?: number;
}

export interface CreateLinkInput {
  groupId: string;
  groupName: string;
  /** The dialog's nonce for this opening. */
  nonce: string;
  /** The maker account's npub (the URL's legacy `admin=`). */
  adminNpub: string;
  /**
   * Asked inside the per-nonce insert lock with a key-free view of the candidate (nonce and owner only): false (dialog closed, unmounted, another account)
   * refuses the write and the orphan 10050 is deleted. The session-bound `allowed()` is always applied as well.
   */
  isStillWanted?: (candidate: { nonce: string; ownerPubkey?: string }) => boolean;
}

interface CreateLinkResult {
  link: InviteLink;
  url: string;
  /**
   * The best-effort `link-created` delivery. Never rejects; `null` when nothing was sent or the send failed (reported).
   * Local creation does not wait for it (AC-HAND-6: the local effect stands whatever the recipients do).
   */
  replication: Promise<AdminSendResult | null>;
}

export interface DeleteLinkInput {
  nonce: string;
  /** Runs right after the local removal, with the removed link's identity only, never the record (undefined when none was stored). Its failure is isolated. */
  onRemoved?: (removed: { groupId: string; nonce: string } | undefined) => void;
}

interface DeleteLinkResult {
  deletionPublished: boolean;
  /** The best-effort `link-deleted` delivery; never rejects; `null` when there was no record to announce or the send failed. */
  replication: Promise<AdminSendResult | null>;
}

interface LinkAdmissionService {
  /** The session's admin channel: the one instance later stories send through. */
  readonly channel: AdminChannel;
  registerHooks(hooks: LinkAdmissionHooks): () => void;
  createLink(input: CreateLinkInput): Promise<CreateLinkResult>;
  deleteLink(input: DeleteLinkInput): Promise<DeleteLinkResult>;
  /** Wire for `adminInbound.onLinksChanged`: forwards to the registered hooks. Synchronous, never throws. */
  onLinksChanged(change: AdminInboundLinkChange): void;
  /** Re-evaluates parked messages of the group (AC-HAND-3), then runs the hooks; detects the own demotion. Never rejects. */
  onAdminsChanged(change: GroupRosterChange): Promise<void>;
  onMembersChanged(change: GroupRosterChange): Promise<void>;
  onOwnDemotion(groupId: string): Promise<void>;
  /** A group attached to the live set: retries a session-start gate that is still waiting. Synchronous, never throws. */
  onGroupAttached(): void;
  /** A relay recovered after an outage: runs the `onRelayReconnect` hooks (from a job started through `defer`, never inline). Synchronous, never throws. */
  onRelayReconnect(): void;
  /** Prunes both stores now, starts the prune interval and arms the attach gate for the session-start hooks. Never rejects, never waits for the attach. */
  onSessionStart(): Promise<void>;
  dispose(): Promise<void>;
}

const HEX64 = /^[0-9a-f]{64}$/i;

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createLinkAdmissionService: required dependency "${name}" is missing`);
}

/** Name and code only: an error chain of the creation path could carry key material. */
function sanitized(context: string, error: unknown): Error {
  const name = error instanceof Error ? error.name : 'unknown';
  const code = (error as { code?: unknown } | null)?.code;
  return Object.assign(new Error(`link-admission ${context}: ${name}`), { code: typeof code === 'string' ? code : undefined });
}

function sessionNotWritable(): Error {
  return Object.assign(new Error('Link admission session is not writable'), { code: 'disposed' as const });
}

/**
 * The `adminsOf` the v1 transport is built with: the group's ACTIVE admins from the live handle (`activeAdmins()`: the
 * listed admins that still hold a leaf), REJECTING when the group is not held (a `[]` would read as "no other admins"
 * and silently send to nobody). The raw `group.admins` list is never used: it still names an admin who holds no leaf
 * (removed without demotion, or listed before accepting their Welcome), and link PRIVATE KEYS are sent to this list.
 * `activeAdmins()` throws when the handle is no longer live; that rejects here exactly like a missing group.
 */
export function createAdminsOf(groupOf: (groupId: string) => { activeAdmins(): readonly string[] } | undefined): (groupId: string) => Promise<string[]> {
  return async (groupId) => {
    const group = groupOf(groupId);
    if (!group) throw Object.assign(new Error('admin list unavailable: group is not held'), { code: 'group-not-held' as const });
    return group.activeAdmins().map((admin) => admin.toLowerCase());
  };
}

export function createLinkAdmissionService(deps: LinkAdmissionServiceDeps): LinkAdmissionService {
  if (!deps) throw new TypeError('createLinkAdmissionService: dependencies are required');
  for (const [name, value] of [
    ['channel.send', deps.channel?.send], ['linkRelaySet', deps.linkRelaySet], ['publish', deps.publish],
    ['links.get', deps.links?.get], ['links.insert', deps.links?.insert], ['links.remove', deps.links?.remove],
    ['tombstones.add', deps.tombstones?.add], ['tombstones.prune', deps.tombstones?.prune], ['parking.prune', deps.parking?.prune],
    ['inbound.reevaluateParked', deps.inbound?.reevaluateParked], ['inbound.runExclusive', deps.inbound?.runExclusive],
    ['allowed', deps.allowed], ['heldUnattachedGroupIds', deps.heldUnattachedGroupIds], ['attachedGroupIds', deps.attachedGroupIds],
    ['now', deps.now], ['defer', deps.defer], ['onError', deps.onError],
  ] as const) requireFn(value, name);
  if (typeof deps.ownPubkey !== 'string' || !HEX64.test(deps.ownPubkey)) {
    throw new TypeError('createLinkAdmissionService: required dependency "ownPubkey" must be a 64-char hex pubkey');
  }
  const own = deps.ownPubkey.toLowerCase();
  const timers = deps.timers ?? {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const hooks = new Set<LinkAdmissionHooks>();
  let disposed = false;

  const report = (context: string, error: unknown) => {
    try {
      deps.onError(sanitized(context, error));
    } catch {
      /* diagnostics only */
    }
  };
  const writable = () => !disposed && deps.allowed();
  /** Starts `job` through the session's `defer` port; a throw or rejection is reported, never propagated to the caller. */
  const defer = (job: () => Promise<void>) => {
    try {
      deps.defer(async () => {
        try {
          await job();
        } catch (error) {
          report('deferred job', error);
        }
      });
    } catch (error) {
      report('defer', error);
    }
  };
  const assertWritable = () => { if (!writable()) throw sessionNotWritable(); };

  /** Runs one hook slot for every registered hook; a failure is reported and isolates nothing else. */
  const runHooks = async <K extends keyof LinkAdmissionHooks>(slot: K, ...args: Parameters<NonNullable<LinkAdmissionHooks[K]>>): Promise<void> => {
    for (const registered of [...hooks]) {
      const hook = registered[slot] as ((...a: unknown[]) => void | Promise<void>) | undefined;
      if (!hook) continue;
      try {
        await hook.apply(registered, args);
      } catch (error) {
        report(`hook ${String(slot)}`, error);
      }
    }
  };

  const notifyLinksChanged = (change: AdminInboundLinkChange) => {
    // Synchronous contract of the inbound port (it runs inside the library frame): the hooks start from the queue, their failures reported.
    defer(() => runHooks('onLinksChanged', change));
  };

  // -- sends -------------------------------------------------------------------------------------------------------

  const send = (groupId: string, message: Parameters<AdminChannel['send']>[1], context: string): Promise<AdminSendResult | null> =>
    (async () => {
      try {
        return await deps.channel.send(groupId, message);
      } catch (error) {
        report(context, error);
        return null;
      }
    })();

  // -- create ------------------------------------------------------------------------------------------------------

  const createLink = async (input: CreateLinkInput): Promise<CreateLinkResult> => {
    assertWritable();
    const relays = [...deps.linkRelaySet()];
    // No relay to publish the link's 10050 to: nothing may be created (the dialog shows its publish error).
    if (relays.length === 0) throw new LinkKeyPublishError(0);
    const keyPair = (deps.generateKeyPair ?? generateLinkKeyPair)();
    const { link, url } = await createMakerLink({
      nonce: input.nonce,
      groupId: input.groupId,
      groupName: input.groupName,
      ownerPubkey: own,
      adminNpub: input.adminNpub,
      keyPair,
      relays,
      createdAt: deps.now(),
      publish: (to, event) => deps.publish(to, event),
      persist: (candidate) => deps.links.insert(candidate, (record) => writable() && (input.isStillWanted?.({ nonce: record.nonce, ownerPubkey: record.ownerPubkey }) ?? true)),
      publishOptions: deps.publishOptions,
    });
    notifyLinksChanged({ groupId: link.groupId, nonce: link.nonce, change: 'added' });
    // The URL exists and the record is stored: from here the local effect stands whatever the recipients do (AC-HAND-6).
    const replication = isReplicableLink(link, deps.now())
      ? send(link.groupId, { type: 'link-created', groupId: link.groupId, link: toWireLinkRecord(link) }, 'link-created send')
      : Promise.resolve(null);
    return { link, url, replication };
  };

  // -- delete ------------------------------------------------------------------------------------------------------

  /** The AC-ADM-7 tombstone first, then the removal, as ONE job on the inbound serial chain. */
  const removeWithTombstone = async (nonce: string): Promise<void> => {
    const record = await deps.links.get(nonce);
    if (record) {
      try {
        // Non-fatal: a tombstone that is not stored (cap, storage failure) never blocks the deletion itself. A refused
        // outcome is reported with its reason code only and never retried.
        const added = await deps.tombstones.add({ kind: 'deleted', groupId: record.groupId, nonce, expiresAt: tombstoneExpiryBasis(record, deps.now()) });
        if (!isStored(added)) report(`deletion tombstone not stored (${added.outcome === 'rejected' ? added.reason : added.outcome})`, new Error(added.outcome));
      } catch (error) {
        report('deletion tombstone', error);
      }
    }
    await deps.links.remove(nonce);
  };

  const deleteLink = async (input: DeleteLinkInput): Promise<DeleteLinkResult> => {
    assertWritable();
    let replication: Promise<AdminSendResult | null> = Promise.resolve(null);
    const { deletionPublished } = await deleteMakerLink({
      nonce: input.nonce,
      load: (nonce) => deps.links.get(nonce),
      publish: (to, event) => deps.publish(to, event),
      remove: (nonce) => deps.inbound.runExclusive(() => removeWithTombstone(nonce)),
      // Synchronous and never awaited by deleteMakerLink: everything async in here catches its own errors.
      onRemoved: (record) => {
        try {
          input.onRemoved?.(record ? { groupId: record.groupId, nonce: record.nonce } : undefined);
        } catch (error) {
          report('onRemoved', error);
        }
        if (!record) return;
        notifyLinksChanged({ groupId: record.groupId, nonce: record.nonce, change: 'removed' });
        replication = send(record.groupId, { type: 'link-deleted', groupId: record.groupId, nonce: record.nonce }, 'link-deleted send');
      },
      publishOptions: deps.publishOptions,
      logError: (message, name) => report(message, Object.assign(new Error(name), { name })),
    });
    return { deletionPublished, replication };
  };

  // -- roster changes (AC-HAND-3) -----------------------------------------------------------------------------------

  const reevaluate = async (groupId: string) => {
    if (!writable()) return;
    try {
      await deps.inbound.reevaluateParked(groupId);
    } catch (error) {
      report('reevaluate parked', error);
    }
  };

  const onOwnDemotion = (groupId: string): Promise<void> => runHooks('onOwnDemotion', groupId);

  /** Groups whose own demotion already fired this session; cleared when the account is an admin again (a later demotion is a new edge). */
  const demotionFired = new Set<string>();
  const fireOwnDemotionOnce = async (groupId: string): Promise<void> => {
    if (demotionFired.has(groupId)) return;
    demotionFired.add(groupId);
    await onOwnDemotion(groupId);
  };

  const onAdminsChanged = async (change: GroupRosterChange): Promise<void> => {
    await reevaluate(change.groupId);
    if (!writable()) return;
    await runHooks('onAdminsChanged', change);
    if (change.current.includes(own)) demotionFired.delete(change.groupId);
    // An empty current list is "unknown" (never persisted by the overlay either), not a demotion.
    if (change.current.length > 0 && change.previous?.includes(own) && !change.current.includes(own)) await fireOwnDemotionOnce(change.groupId);
  };

  /**
   * Stateless AC-HAND-4 backstop for a demotion no session saw as a transition (the sync overwrote the stored snapshot,
   * then the session ended before the enqueued `onAdminsChanged` job ran): an attached group whose active admins do not
   * name this account while the link store still holds keyed records of it is demoted. Unreadable group: skipped, reported.
   */
  const reconcileOwnDemotions = async (): Promise<void> => {
    const { activeAdminsOf, groupHoldsKeyedLinks } = deps;
    if (!activeAdminsOf || !groupHoldsKeyedLinks) return;
    for (const groupId of [...deps.attachedGroupIds()]) {
      if (!writable()) return;
      try {
        const admins = await activeAdminsOf(groupId);
        // An empty list is "unknown" (as in onAdminsChanged), never a demotion.
        if (admins.length === 0) continue;
        if (admins.some((admin) => admin.toLowerCase() === own)) continue;
        if (!(await groupHoldsKeyedLinks(groupId))) continue;
      } catch (error) {
        report('own-demotion reconciliation skipped (active admins unreadable)', error);
        continue;
      }
      if (!writable()) return;
      await fireOwnDemotionOnce(groupId);
    }
  };

  const onMembersChanged = async (change: GroupRosterChange): Promise<void> => {
    await reevaluate(change.groupId);
    if (!writable()) return;
    await runHooks('onMembersChanged', change);
  };

  // -- prune schedule + session start ------------------------------------------------------------------------------

  let pruning: Promise<void> | undefined;
  const pruneNow = (): Promise<void> => {
    if (!writable()) return Promise.resolve();
    // Single flight: an interval tick during a slow prune does not start a second sweep.
    pruning ??= (async () => {
      try {
        await deps.tombstones.prune(deps.now());
      } catch (error) {
        report('tombstone prune', error);
      }
      try {
        await deps.parking.prune(deps.now());
      } catch (error) {
        report('parking prune', error);
      }
      await runHooks('onPrune');
    })().finally(() => { pruning = undefined; });
    return pruning;
  };

  let pruneTimer: unknown;
  const gate: { armed: boolean; fired: boolean; graceTimer?: unknown; checking: boolean } = { armed: false, fired: false, checking: false };

  const fireSessionStart = async () => {
    if (gate.fired || !writable()) return;
    gate.fired = true;
    if (gate.graceTimer !== undefined) timers.clearTimeout(gate.graceTimer);
    gate.graceTimer = undefined;
    try {
      await reconcileOwnDemotions();
    } catch (error) {
      report('own-demotion reconciliation', error);
    }
    await runHooks('onSessionStart', { groupIds: [...deps.attachedGroupIds()] });
  };

  const checkGate = async () => {
    if (!gate.armed || gate.fired || gate.checking || !writable()) return;
    gate.checking = true;
    try {
      const waiting = await deps.heldUnattachedGroupIds();
      if (waiting.length === 0) await fireSessionStart();
    } catch (error) {
      report('session start gate', error);
    } finally {
      gate.checking = false;
    }
  };

  const onGroupAttached = () => {
    if (!gate.armed || gate.fired) return;
    // Called from group listeners (inside the library frame): the gate check, and the hooks it may fire, start from the queue.
    defer(checkGate);
  };

  /** Relay recoveries are signalled from a transport listener: the hooks start from the session queue, once the session has started. */
  const onRelayReconnect = () => {
    if (!gate.fired) return; // before the session-start hooks ran, the start itself asks (AC-HAND-2(c))
    defer(async () => {
      if (!writable()) return;
      await runHooks('onRelayReconnect');
    });
  };

  const onSessionStart = async (): Promise<void> => {
    if (!writable() || gate.armed) return;
    gate.armed = true;
    pruneTimer = timers.setInterval(() => { defer(pruneNow); }, deps.pruneIntervalMs ?? PRUNE_INTERVAL_MS);
    // A timer fires wherever the host runs it; the hooks must start from the session queue, outside any library frame.
    gate.graceTimer = timers.setTimeout(() => { defer(fireSessionStart); }, deps.sessionStartGraceMs ?? SESSION_START_ATTACH_GRACE_MS);
    await pruneNow();
    await checkGate();
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    if (pruneTimer !== undefined) timers.clearInterval(pruneTimer);
    if (gate.graceTimer !== undefined) timers.clearTimeout(gate.graceTimer);
    pruneTimer = undefined;
    gate.graceTimer = undefined;
    hooks.clear();
    // Only the prune sweep is awaited: a send or hook may sit on the network and must not hold the teardown.
    await pruning?.catch(() => undefined);
  };

  return {
    channel: deps.channel,
    registerHooks(registered) {
      hooks.add(registered);
      return () => { hooks.delete(registered); };
    },
    createLink,
    deleteLink,
    onLinksChanged: notifyLinksChanged,
    onAdminsChanged,
    onMembersChanged,
    onOwnDemotion,
    onGroupAttached,
    onRelayReconnect,
    onSessionStart,
    dispose,
  };
}
