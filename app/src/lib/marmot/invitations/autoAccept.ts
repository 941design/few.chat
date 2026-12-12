/**
 * Correlates visible Welcomes with outbound join consent on the account queue.
 * New claims require a matching sponsor and context name. Once a claim is bound
 * to a Welcome, the SDK's exact invitation outcome controls recovery and cleanup.
 *
 * Sponsor consent (cross-admin admission, S7): a Welcome is consented to when its sponsor is the request's `admin=`
 * (today's behaviour, unchanged, with or without a proof) OR when the request, which holds the link PUBLIC key, also holds
 * an admission proof signed by that link that binds this very Welcome: the request's nonce, this account as requester, the
 * Welcome's sponsor as approver and the Welcome's group id (`hasValidAdmissionProof`). A co-admin's Welcome without such
 * a proof is not consented to and stays a manual invitation. Proofs are persisted on the outbound record by their inbox
 * handler before this module reads them, and the consent check runs synchronously over the very row the claim
 * transaction decides on, so a proof cannot be missed by a race; `evaluate()` re-runs the correlation when one arrives
 * after its Welcome.
 *
 * Competing Welcome of a held group (cross-admin admission, S13 AC-ADM-9): when two admins approve one request at once, the
 * requester receives two Welcomes for the same group, one per same-epoch branch. The first is consented to by the outbound
 * record, which that join consumes; the second then stays a manual invitation, and the library only decides between the
 * branches when it is accepted. A requester that joined on the branch the members' rule ranks LOWER therefore stays split
 * from every member until someone clicks. So a pending Welcome for a group this account ALREADY holds, sponsored by an active
 * admin of that held group, and only while the group was joined through a consumed outbound request (`joinedViaRequest`, a persisted
 * marker that lives as long as that request), is accepted too (`heldGroupAdmins`): the library then keeps the held branch or rebases onto the
 * Welcome's, by the members' own rule. It never joins a group the account does not hold, and it needs no outbound record.
 */
import type { InvitationOutcome, PendingInvitation } from '@941design/marmot';
import { sanitizeContextName } from './inviteContext';
import type { InvitationActions, VerifyInvitationAccept } from './acceptDecline';
import type { LocalGroupPurger } from '../membership/purgeLocalGroup';
import {
  isOutboundJoinRequestExpired,
  withOutboundJoinRequestLock,
  type MatchOutboundJoinRequest,
  type OutboundJoinRequestClaimResult,
  type OutboundJoinRequestConsent,
} from '../outboundJoinRequests';
import type { PendingInvitationView } from './pendingView';
import { hasValidAdmissionProof } from '../linkAdmission/admissionProof';

export type OutboundRequestRef = Readonly<OutboundJoinRequestConsent>;

interface AutoAcceptDeps {
  accountPubkey: string;
  /** Throws if the session no longer owns the lease. */
  assertLease: () => void;
  now?: () => number;
  view: Pick<PendingInvitationView, 'refresh' | 'scheduleRefresh'>;
  actions: {
    /** Runs beforeJoin inside the group lock. False or rejection aborts before calling the SDK. */
    accept: (id: string, beforeJoin: VerifyInvitationAccept) => ReturnType<InvitationActions['accept']>;
    /** Resumes a joining Welcome outside pending(), with beforeJoin inside the same group lock. */
    resume: (id: string, groupId: string, beforeJoin: VerifyInvitationAccept) => Promise<void>;
    /** Under the group lock and lease, idempotently attach and persist the overlay if the group still exists. */
    attachJoined: (groupId: string) => Promise<void>;
  };
  invitations: { outcome: (id: string) => Promise<InvitationOutcome> };
  isBlockedSponsor: (sponsorAccount: string) => boolean;
  /** `AccountClientHandle.enqueue`; `false` = not accepted (queue disposed). */
  enqueue: (job: () => Promise<void>) => boolean | void;
  outbound: {
    /** Account-bound claims, including expired sends that may still need cleanup. */
    loadBound: (accountPubkey: string) => Promise<readonly OutboundRequestRef[]>;
    /** The UNEXPIRED outbound records of one admin (production: `loadUnexpiredOutboundJoinRequestsForAdmin`). */
    loadUnexpiredForAdmin: (accountPubkey: string, adminPubkeyHex: string) => Promise<readonly OutboundRequestRef[]>;
    /**
     * The UNEXPIRED outbound records of the account that carry a link public key (production:
     * `loadUnexpiredLinkedOutboundJoinRequests`): the candidates for a Welcome from an admin other than `admin=`, which is
     * consented to only against an admission proof on the record. REQUIRED, so the proof path cannot be silently absent.
     */
    loadUnexpiredLinked: (accountPubkey: string) => Promise<readonly OutboundRequestRef[]>;
    /** A new claim requires a unique match in the write transaction. A bound record can only confirm its claim. */
    claim: (accountPubkey: string, record: OutboundRequestRef, invitationId: string, match?: MatchOutboundJoinRequest, groupId?: string, sponsor?: string) => Promise<OutboundJoinRequestClaimResult>;
    /** Associates a legacy claim with its exact group after the SDK proves adoption. */
    associateGroup?: (accountPubkey: string, record: OutboundRequestRef, invitationId: string, groupId: string) => Promise<void>;
    /** Clears the exact acquisition and returns false if it has already changed or disappeared. */
    releaseClaim: (accountPubkey: string, record: OutboundRequestRef, invitationId: string, token: string) => Promise<boolean>;
    /** Deletes this send only if it is still claimed by this invitation id. */
    consume: (accountPubkey: string, record: OutboundRequestRef, invitationId: string) => Promise<void>;
  };
  /**
   * The local purger (`LocalGroupPurger`), REQUIRED. The exclusion itself is the per-group lock inside
   * `actions.accept` (every auto-accept goes through it, so it cannot be bypassed here); this port lets the
   * correlation wait out a running purge BEFORE it accepts and consumes anything (`whenPurged`).
   */
  purge: Pick<LocalGroupPurger, 'whenPurged'>;
  /** The sponsor-claimed name of an invitation's group (a validated invite context), or `undefined` when none is held yet. Sync, no client call. */
  groupNameOf: (invitation: Pick<PendingInvitation, 'id' | 'groupId' | 'sponsorAccount'>) => string | undefined;
  onError?: (error: unknown) => void;
  /**
   * The ACTIVE admins (lowercase hex) of a group this account holds in the live session, or `undefined` when the group is not
   * held. Optional: without it no competing Welcome is accepted automatically (the pre-S13 behaviour).
   */
  heldGroupAdmins?: (groupId: string) => readonly string[] | undefined;
  /**
   * Whether an unexpired joined-via-request marker exists for the group: this account joined it through a consumed outbound
   * join request (marker lifetime = that request's own 7-day lifetime). REQUIRED for the competing-Welcome path: without
   * it nothing is accepted, so a group joined any other way (an ordinary invitation) never auto-accepts a later Welcome.
   */
  joinedViaRequest?: (groupId: string) => Promise<boolean>;
  /** Drops expired markers (run when a correlation starts). Optional; failures are reported only. */
  pruneJoinedMarkers?: () => Promise<unknown>;
}

interface AutoAccept {
  /** Repairs already-adopted groups before the initial overlay is published. */
  reconcileJoinedAtStartup: () => Promise<void>;
  /** Client-listener entry (`clientEvents.inboxDisposition`): frame-safe, only enqueues the correlation job. */
  onInboxDisposition: (disposition: { readonly kind: string }) => void;
  /** Enqueues the correlation job (startup, a late invite context). Frame-safe. */
  evaluate: () => void;
  /** Resolves once the queued/running correlation job has settled (test / teardown aid). */
  idle: () => Promise<void>;
  dispose: () => void;
}

function requireFn(value: unknown, name: string): void {
  if (typeof value !== 'function') throw new TypeError(`createAutoAccept: required dependency "${name}" is missing`);
}

const lower = (s: string) => s.toLowerCase();
const RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000] as const;

export function createAutoAccept(deps: AutoAcceptDeps): AutoAccept {
  if (!deps) throw new TypeError('createAutoAccept: dependencies are required');
  if (typeof deps.accountPubkey !== 'string' || !deps.accountPubkey) {
    throw new TypeError('createAutoAccept: accountPubkey is required');
  }
  requireFn(deps.assertLease, 'assertLease');
  requireFn(deps.view?.refresh, 'view.refresh');
  requireFn(deps.view?.scheduleRefresh, 'view.scheduleRefresh');
  requireFn(deps.actions?.accept, 'actions.accept');
  requireFn(deps.actions?.resume, 'actions.resume');
  requireFn(deps.actions?.attachJoined, 'actions.attachJoined');
  requireFn(deps.invitations?.outcome, 'invitations.outcome');
  requireFn(deps.isBlockedSponsor, 'isBlockedSponsor');
  requireFn(deps.enqueue, 'enqueue');
  requireFn(deps.outbound?.loadBound, 'outbound.loadBound');
  requireFn(deps.outbound?.loadUnexpiredForAdmin, 'outbound.loadUnexpiredForAdmin');
  requireFn(deps.outbound?.loadUnexpiredLinked, 'outbound.loadUnexpiredLinked');
  requireFn(deps.outbound?.claim, 'outbound.claim');
  requireFn(deps.outbound?.releaseClaim, 'outbound.releaseClaim');
  requireFn(deps.outbound?.consume, 'outbound.consume');
  requireFn(deps.groupNameOf, 'groupNameOf');
  requireFn(deps.purge?.whenPurged, 'purge.whenPurged');
  const { accountPubkey, assertLease, view, actions, invitations, enqueue, outbound, groupNameOf, isBlockedSponsor } = deps;
  const now = deps.now ?? Date.now;
  const onError = deps.onError ?? ((e: unknown) => console.error('[marmot/invitations] auto-accept', e));

  let disposed = false;
  let queued = false;
  /** A claim was consumed since the last pass: a competing Welcome skipped earlier (no marker yet) is re-evaluated by one more pass. */
  let consumedSincePass = false;
  /** Pending Welcomes a pass left alone because the competing-Welcome gate (held group, marker) did not hold yet. */
  const skippedCompeting = new Set<string>();
  let running: Promise<void> = Promise.resolve();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryStep = 0;

  function canRetry(): boolean {
    if (disposed) return false;
    try {
      assertLease();
      return true;
    } catch {
      return false;
    }
  }

  function scheduleRetry(): void {
    if (retryTimer !== undefined || !canRetry()) return;
    const delay = RETRY_DELAYS_MS[retryStep];
    retryStep = Math.min(retryStep + 1, RETRY_DELAYS_MS.length - 1);
    retryTimer = setTimeout(() => {
      if (!canRetry()) {
        retryTimer = undefined;
        return;
      }
      try {
        if (enqueue(async () => {
          retryTimer = undefined;
          if (!canRetry()) return;
          const run = reconcileOnly();
          running = run.catch(() => undefined);
          await run;
          if (retryTimer === undefined) retryStep = 0;
        }) === false) {
          retryTimer = undefined;
          retryStep = 0;
        }
      } catch (e) {
        retryTimer = undefined;
        retryStep = 0;
        onError(e);
      }
    }, delay);
  }

  async function loadBindings(): Promise<Map<string, OutboundRequestRef | null>> {
    const bindings = new Map<string, OutboundRequestRef | null>();
    for (const record of await outbound.loadBound(accountPubkey)) {
      const id = record.claimedInvitationId;
      if (!id || record.accountPubkey !== accountPubkey) continue;
      // Earlier versions could bind multiple sends to one Welcome. None can be attributed safely.
      bindings.set(id, bindings.has(id) ? null : record);
    }
    return bindings;
  }

  async function bindingStillExists(record: OutboundRequestRef, id: string): Promise<boolean> {
    const current = (await loadBindings()).get(id);
    return !!current && current.nonce === record.nonce && current.sentAt === record.sentAt &&
      current.adminPubkeyHex === record.adminPubkeyHex && current.groupName === record.groupName;
  }

  function consentMatcher(invitation: PendingInvitation): MatchOutboundJoinRequest {
    const sponsor = lower(invitation.sponsorAccount);
    const name = sanitizeContextName(groupNameOf(invitation) ?? '');
    const welcome = { sponsor, groupId: invitation.groupId };
    // Synchronous: it runs inside the outbound store's IDB transaction. The sponsor is consented to when it is the URL's
    // admin= (no proof needed, today's behaviour) or when a proof stored on this very row binds this Welcome.
    return (record, checkedAt) => name.length > 0 &&
      record.accountPubkey === accountPubkey &&
      ((typeof record.adminPubkeyHex === 'string' && lower(record.adminPubkeyHex) === sponsor) ||
        hasValidAdmissionProof(record, welcome, accountPubkey)) &&
      invitation.receivedAt >= record.sentAt &&
      !isOutboundJoinRequestExpired(record, checkedAt) &&
      sanitizeContextName(record.groupName) === name;
  }

  /**
   * The unclaimed sends a Welcome of `sponsor` can be consented to: those addressed to that admin (`admin=`) and every
   * link-key send (the consent matcher then demands an admission proof binding this sponsor). Deduplicated by nonce.
   */
  async function unclaimedCandidates(sponsor: string): Promise<OutboundRequestRef[]> {
    const byNonce = new Map<string, OutboundRequestRef>();
    for (const record of [...await outbound.loadUnexpiredForAdmin(accountPubkey, sponsor), ...await outbound.loadUnexpiredLinked(accountPubkey)]) {
      if (record.claimedInvitationId === undefined && !byNonce.has(record.nonce)) byNonce.set(record.nonce, record);
    }
    return [...byNonce.values()];
  }

  /** Resolve an existing binding before testing current consent. */
  async function resolveRecord(
    invitation: PendingInvitation,
    bindings: ReadonlyMap<string, OutboundRequestRef | null>,
    match = consentMatcher(invitation),
  ): Promise<OutboundRequestRef | undefined> {
    const bound = bindings.get(invitation.id);
    if (bound === null) return undefined;
    const sponsor = lower(invitation.sponsorAccount);
    if (bound && ((bound.claimedGroupId !== undefined && bound.claimedGroupId !== invitation.groupId) ||
      (bound.claimedSponsor !== undefined && lower(bound.claimedSponsor) !== sponsor))) return undefined;
    const candidates = bound ? [bound] : await unclaimedCandidates(sponsor);
    const checkedAt = now();
    const eligible = candidates.filter((record) => match(record, checkedAt));
    return eligible.length === 1 ? eligible[0] : undefined;
  }

  async function releaseAcquisition(record: OutboundRequestRef, id: string, token: string): Promise<void> {
    try {
      assertLease();
      await outbound.releaseClaim(accountPubkey, record, id, token);
    } catch (error) {
      onError(new Error('Could not release the new outbound join request claim after the accept veto', { cause: error }));
    }
  }

  async function authorizeJoin(invitation: PendingInvitation, record: OutboundRequestRef, acquired: (token: string) => void): Promise<boolean> {
    if (disposed) return false;
    assertLease();
    const current = (await view.refresh()).find((item) => item.id === invitation.id);
    if (!current || current.groupId !== invitation.groupId ||
      lower(current.sponsorAccount) !== lower(invitation.sponsorAccount)) return false;
    if (disposed) return false;
    assertLease();
    if ((await invitations.outcome(invitation.id)).status !== 'pending' || disposed) return false;

    const bindings = await loadBindings();
    const match = consentMatcher(current);
    const fresh = await resolveRecord(current, bindings, match);
    if (disposed || !fresh || fresh.nonce !== record.nonce || fresh.sentAt !== record.sentAt ||
      fresh.adminPubkeyHex !== record.adminPubkeyHex || fresh.groupName !== record.groupName) return false;
    assertLease();
    const claim = await outbound.claim(accountPubkey, fresh, invitation.id, match, current.groupId, lower(current.sponsorAccount));
    if (claim?.kind !== 'acquired' && claim?.kind !== 'existing') return false;

    let authorized = false;
    try {
      if (disposed || current.sponsors.some(isBlockedSponsor) ||
        isBlockedSponsor(lower(current.sponsorAccount))) return false;
      const name = groupNameOf(current);
      if (name === undefined || sanitizeContextName(name) !== sanitizeContextName(fresh.groupName)) return false;
      assertLease();
      authorized = !isOutboundJoinRequestExpired(fresh, now());
      if (authorized && claim.kind === 'acquired') acquired(claim.token);
      return authorized;
    } finally {
      // A veto here precedes SDK accept. An earlier claim may already have reached the SDK.
      if (!authorized && claim.kind === 'acquired') {
        await releaseAcquisition(fresh, invitation.id, claim.token);
      }
    }
  }

  /** The sponsor of the Welcome a claim was acquired for; legacy claims without it can only name `admin=`. */
  const resumeSponsor = (record: OutboundRequestRef): string => lower(record.claimedSponsor ?? record.adminPubkeyHex);

  async function authorizeResume(record: OutboundRequestRef, id: string, groupId: string): Promise<boolean> {
    if (disposed || isOutboundJoinRequestExpired(record, now())) return false;
    assertLease();
    const outcome = await invitations.outcome(id);
    if (disposed || outcome.status !== 'joining' || outcome.groupId !== groupId) return false;
    assertLease();
    const claim = await outbound.claim(accountPubkey, record, id, undefined, groupId);
    if (disposed || claim.kind !== 'existing') return false;

    // pending() omits joining records and the pending view can have discarded their context.
    // The exact binding already passed the name and received-time checks before the SDK began.
    const sponsorAccount = resumeSponsor(record);
    const currentName = groupNameOf({ id, groupId, sponsorAccount });
    if (isBlockedSponsor(sponsorAccount) ||
      (currentName !== undefined && sanitizeContextName(currentName) !== sanitizeContextName(record.groupName))) return false;
    assertLease();
    return !isOutboundJoinRequestExpired(record, now());
  }

  async function consumeJoined(record: OutboundRequestRef, id: string, groupId: string): Promise<void> {
    if (disposed) return;
    assertLease();
    await deps.purge.whenPurged(groupId);
    if (disposed) return;
    assertLease();
    await outbound.associateGroup?.(accountPubkey, record, id, groupId);
    // A historical join may outlive its group. The attachment port resolves without recreating it.
    await actions.attachJoined(groupId);
    for (let attempt = 0; attempt < 2 && !disposed; attempt += 1) {
      assertLease();
      try {
        await outbound.consume(accountPubkey, record, id);
        consumedSincePass = true;
        return;
      } catch (e) {
        onError(e);
      }
    }
    scheduleRetry();
  }

  async function attemptJoin(
    record: OutboundRequestRef,
    id: string,
    groupId: string,
    run: (verify: VerifyInvitationAccept) => Promise<unknown>,
    verify: (acquired: (token: string) => void) => Promise<boolean>,
    resuming = false,
    /** The Welcome's actual sponsor (lowercase). Defaults to the claim's persisted sponsor, else the record's `admin=`. */
    sponsor?: string,
  ): Promise<void> {
    await deps.purge.whenPurged(groupId);
    if (disposed) return;
    assertLease();
    let authorized: boolean | undefined;
    let acquisitionToken: string | undefined;
    let handedOff = false;
    try {
      const authorize: VerifyInvitationAccept = async () => {
        authorized = await verify((token) => { acquisitionToken = token; });
        return authorized;
      };
      authorize.commit = async (accept) => {
        const { inFlight } = await withOutboundJoinRequestLock(accountPubkey, record.nonce, async () => {
          const bound = await bindingStillExists(record, id);
          const sponsorAccount = sponsor ?? resumeSponsor(record);
          const currentName = groupNameOf({ id, groupId, sponsorAccount });
          const contextMatches = currentName === undefined ? resuming
            : sanitizeContextName(currentName) === sanitizeContextName(record.groupName);
          if (!bound || disposed || isOutboundJoinRequestExpired(record, now()) ||
              !contextMatches || isBlockedSponsor(sponsorAccount)) {
            authorized = false;
            throw new Error('Outbound join consent is no longer available');
          }
          assertLease();
          // Start the SDK call while cancellation is excluded. The SDK may
          // continue asynchronously after the lock is released.
          handedOff = true;
          const inFlight = accept();
          void inFlight.catch(() => undefined);
          return { inFlight };
        });
        return inFlight;
      };
      await run(authorize);
    } catch (e) {
      if (authorized === undefined && record.claimedInvitationId === id) scheduleRetry();
      if (authorized !== false) onError(e);
    } finally {
      if (!handedOff && acquisitionToken) await releaseAcquisition(record, id, acquisitionToken);
    }
    if (!authorized || disposed) return;

    // A handle can be returned without adoption, and a committed join can still throw.
    try {
      assertLease();
      const outcome = await invitations.outcome(id);
      if (outcome.status === 'joined' && outcome.groupId === groupId) await consumeJoined(record, id, groupId);
    } catch (e) {
      scheduleRetry();
      throw e;
    }
  }

  async function reconcileBound(
    bindings: ReadonlyMap<string, OutboundRequestRef | null>,
    resumeJoining: boolean,
  ): Promise<Set<string>> {
    const skipPending = new Set<string>();
    let visible: readonly PendingInvitation[] | undefined;
    for (const [id, record] of bindings) {
      if (disposed) break;
      skipPending.add(id);
      if (!record) continue;
      try {
        assertLease();
        const outcome = await invitations.outcome(id);
        if (disposed) break;
        if ('groupId' in outcome && outcome.groupId && record.claimedGroupId && outcome.groupId !== record.claimedGroupId) continue;
        if (outcome.status === 'pending') {
          skipPending.delete(id);
          if (record.claimedGroupId === undefined && outbound.associateGroup) {
            visible ??= await view.refresh();
            // A link-key send can be bound to a Welcome of an admin other than `admin=` (admission proof): the binding by
            // invitation id is already authenticated, so the sponsor equality only guards `admin=` sends.
            const pending = visible.find((item) => item.id === id &&
              (typeof record.linkPubkey === 'string' || lower(item.sponsorAccount) === lower(record.adminPubkeyHex)));
            if (!disposed && pending) {
              assertLease();
              await outbound.associateGroup(accountPubkey, record, id, pending.groupId);
            }
          }
        } else if (outcome.status === 'joined') {
          await consumeJoined(record, id, outcome.groupId);
        } else if (outcome.status === 'not-joined' && (outcome.reason === 'declined' || outcome.reason === 'rejected')) {
          assertLease();
          await outbound.consume(accountPubkey, record, id);
        } else if (resumeJoining && outcome.status === 'joining' && outcome.groupId && !isOutboundJoinRequestExpired(record, now())) {
          const groupId = outcome.groupId;
          await attemptJoin(record, id, groupId, (verify) => actions.resume(id, groupId, verify),
            () => authorizeResume(record, id, groupId), true, resumeSponsor(record));
        }
      } catch (e) {
        scheduleRetry();
        onError(e);
      }
    }
    return skipPending;
  }

  async function reconcileOnly(): Promise<void> {
    try {
      // Timer work only repairs joined claims. It never initiates an SDK accept.
      await reconcileBound(await loadBindings(), false);
    } catch (e) {
      scheduleRetry();
      onError(e);
    } finally {
      rescheduleAfterConsume();
    }
  }

  async function correlate(): Promise<void> {
    try {
      assertLease();
      try { await deps.pruneJoinedMarkers?.(); } catch (e) { onError(e); }
      const bindings = await loadBindings();
      const skipPending = await reconcileBound(bindings, true);
      if (disposed) return;
      assertLease();
      for (const invitation of await view.refresh()) {
        if (disposed) return;
        const { id, groupId } = invitation;
        if (skipPending.has(id)) continue;
        try {
          assertLease();
          const record = await resolveRecord(invitation, bindings);
          if (!record && !disposed && bindings.get(id) === undefined) { await acceptCompeting(invitation); continue; }
          if (!record || disposed) continue;
          await attemptJoin(record, id, groupId, (verify) => actions.accept(id, verify),
            (acquired) => authorizeJoin(invitation, record, acquired), false, lower(invitation.sponsorAccount));
        } catch (e) {
          onError(e);
        }
      }
    } catch (e) {
      onError(e);
    } finally {
      rescheduleAfterConsume();
      if (!disposed) {
        try {
          view.scheduleRefresh();
        } catch (e) {
          onError(e);
        }
      }
    }
  }

  /** A pending Welcome of a held group from one of its active admins: accepted so the library decides between the branches. */
  async function acceptCompeting(invitation: PendingInvitation): Promise<void> {
    if (!deps.heldGroupAdmins || !deps.joinedViaRequest) return;
    const admitted = (current: Pick<PendingInvitation, 'groupId' | 'sponsorAccount' | 'sponsors'>): boolean => {
      const admins = deps.heldGroupAdmins?.(current.groupId);
      const sponsor = lower(current.sponsorAccount);
      return !!admins && admins.some((a) => lower(a) === sponsor) && !isBlockedSponsor(sponsor) && !current.sponsors.some(isBlockedSponsor);
    };
    if (!admitted(invitation) || !(await deps.joinedViaRequest(invitation.groupId))) { skippedCompeting.add(invitation.id); return; }
    await deps.purge.whenPurged(invitation.groupId);
    if (disposed) return;
    assertLease();
    await actions.accept(invitation.id, async () => {
      if (disposed) return false;
      assertLease();
      const current = (await view.refresh()).find((item) => item.id === invitation.id);
      return !!current && current.groupId === invitation.groupId && lower(current.sponsorAccount) === lower(invitation.sponsorAccount) && admitted(current) && await deps.joinedViaRequest!(current.groupId);
    });
  }

  /** One more pass after a consume that a skipped competing Welcome was waiting for; terminates (the skip set is cleared, a pass that consumes nothing does not reschedule). */
  function rescheduleAfterConsume(): void {
    if (!consumedSincePass) return;
    consumedSincePass = false;
    // Only when something was actually left waiting for this consume (a pass that only repairs claims starts no pending work).
    if (skippedCompeting.size === 0) return;
    skippedCompeting.clear();
    if (!disposed) schedule();
  }

  const schedule = () => {
    if (disposed || queued) return;
    queued = true;
    let rejected = false;
    try {
      rejected =
        enqueue(async () => {
          queued = false;
          if (disposed) return;
          const run = correlate();
          running = run.catch(() => undefined);
          await run;
        }) === false;
    } catch (e) {
      onError(e);
      rejected = true;
    }
    if (rejected) queued = false;
  };

  return {
    reconcileJoinedAtStartup: reconcileOnly,
    onInboxDisposition: (disposition) => {
      if (disposition.kind === 'pending') schedule();
    },
    evaluate: schedule,
    idle: async () => {
      // A job that is queued but has not started yet is awaited by polling the macrotask queue once per turn.
      while (queued && !disposed) await new Promise((r) => setTimeout(r, 0));
      await running;
    },
    dispose: () => {
      disposed = true;
      queued = false;
      clearTimeout(retryTimer);
    },
  };
}
