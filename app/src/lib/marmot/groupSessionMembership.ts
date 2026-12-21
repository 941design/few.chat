import type { GroupAvailability, GroupNotification, MarmotGroup, PendingInvitation } from '@941design/marmot';
import type { Group } from '@/src/types';
import type { NostrEvent } from '@941design/nostr-events/event';
import type { AccountClientHandle } from './client/createClient';
import type { ClientTransport } from './client/transport';
import { INBOX_CALLBACK, type ClientCallbackScope } from './client';
import { createGroupOpQueue, type GroupRumorSender } from './send';
import { createLocalGroupPurger, createGroupLeaver, createGroupRemovalHandlers, createDisbandMarker, removeMember, renameGroup, grantAdmin, cancelInvitation, recreateGroup, isInviteCommitted, RecreateRefusedError, linkSuccessors } from './membership';
import { createPendingInvitationView, createDenyLayer, createTrustedSponsorPredicate, createInviteContextStore, bindInviteContextToPendingView, createInviteContextHandler, createInvitationActions, withInviteContextCleanup, createKeyPackageLookup, createKeyPackageInviter, createMarkerRecordingInviter, createAdmissionDecline, createInviteContextSender, createContextSendingInviter, createAutoAccept, isCurrentKeyPackageEvent, type KeyPackageLookup } from './invitations';
import { createGroupNotificationRouter } from './handlers/groupRumorDispatch';
import { createIdbInviteContextPort } from './inviteContextIdbPort';
import { loadBlockedPeers } from '../blockedPeers';
import { isActiveView } from '../activeViewStore';
import { isKnownPeer } from '../knownPeers';
import { loadGroup, loadAllGroups, saveGroup, updateRecreationFields, linkSuccessorStored, withoutPreserved, isDeprecated, reviveStoredGroup, reviveStoredGroupIfDeprecated, deleteGroup, deleteDeprecatedOverlay, hasOtherGroupOwner, clearMemberProfiles, mergeMemberProfile, deleteMemberProfile } from './groupStorage';
import { clearMessages } from './chatPersistence';
import { clearMessageEditsStateForThread } from '../messageEdits/api';
import { clearReactionsForGroup, purgeHeldReactionsForGroup } from '../reactions/api';
import { clearPollData, releasePollPurgeMark } from './pollPersistence';
import { clearGroupMedia } from './mediaPersistence';
import { clearProfileRequestMemos } from './profileRequestStorage';
import { clearUnreadGroup, clearJoinRequestGroup, clearInviteExpiries, incrementJoinRequest, decrementJoinRequest } from '../unreadStore';
import { claimLegacyPendingJoinRequests, clearLegacyPendingJoinRequestsForGroup, clearPendingJoinRequestsForGroup, forgetJoinRequestRumorsSeen, loadPendingJoinRequests, type PendingJoinRequest } from './joinRequestStorage';
import { claimOwnerlessInviteLinks, clearInviteLinksForGroup, clearOwnerlessInviteLinks, expireLinkToStub, groupHoldsKeyedLinks, incrementInviteLinkUsage, legacyInviteLinkOwners, loadAllInviteLinks, loadInviteLinks, type ExpiredLinkStub, type InviteLink } from './inviteLinkStorage';
import { clearLinkAdmissionStateForGroup } from './linkAdmission/admissionStateWipe';
import { createAdminInboundLinkPort, createAdminChannelInbound } from './linkAdmission/adminChannelInbound';
import { createAdminChannelTransportV1 } from './linkAdmission/adminChannelTransportV1';
import { createAdmissionProofInbound } from './linkAdmission/admissionProofInbound';
import { createAdmissionProofIssuer } from './linkAdmission/admissionProofIssuer';
import { createAdmissionProofSender } from './admissionProofSender';
import { createLinkKeyReceive } from './linkAdmission/linkKeyReceive';
import { createLinkKeySeenStore } from './linkAdmission/linkKeySeenIdbPort';
import { createLinkKeyTransport, type LinkKeyTransport, type LinkKeyTransportInput } from './linkAdmission/linkKeyTransport';
import { createAdminsOf, createLinkAdmissionService, type CreateLinkInput, type DeleteLinkInput } from './linkAdmission/linkAdmissionService';
import { createAccountParkingStore } from './linkAdmission/parkingStore';
import { createAccountTombstoneStore } from './linkAdmission/tombstoneStore';
import { createActiveGroupGates } from './linkAdmission/activeGroupGates';
import { createAdmissionOutcomes } from './linkAdmission/admissionOutcomes';
import { createLinkExpiry } from './linkAdmission/linkExpiry';
import { createHandoverSync } from './linkAdmission/handoverSync';
import { clearPendingDirectInvitesForGroup, clearSponsorPendingDirectInvites, createSponsorDeclineMarkerStore } from './pendingDirectInviteStorage';
import { createJoinRequestAcceptance, joinRequestStorePorts, MAX_PENDING_JOIN_REQUESTS_PER_GROUP } from './joinRequestHandler';
import { createJoinRequestSender } from './joinRequestSender';
import { GroupDeprecatedError } from './deprecatedGroupGuard';
import { deleteDeprecatedGroup, DeprecatedDeleteRefusedError } from './deprecation';
import { writeRecreationIntent, type createRecreationJournal, type RecreationLink } from './membership/recreationJournal';
import { createDeclinePublication } from './invitations/declinePublication';
import type { PendingInviteSelection } from './membership/cancelInvitation';
import { createJoinRequestApproval } from './joinRequestApproval';
import {
  associateOutboundJoinRequestGroup,
  saveOutboundJoinRequest,
  loadUnexpiredOutboundJoinRequestsForAdmin,
  loadUnexpiredLinkedOutboundJoinRequests,
  loadOutboundJoinRequest,
  addAdmissionProofToOutboundJoinRequest,
  loadBoundOutboundJoinRequests,
  claimOutboundJoinRequest,
  releaseOutboundJoinRequestClaim,
  consumeOutboundJoinRequestClaim,
  hasJoinedGroupMarker,
  pruneJoinedGroupMarkers,
  type OutboundJoinRequestRecord,
} from './outboundJoinRequests';

export interface GroupSessionMembershipDeps {
  handle: AccountClientHandle;
  recreationJournal?: ReturnType<typeof createRecreationJournal>;
  transport: ClientTransport['transport'];
  defaultRelays: readonly string[];
  history: { purge(groupId: string): Promise<void> };
  sender: Pick<GroupRumorSender, 'sendGroupRumor' | 'forgetGroup'>;
  attachGroup(group: MarmotGroup): void;
  getOwnName?: () => string | undefined;
  onJoined?: (groupId: string) => void;
  onGroupsChanged(): void;
  onInvitationsChanged(invitations: PendingInvitation[]): void;
  onJoinRequestsChanged(groupId: string): void;
  onLeaveFailed(groupId: string, error: unknown): void;
  onLastAdminBlocked(groupId: string): void;
  onError?: (error: unknown) => void;
  /** Whether a group is deprecated (sync view of the overlay): its join requests raise no counter (AC-VIEW-6). */
  isGroupDeprecated?: (groupId: string) => boolean;
  /** Per-link-key relay transport (S3). Defaults to `createLinkKeyTransport` (one pool per key); tests inject a fake. */
  createLinkKeyTransport?: (input: Pick<LinkKeyTransportInput, 'authSigner' | 'relays'>) => LinkKeyTransport;
  /** TEST-ONLY seam of the approval confirmation timer (AC-ADM-3); production uses `APPROVAL_CONFIRM_TIMEOUT_MS` and the platform timers. */
  approvalConfirmation?: { timeoutMs?: number; timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void } };
  /**
   * TEST-ONLY seam of the key-package network edge: replaces the relay lookup and the key-package format check, so a test can
   * drive the REAL `approveJoinRequest` composition (inviter chain, approval, outcomes ports) without MLS key-package bytes.
   * Production leaves it unset.
   */
  keyPackageEdge?: { lookup: KeyPackageLookup; isUsableCandidate?: (event: NostrEvent) => boolean };
  /**
   * The relay-recovery signal of the session's public relays (production: `ClientTransport.onPublicRelayRecovered`, bound to the
   * default relays): registers `listener`, which the transport drops when `signal` aborts. Each recovery asks the co-admins for a
   * handover, at most once per `SYNC_MIN_INTERVAL_MS` per group (AC-HAND-2(c)). Absent: only the session start asks.
   */
  onRelayRecovered?: (listener: () => void, signal: AbortSignal) => void;
  /** TEST-ONLY seams of the handover / sync timing and diagnostics; production uses the named constants and the platform timers. */
  handoverSync?: {
    handoverWaitMs?: number;
    syncMinIntervalMs?: number;
    syncAnswerMinIntervalMs?: number;
    timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
    now?: () => number;
    onDecision?: (decision: unknown) => void;
  };
}

/** Compose once per account generation, before inbox handlers are registered. */
export function createGroupSessionMembership(deps: GroupSessionMembershipDeps) {
  const { handle, sender } = deps;
  const { client, pubkey } = handle;
  const baseQueue = createGroupOpQueue();
  const live = new Map<string, MarmotGroup>();
  const liveAdmins = new Map<string, string>();
  const legacyRequestsClaimed = new Set<string>();
  const recreationChecked = new Set<string>();
  const liveRosters = new Map<string, string>();
  const fenced = new Set<string>();
  const synced = new Set<string>();
  const hidden = new Set<string>();
  const joined = new Set<string>();
  let disposed = false;
  let started = false;
  let pendingDisposition = false;
  const report = deps.onError ?? ((error: unknown) => console.error('[groupSessionMembership]', error));
  const assertLease = () => {
    if (disposed || !handle.leaseHeld()) throw Object.assign(new Error('Group session is not writable'), { code: 'disposed' as const });
  };
  const writes = new Set<Promise<unknown>>();
  const guarded = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    assertLease();
    const result = fn(...args);
    const write = Promise.resolve(result);
    writes.add(write);
    const settled = () => { writes.delete(write); };
    void write.then(settled, settled);
    return result;
  };
  // The lease is re-checked right before the write transaction opens, not only at call time.
  const saveOverlay = guarded((row: Group) => saveGroup(row, assertLease));
  // The sync's write: the group is listed by the library, so revival is decided inside the write transaction.
  const saveLiveOverlay = guarded((row: Group, initializeRecreation: boolean) => saveGroup(row, assertLease, { live: true, initializeRecreation }));
  const reviveIfDeprecatedOverlay = guarded((id: string) => reviveStoredGroupIfDeprecated(id, pubkey, assertLease));
  const reviveOverlay = guarded((id: string) => reviveStoredGroup(id, pubkey));
  const contextPort = createIdbInviteContextPort(pubkey);
  const sponsorMarkers = createSponsorDeclineMarkerStore(pubkey, () => {
    if (!disposed && handle.leaseHeld()) deps.onGroupsChanged();
  });
  const markers = {
    ...sponsorMarkers,
    record: guarded(sponsorMarkers.record),
    prepareInviteOperation: guarded(sponsorMarkers.prepareInviteOperation),
    recordInviteOperationOutcome: guarded(sponsorMarkers.recordInviteOperationOutcome),
    discardInviteOperation: guarded(sponsorMarkers.discardInviteOperation),
    bindRecordedDelivery: guarded(sponsorMarkers.bindRecordedDelivery),
    markCandidateDeclined: guarded(sponsorMarkers.markCandidateDeclined),
    retireCandidateMarker: guarded(sponsorMarkers.retireCandidateMarker),
    endCandidateOccupancy: guarded(sponsorMarkers.endCandidateOccupancy),
    recordAnnouncementDigest: guarded(sponsorMarkers.recordAnnouncementDigest),
    recordNoticePublication: guarded(sponsorMarkers.recordNoticePublication),
    recordCleanupRefusal: guarded(sponsorMarkers.recordCleanupRefusal),
    clearIfRef: guarded(sponsorMarkers.clearIfRef),
  };
  const queue: typeof baseQueue = { ...baseQueue, runCommit: (group, op, options) => { assertLease(); return baseQueue.runCommit(group, () => { assertLease(); return op(); }, options); } };
  const enqueue = (job: () => Promise<void>, scope?: ClientCallbackScope) => {
    if (disposed || !handle.leaseHeld()) return false;
    handle.enqueue(async () => { if (!disposed && handle.leaseHeld()) await job(); }, scope);
    return true;
  };
  const enqueueInbox = (job: () => Promise<void>) => enqueue(job, INBOX_CALLBACK);
  const getGroup = async (id: string) => {
    assertLease();
    try {
      const group = await client.groups.get(id);
      assertLease();
      return group ?? undefined;
    } catch (error) {
      assertLease();
      throw error;
    }
  };
  const trusted = createTrustedSponsorPredicate(pubkey, isKnownPeer);
  const denyLayer = createDenyLayer({ loadBlockedPeers });
  const pendingView = createPendingInvitationView({ invitations: client.invitations, denyLayer, enqueue: enqueueInbox, isTrustedSponsor: trusted, now: Date.now, onError: report });
  const contexts = createInviteContextStore({
    port: { ...contextPort, save: guarded(contextPort.save) },
    now: Date.now,
    getPending: pendingView.pending,
    isTrustedSponsor: trusted,
    onError: report,
    scheduleExpiry(delayMs, expire) {
      const timer = setTimeout(() => {
        if (!disposed && handle.leaseHeld()) void expire().catch(report);
      }, delayMs);
      return () => clearTimeout(timer);
    },
  });
  const contextBinding = bindInviteContextToPendingView({ view: pendingView, store: contexts, onError: report });

  const overlayWrites = new Map<string, Set<Promise<unknown>>>();
  const purging = new Map<string, number>();
  const purgeRace = () => Object.assign(new Error('Group is being purged'), { code: 'group-purging' as const });
  const rawPurger = createLocalGroupPurger({
    ownPubkey: pubkey, getGroup, hasOtherOwner: async (id) => { assertLease(); const result = await hasOtherGroupOwner(id, pubkey); assertLease(); return result; }, history: { purge: guarded((id: string) => deps.history.purge(id)) }, tracker: { forgetGroup: guarded((id: string) => sender.forgetGroup(id)) },
    clearMessages: guarded(clearMessages), clearMessageEdits: guarded(clearMessageEditsStateForThread),
    clearReactions: guarded(clearReactionsForGroup), purgeHeldReactions: guarded(purgeHeldReactionsForGroup),
    clearPollData: guarded(clearPollData), clearGroupMedia: guarded(clearGroupMedia), clearMemberProfiles: guarded(clearMemberProfiles), clearProfileRequestMemos: guarded(clearProfileRequestMemos),
    clearUnread: guarded(clearUnreadGroup),
    clearPendingJoinRequests: guarded(async (id: string) => {
      await clearPendingJoinRequestsForGroup(pubkey, id);
      if (sessionWritable()) clearJoinRequestGroup(id);
    }),
    clearLegacyPendingJoinRequests: guarded(clearLegacyPendingJoinRequestsForGroup),
    clearInviteLinks: guarded((id: string) => clearInviteLinksForGroup(id, pubkey)),
    clearLegacyInviteLinks: guarded(clearOwnerlessInviteLinks),
    clearInviteExpiries: guarded(clearInviteExpiries), clearPendingDirectInvites: guarded((id: string) => clearPendingDirectInvitesForGroup(id, pubkey)),
    clearSponsorDirectInvites: guarded((id: string) => clearSponsorPendingDirectInvites(pubkey, id)),
    clearInviteContexts: guarded((id: string) => contexts.discard({ groupId: id })),
    clearLinkAdmissionState: guarded((id: string) => clearLinkAdmissionStateForGroup(pubkey, id)),
    removeOverlay: guarded((id: string) => deleteGroup(id, pubkey)),
    markUnloadable: async (id) => {
      const group = await loadGroup(id, pubkey);
      if (group) await saveOverlay(withoutPreserved({ ...group, accountPubkey: pubkey, unloadable: true }));
    },
    onPurged: (id) => { if (!disposed && handle.leaseHeld()) { live.delete(id); liveAdmins.delete(id); liveRosters.delete(id); fenced.delete(id); synced.delete(id); hidden.delete(id); joined.delete(id); deps.onJoinRequestsChanged(id); deps.onGroupsChanged(); } },
    onError: (_id, failure) => report(failure.error),
  });
  const purger = { ...rawPurger, purgeLocalGroup: async (...args: Parameters<typeof rawPurger.purgeLocalGroup>) => {
    assertLease();
    const id = args[0];
    const precondition = args[1]?.precondition;
    let marked = false;
    const mark = async () => {
      purging.set(id, (purging.get(id) ?? 0) + 1);
      marked = true;
      decline.forgetGroup(id);
      await Promise.allSettled([...overlayWrites.get(id) ?? []]);
      assertLease();
    };
    // With a precondition the purge is marked (syncs, accepts and attaches blocked, decline state dropped) only once it
    // holds, inside the group lock: a delete that is going to be refused blocks nothing.
    const options = precondition ? { ...args[1], precondition: async () => { await precondition(); await mark(); } } : args[1];
    try {
      if (!precondition) await mark();
      return await rawPurger.purgeLocalGroup(id, options);
    } finally {
      if (marked) {
        const remaining = (purging.get(id) ?? 1) - 1;
        if (remaining) purging.set(id, remaining);
        else {
          purging.delete(id);
          if (started && !disposed && handle.leaseHeld()) decline.startupRetry();
        }
      }
    }
  } };
  const attachGroup = (group: MarmotGroup, skipOverlay = false) => {
    const id = group.id;
    assertLease();
    releasePollPurgeMark(id);
    live.set(id, group);
    linkAdmission.onGroupAttached();
    deps.attachGroup(group);
    if (joined.has(id)) return;
    joined.add(id);
    const accepted = enqueue(async () => {
      try {
        if (live.get(id) !== group || !joined.has(id)) return;
        if (!skipOverlay) await syncOverlay(group);
      } catch (error) {
        joined.delete(id);
        throw error;
      }
      if (live.get(id) === group && joined.has(id)) {
        try { deps.onJoined?.(id); } catch (error) { report(error); }
      }
    });
    if (!accepted) joined.delete(id);
  };
  const acceptCommittedInvitation = async (id: string) => {
    const group = await client.invitations.accept(id);
    const result = await client.invitations.outcome(id);
    assertLease();
    // A competing Welcome of a group this session already holds (the second Welcome of a concurrent approval, AC-ADM-9) can be
    // decided "kept out": the library ranked the held branch higher and left it in place. That is a decision, not a failure.
    const keptOutOfHeldGroup = result.status === 'not-joined' && result.reason === 'kept-out' && result.groupId === group.id && live.get(group.id) !== undefined;
    if ((result.status !== 'joined' || result.groupId !== group.id) && !keptOutOfHeldGroup) throw new Error('Invitation did not join the group');
    // Kept out: the handle the library returned is not the held branch's, so hand back the HELD one; attachGroup can never swap
    // in the losing branch. (`detail` carries the library's stored reason but is free text, so tolerance is by status+reason only.)
    return keptOutOfHeldGroup ? live.get(group.id)! : group;
  };
  const actions = withInviteContextCleanup({
    actions: createInvitationActions({
      invitations: { ...client.invitations, accept: acceptCommittedInvitation },
      view: pendingView, purge: purger, attachGroup, onError: report,
    }),
    view: pendingView, store: contexts,
  });
  const decline = createAdmissionDecline({ invitations: client.invitations, store: markers, getGroup, queue, enqueue, assertLease,
    isGroupPurging: (id) => purging.has(id),
    publication: createDeclinePublication(sender, markers), onError: report });
  /**
   * AC-REC-6: the deprecated group a recreated group continues, for ONE invitee. Only when the inviting group has
   * `recreatedFrom` AND the invitee is among the former members. The former members are the set recorded on the new
   * group at recreation (`recreatedFromMembers`), so the answer outlives a deleted deprecated row; a row without the
   * set falls back to the deprecated row's `memberPubkeys`. A missing record or any doubt yields nothing, so a new
   * member never learns the legacy id.
   */
  const legacyGroupFor = async (groupId: string, invitee: string): Promise<string | undefined> => {
    const row = await loadGroup(groupId, pubkey);
    const sourceId = row?.recreatedFrom;
    if (!sourceId) return undefined;
    const who = invitee.toLowerCase();
    const former = row.recreatedFromMembers ?? (await loadGroup(sourceId, pubkey))?.memberPubkeys;
    return Array.isArray(former) && former.some((key) => typeof key === 'string' && key.toLowerCase() === who) ? sourceId : undefined;
  };
  const lookup = deps.keyPackageEdge?.lookup ?? createKeyPackageLookup({ transport: deps.transport, defaultRelays: deps.defaultRelays });
  // A key package of a format the library cannot use (the pre-adoption build's kind-30443) is never offered to group.invite.
  const baseInviter = createKeyPackageInviter({ lookup, queue, isUsableCandidate: deps.keyPackageEdge?.isUsableCandidate ?? isCurrentKeyPackageEvent });
  const markerInviter = createMarkerRecordingInviter({ inviter: baseInviter, store: markers, onRecordedDeclined: decline.startupRetry, onError: report });
  const inviter = createContextSendingInviter({ inviter: markerInviter, legacyGroupFor, sender: createInviteContextSender({ inbox: client.extensions, ownPubkey: pubkey, now: Date.now, onError: report }), onError: report });
  const autoAccept = createAutoAccept({ accountPubkey: pubkey, assertLease, view: pendingView, enqueue: enqueueInbox, purge: purger,
    invitations: client.invitations,
    isBlockedSponsor: (sponsor) => denyLayer.isBlocked(sponsor),
    actions: {
      ...actions,
      async attachJoined(groupId) {
        await purger.withGroupLock(groupId, async () => {
          const group = await getGroup(groupId);
          if (!group?.members().includes(pubkey)) return;
          await syncOverlay(group);
          attachGroup(group, true);
        });
      },
      async resume(id, groupId, beforeJoin) {
        await purger.withGroupLock(groupId, async () => {
          if (!await beforeJoin()) return;
          const accept = () => acceptCommittedInvitation(id);
          attachGroup(await (beforeJoin.commit ? beforeJoin.commit(accept) : accept()));
        });
      },
    },
    outbound: {
      loadUnexpiredForAdmin: loadUnexpiredOutboundJoinRequestsForAdmin,
      loadUnexpiredLinked: loadUnexpiredLinkedOutboundJoinRequests,
      loadBound: loadBoundOutboundJoinRequests,
      claim: guarded(claimOutboundJoinRequest),
      associateGroup: guarded(associateOutboundJoinRequestGroup),
      releaseClaim: guarded(releaseOutboundJoinRequestClaim),
      consume: guarded(consumeOutboundJoinRequestClaim),
    },
    groupNameOf: (invitation) => contexts.snapshot().find((c) => c.groupId === invitation.groupId && c.sender === invitation.sponsorAccount.toLowerCase() && c.matched)?.name,
    // A second Welcome of a concurrent approval (AC-ADM-9): the held group's own active admins may move this account onto the winning branch.
    heldGroupAdmins: (groupId) => { try { return live.get(groupId)?.activeAdmins().map((admin) => admin.toLowerCase()); } catch { return undefined; } },
    joinedViaRequest: (groupId) => hasJoinedGroupMarker(pubkey, groupId),
    pruneJoinedMarkers: () => pruneJoinedGroupMarkers(),
    onError: report });
  // A correlated Welcome can be adopted before it needs a manual card. Read
  // the pending view after correlation on the same queue.
  let invitationPublicationRevision = 0;
  const publishPendingInvitations = () => {
    if (!started) return;
    const revision = ++invitationPublicationRevision;
    autoAccept.evaluate();
    enqueueInbox(async () => {
      if (revision === invitationPublicationRevision) deps.onInvitationsChanged(pendingView.pending());
    });
  };
  // Successor links (AC-REC-7/8): a held context matched to a pending invitation (or, when it arrived after an accept,
  // for an already joined group the sender administers) may link a deprecated group of this account to the invited
  // group, so the link shows before the invitation is accepted. Links are never removed here (a stale one is inert, the
  // view derives link and offer from what exists). Serialised, lease holder only. `runLinker` is a TEST-ONLY seam
  // (no production caller; the linker runs from `start` and from the context bindings): it queues a run and resolves
  // when everything queued so far has finished, so a test can await the settled state.
  let linking: Promise<void> = Promise.resolve();
  /** The group is a live overlay row of this account and `sender` is one of its admins (the recreator administers the new group). */
  const joinedWithAdmin = async (groupId: string, sender: string) => {
    const row = await loadGroup(groupId, pubkey);
    if (!row || isDeprecated(row)) return false;
    return Array.isArray(row.adminPubkeys) && row.adminPubkeys.some((key) => typeof key === 'string' && key.toLowerCase() === sender);
  };
  const linkPendingSuccessors = (): Promise<void> => {
    if (disposed || !started || !handle.leaseHeld()) return linking;
    linking = linking.then(async () => {
      if (disposed || !handle.leaseHeld()) return;
      const changed = await linkSuccessors(contexts.snapshot(), {
        link: (legacyId, successor, accept) => guarded(() => linkSuccessorStored(legacyId, pubkey, successor, accept, assertLease))(),
        isJoinedWithAdmin: joinedWithAdmin,
        onError: report,
      });
      if (changed > 0 && !disposed && handle.leaseHeld()) deps.onGroupsChanged();
    }).catch(report);
    return linking;
  };
  const offContexts = contexts.subscribe(() => { publishPendingInvitations(); void linkPendingSuccessors(); });
  const offPending = pendingView.onChange(publishPendingInvitations);
  const removal = createGroupRemovalHandlers({ ownPubkey: pubkey, purger, enqueue, onError: (_id, error) => report(error) });
  const disband = createDisbandMarker({ overlay: { load: async (id) => await loadGroup(id, pubkey) as (Group & { [key: string]: unknown }) | undefined, save: async (row) => { await saveOverlay(withoutPreserved({ ...row, accountPubkey: pubkey } as Group)); } }, now: Date.now, onMarked: deps.onGroupsChanged, onError: (_id, error) => report(error) });
  type OverlayRefresh = { force: boolean };
  const syncOverlayNow = async (group: MarmotGroup, refresh?: OverlayRefresh, link?: RecreationLink): Promise<Group> => {
    assertLease();
    const id = group.id;
    let previous = await loadGroup(id, pubkey);
    const recreation = link ?? (recreationChecked.has(id) ? undefined : await deps.recreationJournal?.load(id));
    const firstWrite = !previous;
    // The admin snapshot the stored row carried BEFORE this sync overwrites it: the baseline of a group's first sync in this
    // session, so an own demotion ingested while no session ran (or before an enqueued job could) is still an edge
    // (AC-HAND-4). A deprecated row is a stale snapshot of a group the library no longer held; a fresh install has none.
    const storedAdmins = previous && !isDeprecated(previous) && previous.adminPubkeys?.length ? [...previous.adminPubkeys] : undefined;
    assertLease();
    if (purging.has(id)) throw purgeRace();
    // A group the library holds again is live (AC-STATE-4): clear `deprecated` explicitly, because
    // saveGroup carries it over from the stored row and would otherwise keep it.
    const revived = isDeprecated(previous);
    if (revived) {
      previous = await reviveOverlay(id) ?? previous;
      assertLease();
    }
    // Sync owns the overlay fields below and `adminPubkeys`; every other preserved field is
    // left to storage (saveGroup carries it over), so a concurrent update is never reverted.
    const owned: Group = {
      ...(previous && withoutPreserved(previous, ['adminPubkeys'])), id, accountPubkey: pubkey, name: group.name,
      memberPubkeys: [...group.members()], relays: [...group.relays], createdAt: previous?.createdAt ?? Date.now(),
      unloadable: undefined,
    };
    // Snapshot of the library admin list; an empty list is "unknown", never persisted.
    const adminList = [...new Set([...group.activeAdmins()].map((a) => a.toLowerCase()))].sort();
    if (adminList.length) owned.adminPubkeys = adminList;
    const addRecreation = recreation && !previous?.recreatedFrom;
    if (addRecreation) {
      owned.recreatedFrom = recreation.sourceId;
      owned.waitingMemberPubkeys = [...recreation.waiting];
      owned.recreatedFromMembers = [...recreation.members];
    }
    const admins = JSON.stringify(adminList);
    if (adminList.includes(pubkey) && !legacyRequestsClaimed.has(id)) {
      const canClaim = () => {
        if (disposed || !handle.leaseHeld() || purging.has(id)) return false;
        try { return group.isActiveAdmin(pubkey); } catch { return false; }
      };
      try {
        const deletedNonces = new Set((await tombstoneStore.listForHandover(id)).filter((t) => t.kind === 'deleted').map((t) => t.nonce));
        await guarded(claimOwnerlessInviteLinks)(id, pubkey, canClaim, (nonce) => deletedNonces.has(nonce));
        await joinRequestAcceptance.runExclusive(id, async () => {
          const [owners, pending, tombstones] = await Promise.all([
            legacyInviteLinkOwners(id, pubkey), loadPendingJoinRequests(pubkey, id), tombstoneStore.listForHandover(id),
          ]);
          const approved = (row: PendingJoinRequest) => tombstones.some((t) =>
            t.kind === 'approved' && t.nonce === row.nonce && t.requester === row.pubkeyHex.toLowerCase(),
          );
          const claimed = await guarded(claimLegacyPendingJoinRequests)(pubkey, id, ({ nonce }) => {
            return (!owners.has(nonce) || owners.get(nonce) === pubkey) && canClaim();
          }, (row, adopted) => {
            const requester = row.pubkeyHex.toLowerCase();
            if (tombstones.some((t) => t.nonce === row.nonce && (t.kind === 'deleted' || t.kind === 'denied' && t.requester === requester))) return false;
            if (approved(row) && !outcomes.isRestorable(id, row.nonce, requester)) return false;
            const existing = [...pending, ...adopted];
            return existing.length < MAX_PENDING_JOIN_REQUESTS_PER_GROUP && !existing.some((other) =>
              other.pubkeyHex.toLowerCase() === requester && (other.nonce === row.nonce || !approved(other)),
            );
          });
          if (claimed.length === 0) return;
          await outcomes.seedUncounted(claimed);
          const visible = await outcomes.filterVisible(claimed);
          if (!canClaim()) return;
          if (!isActiveView('groupSettings', id) && !deps.isGroupDeprecated?.(id)) {
            for (const _ of visible) incrementJoinRequest(id);
          }
          deps.onJoinRequestsChanged(id);
        });
        if (canClaim()) legacyRequestsClaimed.add(id);
      } catch (error) {
        report(error); // Legacy requests can retry on the next sync; the group stays available.
      }
      assertLease();
    }
    let rowChanged = revived || JSON.stringify(owned) !== JSON.stringify(previous && withoutPreserved(previous, ['adminPubkeys']));
    let stored = previous!;
    if (rowChanged) {
      const keep = [...(adminList.length ? ['adminPubkeys' as const] : []), ...(addRecreation ? ['recreatedFrom' as const, 'waitingMemberPubkeys' as const, 'recreatedFromMembers' as const] : [])];
      stored = await saveLiveOverlay(withoutPreserved(owned, keep), !!addRecreation);
    } else if (await reviveIfDeprecatedOverlay(id)) {
      // Nothing of the content changed, but a claim landed since the read: the stored row was deprecated and is live now.
      stored = (await loadGroup(id, pubkey)) ?? stored;
      rowChanged = true;
    }
    assertLease();
    if (recreation && stored.recreatedFrom === recreation.sourceId) await deps.recreationJournal?.remove(id).catch(report);
    recreationChecked.add(id);
    // A context that arrived before the group was joined (auto-accept) can link once the group exists.
    if (firstWrite) void linkPendingSuccessors();
    // Membership is authoritative for the "waiting for update" list (AC-REC-4): whoever holds a leaf, however they got
    // there (explicit invite, join-request approval, a Welcome that later failed to deliver), is no longer waiting.
    // Rows without a list cost nothing; the list is rewritten, and the UI notified, only when it shrank.
    let waitingSettled = false;
    if (stored.waitingMemberPubkeys?.length) {
      const members = new Set([...group.members()].map((key) => key.toLowerCase()));
      if (stored.waitingMemberPubkeys.some((key) => members.has(key.toLowerCase()))) {
        const before = stored.waitingMemberPubkeys.length;
        const next = await updateRecreationFields(id, pubkey, (current) => current.waitingMemberPubkeys
          ? { waitingMemberPubkeys: current.waitingMemberPubkeys.filter((key) => !members.has(key.toLowerCase())) } : {}, assertLease);
        if (next) { waitingSettled = (next.waitingMemberPubkeys?.length ?? 0) < before; stored = next; }
      }
    }
    if (!disposed && handle.leaseHeld()) {
      // Live admin roles come from the handle; the overlay's adminPubkeys is only the last
      // known non-empty snapshot (AC-STATE-2).
      const previousAdmins = liveAdmins.get(id);
      liveAdmins.set(id, admins);
      const rosterList = [...new Set([...group.members()].map((member) => member.toLowerCase()))].sort();
      const roster = JSON.stringify(rosterList);
      const previousRoster = liveRosters.get(id);
      liveRosters.set(id, roster);
      live.set(id, group);
      // AC-HAND-3: every admin-list or roster change re-evaluates the group's parked admin messages (a first sync counts:
      // a message parked by an earlier session may pass now). Queued: the overlay sync never waits on or fails with it.
      // Started through the session queue, never inline: `syncOverlayNow` can itself run inside a library frame (a group
      // listener), and these hooks send on the admin channel, which `sendInboxRumor` rejects as `reentrant` there.
      if (previousAdmins !== admins) {
        const change = { groupId: id, previous: previousAdmins === undefined ? storedAdmins : JSON.parse(previousAdmins) as string[], current: adminList };
        enqueue(() => linkAdmission.onAdminsChanged(change).catch(report));
      }
      if (previousRoster !== roster) {
        const change = { groupId: id, previous: previousRoster === undefined ? undefined : JSON.parse(previousRoster) as string[], current: rosterList };
        enqueue(() => linkAdmission.onMembersChanged(change).catch(report));
      }
      linkAdmission.onGroupAttached();
      if (rowChanged || waitingSettled || (previousAdmins !== undefined && previousAdmins !== admins) || refresh?.force) {
        deps.onGroupsChanged();
      }
    }
    return stored;
  };
  const syncOverlay = async (group: MarmotGroup, refresh?: OverlayRefresh, link?: RecreationLink): Promise<Group> => {
    assertLease();
    const id = group.id;
    if (purging.has(id)) return Promise.reject(purgeRace());
    const pending = overlayWrites.get(id) ?? new Set<Promise<unknown>>();
    overlayWrites.set(id, pending);
    const work = syncOverlayNow(group, refresh, link);
    pending.add(work);
    void work.then(() => { pending.delete(work); if (!pending.size) overlayWrites.delete(id); }, () => { pending.delete(work); if (!pending.size) overlayWrites.delete(id); });
    return work;
  };
  /**
   * Revives a deprecated row of a group the library lists again (AC-STATE-4). Runs under the
   * group's lock, so it is mutually exclusive with the purge and the accept of the same id;
   * a pending purge wins. Never throws: the sync that follows revives again.
   */
  const reviveDeprecated = async (id: string): Promise<void> => {
    try {
      await purger.withGroupLock(id, async () => {
        assertLease();
        if (purging.has(id)) return;
        if (!isDeprecated(await loadGroup(id, pubkey))) return;
        await reviveOverlay(id);
        assertLease();
        deps.onGroupsChanged();
      });
    } catch (error) {
      if (!disposed && handle.leaseHeld()) report(error);
    }
  };
  const scheduled = new Map<string, OverlayRefresh>();
  const scheduleOverlay = (id: string) => {
    if (scheduled.has(id)) return;
    const refresh = { force: false };
    scheduled.set(id, refresh);
    const accepted = enqueue(async () => {
      try {
        const group = await getGroup(id);
        if (group) await syncOverlay(group, refresh);
      } finally {
        scheduled.delete(id);
      }
    });
    if (!accepted) scheduled.delete(id);
  };
  const route = createGroupNotificationRouter({ members: scheduleOverlay, admins: scheduleOverlay, name: scheduleOverlay, disband: disband.disbandTarget });
  const leaver = createGroupLeaver({ ownPubkey: pubkey, getGroup, queue, purger,
    sendAnnouncement: async (group, kind, content, tags) => { const full = await getGroup(group.id); if (!full) throw new Error('Group missing'); return sender.sendGroupRumor(full, kind, content, tags); },
    hideGroup: (id) => { hidden.add(id); deps.onGroupsChanged(); }, restoreGroup: (id) => { hidden.delete(id); deps.onGroupsChanged(); },
    notifyLeaveFailed: deps.onLeaveFailed, notifyLastAdminBlocked: deps.onLastAdminBlocked, pendingView, ownName: deps.getOwnName });
  const joinSender = createJoinRequestSender({
    inbox: client.extensions,
    ownPubkey: pubkey,
    now: Date.now,
    configuredRelays: deps.defaultRelays,
    saveOutbound: guarded(async (record: OutboundJoinRequestRecord) => {
      if (!await saveOutboundJoinRequest({ ...record, accountPubkey: pubkey })) {
        throw new Error('Delivered join request could not be saved for automatic acceptance');
      }
      // An approval and its context can arrive while the request record is saving.
      autoAccept.evaluate();
    }),
    onError: report,
  });
  // Admission outcomes (S4): approval, denial and Add-observed cleanup of pending rows on this admin. Every port that names a
  // later-built value (`joinRequestAcceptance`, `tombstoneStore`, `linkAdmission`) is a lazy wrapper, evaluated per call.
  const seedProvisionalProfile = async (request: PendingJoinRequest) => {
    if (request.nickname) await guarded(mergeMemberProfile)(request.groupId, { pubkeyHex: request.pubkeyHex, nickname: request.nickname, avatar: null, updatedAt: new Date(0).toISOString(), provisional: true });
    if (!disposed && handle.leaseHeld()) deps.onGroupsChanged();
  };
  const pendingRequestStore = {
    loadAll: () => joinRequestStorePorts.requests.loadAll(pubkey),
    save: guarded((row: PendingJoinRequest) => joinRequestStorePorts.requests.save(pubkey, row)),
    remove: guarded((id: string) => joinRequestStorePorts.requests.remove(pubkey, id)),
  };
  const outcomes = createAdmissionOutcomes({
    runExclusive: (groupId, fn) => joinRequestAcceptance.runExclusive(groupId, fn),
    tombstones: {
      add: (tombstone) => tombstoneStore.add(tombstone),
      isApproved: (groupId, nonce, requester) => tombstoneStore.isApproved(groupId, nonce, requester),
      removeApproval: (groupId, nonce, requester) => tombstoneStore.removeApproval(groupId, nonce, requester),
      markAddObserved: (groupId, nonce, requester) => tombstoneStore.markAddObserved(groupId, nonce, requester),
      listForHandover: (groupId) => tombstoneStore.listForHandover(groupId),
      isAddObserved: (groupId, nonce, requester) => tombstoneStore.isAddObserved(groupId, nonce, requester),
    },
    requests: pendingRequestStore,
    linkOf: (nonce) => sessionLinks.get(nonce),
    badge: {
      // The bell's guards: no ring for the open group view or a deprecated group.
      increment: (groupId) => { if (sessionWritable() && !isActiveView('groupSettings', groupId) && !deps.isGroupDeprecated?.(groupId)) incrementJoinRequest(groupId); },
      decrement: (groupId) => { if (sessionWritable()) decrementJoinRequest(groupId); },
    },
    isMember: (groupId, account) => { try { return live.get(groupId)?.members().some((m) => m.toLowerCase() === account) === true; } catch { return false; } },
    seedProvisionalProfile,
    onRowsChanged: (groupId) => { if (sessionWritable()) deps.onJoinRequestsChanged(groupId); },
    send: (groupId, message) => linkAdmission.channel.send(groupId, message),
    allowed: () => sessionWritable(),
    now: Date.now,
    confirmTimeoutMs: deps.approvalConfirmation?.timeoutMs,
    timers: deps.approvalConfirmation?.timers,
    onError: report,
  });
  const approval = createJoinRequestApproval({ inviter: { inviteByPubkey: async (group, account, options) => { const full = await getGroup(group.id); if (!full) throw new Error('Group missing'); return inviter.inviteByPubkey(full, account, { ...options, viaJoinRequest: true }); } }, getGroup, enqueue,
    consumeRequest: async (request) => { assertLease(); await outcomes.consumeRequest(request); },
    recordApproval: (request) => outcomes.recordApproval(request),
    holdForAdd: (request) => outcomes.holdForAdd(request),
    // AC-JOIN-1: the link-key-signed admission proof to the requester, after the Add (lazy: the issuer is built with the link store below).
    issueProof: async (request) => { await proofIssuer.issue(request); },
    announceApproved: (request) => outcomes.announceApproved(request),
    onApproved: async (request) => {
      await guarded(incrementInviteLinkUsage)(request.nonce, pubkey);
      await seedProvisionalProfile(request);
    }, onError: report });
  // Cross-admin admission, receive side (S10). The stores are built with a session-bound `allowed()`: a write in flight
  // when the session's account is cleared or the lease is lost commits nothing under the old account. S12 reuses these
  // instances (returned below) so one session never holds two store views.
  const sessionWritable = () => !disposed && handle.leaseHeld();
  const holdsActiveAdmin = (id: string) => {
    try { return live.get(id)?.activeAdmins().some((admin) => admin.toLowerCase() === pubkey.toLowerCase()) === true; } catch { return false; }
  };
  const tombstoneStore = createAccountTombstoneStore(pubkey, { allowed: sessionWritable });
  const parkingStore = createAccountParkingStore(pubkey, { allowed: sessionWritable });
  const accountLinks = createAdminInboundLinkPort(pubkey);
  const allowLinkWrite = (allowed: (link: InviteLink) => boolean) =>
    (link: InviteLink) => sessionWritable() && !purging.has(link.groupId) && holdsActiveAdmin(link.groupId) && allowed(link);
  const sessionLinks = {
    get: accountLinks.get,
    insertLive: (link: InviteLink, allowed: (link: InviteLink) => boolean) => accountLinks.insertLive(link, allowLinkWrite(allowed)),
    insertStub: (stub: ExpiredLinkStub, allowed: (link: InviteLink) => boolean) => accountLinks.insertStub(stub, allowLinkWrite(allowed)),
    remove: guarded(accountLinks.remove),
  };
  const listSessionLinks = () => loadAllInviteLinks(pubkey);
  // Admission proof (S7). Approver side: signs with the link key read from the link record, gift-wraps to the requester from
  // this account (account-signer parity), never from inside a library frame (the approval job). Requester side: the proof
  // handler verifies against the link PUBLIC key of the own outbound record, persists the proof on it and re-runs the
  // auto-accept correlation (frame-safe: `evaluate` only enqueues).
  const proofIssuer = createAdmissionProofIssuer({
    ownPubkey: pubkey,
    links: { get: sessionLinks.get },
    deliver: (to, content) => createAdmissionProofSender({
      inbox: { sendInboxRumor: (...args: Parameters<typeof client.extensions.sendInboxRumor>) => client.extensions.sendInboxRumor(...args) },
      ownPubkey: pubkey,
      now: Date.now,
    }).send(to, content),
    now: Date.now,
    onError: (info) => report(new Error(`admission proof not issued: ${info.reason}`)),
  });
  const admissionProofInbound = createAdmissionProofInbound({
    ownPubkey: pubkey,
    isBlockedSponsor: (sponsor) => denyLayer.isBlocked(sponsor),
    outbound: { load: loadOutboundJoinRequest, add: guarded(addAdmissionProofToOutboundJoinRequest) },
    onStored: () => autoAccept.evaluate(),
    onError: report,
  });
  const adminInbound = createAdminChannelInbound({
    ownPubkey: pubkey,
    // Active-admin / leaf-member gates (NOT `createGroupGates`' raw `group.admins`): a listed admin without a leaf is no admin.
    gates: createActiveGroupGates(async (id) => live.get(id)),
    // Held = a non-deprecated overlay row of this account exists and no purge is running. Such a group that is not in
    // `live` yet is a startup ordering gap (inbox backlog before the listed groups attach), not a foreign group. A row
    // flagged `unloadable` never attaches, so it is not a gap: rejecting for it would let any sender burn redeliveries.
    isHeldUnattached: async (id) => {
      if (live.has(id) || purging.has(id)) return false;
      const row = await loadGroup(id, pubkey);
      return row !== undefined && !isDeprecated(row) && row.unloadable !== true;
    },
    links: sessionLinks,
    tombstones: tombstoneStore,
    parking: parkingStore,
    pending: {
      // Under the acceptance core's per-group lock: the read-delete-decrement then sees each row either fully rung or not
      // at all, so a denial racing an arrival can never decrement a badge the arrival has not raised yet. Not a cycle:
      // this runs on the S10 inbound chain and waits for the lock, but nothing under the lock waits on that chain.
      // S4's local deny / approve consume MUST take the same lock (`joinRequestAcceptance.runExclusive`).
      consumeMatching: (groupId, nonce, requester) => joinRequestAcceptance.runExclusive(groupId, async () => {
        const rows = (await pendingRequestStore.loadAll()).filter((row) => row.groupId === groupId && row.nonce === nonce && row.pubkeyHex.toLowerCase() === requester);
        for (const row of rows) await outcomes.consumeRowLocked(row);
        return rows.length;
      }),
    },
    // S5 (handover-sync): answering a sync request and the AC-SEC-10 handling of a forwarded request. Both ports run INSIDE the
    // inbound serial chain: they may enqueue work, never await enqueued work (deadlock). The answer is launched from the session
    // queue; the forwarded request awaits only storage and the acceptance core's group lock. `handoverSync` is built below.
    onSyncRequest: (request) => handoverSync.onSyncRequest(request),
    onRequestForwarded: (forwarded) => handoverSync.onRequestForwarded(forwarded),
    // A handover was applied (also one released from parking): the own-promotion wait of the sync triggers is over.
    onHandoverMerged: (groupId) => handoverSync.onHandoverMerged(groupId),
    allowed: sessionWritable,
    now: Date.now,
    // The approved row stays in storage but is hidden by its tombstone: the visible list must be re-read.
    onApprovalRecorded: (event) => outcomes.onApprovalRecorded(event),
    // S3 keeps its link-key subscriptions in step through the service's `onLinksChanged` hook slot.
    onLinksChanged: (change) => linkAdmission.onLinksChanged(change),
    onError: report,
  });
  // The session's link relay set (the configured default relays; it may differ from the account's advertised kind-10050 list)
  // and link-key publish port: the ONLY source the creation path may use (source-scanned). Not part of the session's public
  // surface: the link-admission service is the one consumer.
  const linkRelaySet = (): string[] => [...deps.defaultRelays];
  const publishLinkKeyEvent = (relays: string[], event: NostrEvent) => { assertLease(); return deps.transport.publish(relays, event); };
  // Cross-admin admission composition (S12). `adminsOf` rejects for a group that is not held (never `[]`).
  const linkAdmission = createLinkAdmissionService({
    ownPubkey: pubkey,
    channel: createAdminChannelTransportV1({
      inbox: { sendInboxRumor: (...args: Parameters<typeof client.extensions.sendInboxRumor>) => client.extensions.sendInboxRumor(...args) },
      ownPubkey: pubkey,
      adminsOf: createAdminsOf((id) => live.get(id)),
      now: Date.now,
    }),
    linkRelaySet,
    publish: publishLinkKeyEvent,
    links: { get: sessionLinks.get, insert: guarded(sessionLinks.insertLive), remove: sessionLinks.remove },
    tombstones: tombstoneStore,
    parking: parkingStore,
    inbound: adminInbound,
    allowed: sessionWritable,
    heldUnattachedGroupIds: async () => (await loadAllGroups())
      .filter((row) => row.accountPubkey === pubkey && !isDeprecated(row) && row.unloadable !== true && !live.has(row.id) && !purging.has(row.id))
      .map((row) => row.id),
    attachedGroupIds: () => [...live.keys()],
    // Session-start own-demotion reconciliation (AC-HAND-4): unreadable (not held / handle gone) rejects, never `[]`.
    activeAdminsOf: (id) => {
      const group = live.get(id);
      if (!group) throw new Error(`Group ${id} is not held`);
      return group.activeAdmins().map((admin) => admin.toLowerCase());
    },
    groupHoldsKeyedLinks: (id) => groupHoldsKeyedLinks(id, pubkey),
    now: Date.now,
    // Every firing the service does not already run inside an enqueued job (late attach, grace timer, link changes
    // reported from inbound handling) starts from the session queue, outside the library frame.
    defer: (job) => { enqueue(job); },
    onError: report,
  });
  // ONE acceptance core per session (AC-RECV-6): the legacy inbox handler below and the link-key (S3) / forwarded (S5)
  // entries all validate through it and share its per-group serialization. `tombstoneStore` is the session's own store.
  const joinRequestAcceptance = createJoinRequestAcceptance({
    denyLayer,
    inviteLinks: { get: (nonce) => joinRequestStorePorts.inviteLinks.get(nonce, pubkey) },
    requests: pendingRequestStore,
    seen: {
      has: (id) => joinRequestStorePorts.seen.has(pubkey, id),
      add: guarded((id: string) => joinRequestStorePorts.seen.add(pubkey, id)),
    },
    tombstones: tombstoneStore,
    // A row stored while an approval tombstone already existed is hidden and never rang (VQ-S3-017).
    onStoredHidden: (request) => outcomes.noteStoredHidden(request),
    // A request may be stored hidden only while its approval can still be restored (a confirmation timer is armed).
    isRestorable: (groupId, nonce, requester) => outcomes.isRestorable(groupId, nonce, requester),
    ownPubkey: pubkey,
    memberPubkeys: (id) => { try { return live.get(id)?.members() ?? []; } catch { return []; } },
    now: Date.now,
    onReceived: (request) => {
      if (disposed || !handle.leaseHeld()) return;
      if (!isActiveView('groupSettings', request.groupId) && !deps.isGroupDeprecated?.(request.groupId)) incrementJoinRequest(request.groupId);
      deps.onJoinRequestsChanged(request.groupId);
    },
    // A rung row removed by a tombstone-rejected redelivery: the bell's counterpart (same guards as the bell).
    onRetracted: (request) => {
      if (disposed || !handle.leaseHeld()) return;
      if (!isActiveView('groupSettings', request.groupId) && !deps.isGroupDeprecated?.(request.groupId)) decrementJoinRequest(request.groupId);
      deps.onJoinRequestsChanged(request.groupId);
    },
    onError: report,
  });
  // Handover, sync, forwarding and the own-demotion drop (S5). Every port that names a later-built value is a lazy wrapper.
  const handoverSync = createHandoverSync({
    ownPubkey: pubkey,
    channel: linkAdmission.channel,
    links: { loadGroup: (groupId) => loadInviteLinks(groupId, pubkey), get: sessionLinks.get, remove: sessionLinks.remove },
    tombstones: tombstoneStore,
    requests: pendingRequestStore,
    isSettledApproval: (groupId, nonce, requester, addObserved) => outcomes.isSettledApproval(groupId, nonce, requester, addObserved),
    acceptance: joinRequestAcceptance,
    // Under the acceptance per-group lock (lock order: inbound chain, then this lock): the rows of the dropped links leave through
    // the outcomes' own consume (badge exactly once per counted row), and the core forgets their rumor ids so a re-promotion shows
    // a still-undecided request again.
    dropRows: (groupId, shouldDrop) => joinRequestAcceptance.runExclusive(groupId, async () => {
      const dropped: PendingJoinRequest[] = [];
      for (const row of await pendingRequestStore.loadAll()) if (row.groupId === groupId && await shouldDrop(row.nonce)) dropped.push(row);
      for (const row of dropped) await outcomes.consumeRowLocked(row);
      await guarded(forgetJoinRequestRumorsSeen)(pubkey, dropped.map((row) => row.eventId));
      return dropped.length;
    }),
    inbound: adminInbound,
    // The receive path (S3) closes the key and drops its seen-set on a removal.
    notifyLinkRemoved: (groupId, nonce) => linkAdmission.onLinksChanged({ groupId, nonce, change: 'removed' }),
    // The ACTIVE admin list of the live handle (listed AND holding a leaf), never the raw `group.admins`; undefined = not held / unreadable.
    isActiveAdminOf: (groupId, account) => {
      const group = live.get(groupId);
      if (!group) return undefined;
      try {
        return group.activeAdmins().some((admin) => admin.toLowerCase() === account.toLowerCase());
      } catch {
        return undefined;
      }
    },
    attachedGroupIds: () => [...live.keys()],
    defer: (job) => { enqueue(job); },
    allowed: sessionWritable,
    now: deps.handoverSync?.now ?? Date.now,
    onError: report,
    onDecision: deps.handoverSync?.onDecision as never,
    handoverWaitMs: deps.handoverSync?.handoverWaitMs,
    syncMinIntervalMs: deps.handoverSync?.syncMinIntervalMs,
    syncAnswerMinIntervalMs: deps.handoverSync?.syncAnswerMinIntervalMs,
    timers: deps.handoverSync?.timers,
  });
  const inboxHandlers = {
    // The legacy `admin=` path, unchanged; what the link maker accepted from an old client is forwarded to the co-admins (AC-COMPAT-2).
    joinRequest: handoverSync.forwardLegacyRequests(joinRequestAcceptance.inboxHandler),
    inviteContext: createInviteContextHandler({ store: contexts, denyLayer, onError: report }),
    // Admin channel (kind 21065, cross-admin admission): authenticated, group-bound, insert-only application of the
    // six message types (S10, module admin-channel-inbound). Never logs or stores a payload (link private keys).
    adminChannel: adminInbound.handler,
    // Admission proof (kind 21066, S7): verified against the own outbound request's link public key, persisted on it, then the
    // auto-accept correlation re-runs. Never logs or stores anything but a verified proof.
    admissionProof: admissionProofInbound,
  };
  // Cross-admin admission, link-key receive path (S3): one connection per held live link, driven by the service's hooks.
  const linkKeyReceive = createLinkKeyReceive({
    ownerPubkey: pubkey,
    acceptance: joinRequestAcceptance,
    links: { get: sessionLinks.get, loadAll: listSessionLinks },
    seen: createLinkKeySeenStore(pubkey, { allowed: sessionWritable }),
    // ACTIVE admin (listed and holding a leaf), never the raw admin list (N-S12).
    isActiveAdmin: holdsActiveAdmin,
    allowed: sessionWritable,
    createTransport: deps.createLinkKeyTransport ?? createLinkKeyTransport,
    now: Date.now,
    onError: report,
  });
  linkAdmission.registerHooks(linkKeyReceive.hooks);
  // S5 hooks AFTER S3's: on an own demotion the subscriptions stop first, then keys, records and rows are dropped (AC-HAND-4).
  linkAdmission.registerHooks(handoverSync.hooks);
  // AC-HAND-2(c): a relay recovery asks the co-admins for a handover (rate limited). Detached when the session is disposed.
  const relayRecovery = new AbortController();
  deps.onRelayRecovered?.(() => { if (!disposed && handle.leaseHeld()) linkAdmission.onRelayReconnect(); }, relayRecovery.signal);
  // AC-ADM-2: an observed Add clears the requester's pending rows on every admin, with no admin-channel message.
  linkAdmission.registerHooks({ onMembersChanged: (change) => outcomes.onMembersChanged(change), onPrune: () => outcomes.pruneSettled() });
  // The badge was rebuilt from the visible rows: rows an approval hides are uncounted. Before any event reaches the session.
  void outcomes.seedUncounted();
  // AC-ADM-8: local expiry per admin (no message): key dropped through the locked stub conversion, listening stopped.
  const linkExpiry = createLinkExpiry({
    ownPubkey: pubkey,
    links: { get: sessionLinks.get, loadAll: listSessionLinks, expireToStub: (nonce, now) => expireLinkToStub(nonce, now, sessionWritable, pubkey) },
    tombstones: { enforceCap: (groupId) => tombstoneStore.enforceCap(groupId) },
    onExpired: ({ groupId, nonce }) => linkAdmission.onLinksChanged({ groupId, nonce, change: 'removed' }),
    allowed: sessionWritable,
    now: Date.now,
    onError: report,
  });
  linkAdmission.registerHooks(linkExpiry.hooks);
  const purgeRemovedMember = async (group: MarmotGroup, account: string, inviteeRef?: string) => {
    try {
      if (group.members().includes(account.toLowerCase())) return;
      const cleanup = [guarded(deleteMemberProfile)(group.id, account)];
      if (inviteeRef) cleanup.push(markers.clearIfRef(group.id, account, inviteeRef).then(() => undefined));
      for (const result of await Promise.allSettled(cleanup)) {
        if (result.status === 'rejected') report(result.reason);
      }
      assertLease();
      deps.onGroupsChanged();
    } catch (error) {
      report(error);
    }
  };
  /**
   * Action-layer refusal for a deprecated group (AC-VIEW-2), next to the `fenced` checks. Reads the stored overlay
   * row, so it holds whatever the UI showed: a deprecated group is read-only history and no handle may act on it.
   */
  const refuseDeprecated = async (id: string) => {
    assertLease();
    const row = await loadGroup(id, pubkey);
    assertLease();
    if (isDeprecated(row)) throw new GroupDeprecatedError(id);
  };
  const requiredGroup = async (id: string) => { const group = await getGroup(id); if (!group) throw new Error(`Group ${id} not found`); return group; };
  const inviteMember = async (id: string, account: string) => {
    await refuseDeprecated(id);
    if (fenced.has(id)) throw new Error('Group is fenced');
    const group = await requiredGroup(id);
    if (fenced.has(id)) throw new Error('Group is fenced');
    // Each call looks the key package up again: an explicit invite of a waiting member re-checks it now (AC-REC-4).
    const result = await inviter.inviteByPubkey(group, account);
    // The roster can arrive before the invite reference is persisted.
    if ('outcome' in result) await syncOverlay(group, { force: true }).catch(report);
    // A committed invite (or a member who already holds a leaf) settles the waiting list through the overlay sync.
    if (!('outcome' in result) && isInviteCommitted(result)) await syncOverlay(group, { force: true }).catch(report);
    return result;
  };
  let creationSettled = Promise.resolve();
  const createGroup = async (name: string, options?: Parameters<typeof client.groups.create>[1], link?: RecreationLink) => {
    // The creation hook is client-wide. Route every app create through this queue while it is registered.
    const creating = creationSettled.then(async () => {
      assertLease();
      const unregister = link && client.extensions.onConfirm(({ kind, tx }) => {
        if (kind !== 'create') return;
        assertLease();
        return writeRecreationIntent(tx, link);
      });
      try {
        return await client.groups.create(name, { accountDevices: true, ...options });
      } finally {
        unregister?.();
      }
    });
    creationSettled = creating.then(() => undefined, () => undefined);
    const group = await creating;
    try {
      await syncOverlay(group, undefined, link);
    } catch (error) {
      // A recreated group whose row could not be written would be an unlinked duplicate that the next "Recreate group"
      // click adds to: take the library group down again (best effort) and surface the failure.
      if (link) await rawPurger.purgeLocalGroup(group.id, { ownAccountIsMember: true }).catch(report);
      throw error;
    }
    attachGroup(group, true);
    return group;
  };
  const recreateFrom = async (sourceId: string, options?: { anyway?: boolean }) => {
    assertLease();
    return recreateGroup({
      ownPubkey: pubkey,
      assertLease,
      loadRow: (id) => loadGroup(id, pubkey),
      findInterrupted: async (id) => {
        // A previous create can fail after the library commits. Recover its durable intent before retrying in this session.
        if (deps.recreationJournal) {
          for (const group of await client.groups.list()) {
            if (recreationChecked.has(group.id)) continue;
            const intent = await deps.recreationJournal.load(group.id);
            if (intent?.sourceId === id) await syncOverlay(group, undefined, intent);
          }
        }
        const rows = (await loadAllGroups()).filter((row) => row.accountPubkey === pubkey && row.recreatedFrom === id && !isDeprecated(row));
        for (const row of rows.sort((a, b) => b.createdAt - a.createdAt)) if (await getGroup(row.id)) return row;
        return undefined;
      },
      blockedPeers: loadBlockedPeers,
      create: async (name, link) => ({ id: (await createGroup(name, undefined, link)).id }),
      linkNewGroup: async (newId, id, waiting) => {
        const stored = await updateRecreationFields(newId, pubkey, () => ({ recreatedFrom: id, waitingMemberPubkeys: [...waiting] }), assertLease);
        if (!stored) throw new Error(`Recreated group ${newId} has no overlay row`);
      },
      linkSource: async (id, newId) => {
        // Inside the storage transaction: a source revived or deleted meanwhile stops the run before any invite.
        const stored = await updateRecreationFields(id, pubkey, (current) => {
          if (!isDeprecated(current)) throw new RecreateRefusedError(id, 'not-deprecated');
          return { recreatedTo: newId };
        }, assertLease);
        if (!stored) throw new RecreateRefusedError(id, 'not-found');
      },
      invite: (newId, account) => inviteMember(newId, account),
      onChanged: () => { if (!disposed && handle.leaseHeld()) deps.onGroupsChanged(); },
    }, sourceId, options);
  };
  return {
    purger, pendingView, contexts, inboxHandlers, hiddenGroups: hidden, adminInbound, tombstoneStore, parkingStore, joinRequestAcceptance,
    onInboxDisposition: (event: { readonly kind: string }) => { if (!started) { pendingDisposition = true; return; } pendingView.onInboxDisposition(event); autoAccept.onInboxDisposition(event); },
    onWelcomeRecorded: decline.onWelcomeRecorded,
    onDeclineCandidate: decline.onDeclineCandidate,
    onCleanupDisposition: decline.onCleanupDisposition,
    onDeclinePublication: decline.onPublication,
    onGroupRemoved: removal.onGroupRemoved,
    /** `groupBranchSwitched`: the group's canonical branch changed, so an own Add may have fallen off it (AC-ADM-3). */
    onGroupBranchSwitched(event: { groupId: string }) {
      if (disposed || !handle.leaseHeld()) return;
      outcomes.onAddAtRisk(event.groupId);
    },
    onInvitationCommitted() {
      if (started) {
        autoAccept.evaluate();
        decline.startupRetry();
      }
    },
    onGroupAvailability(id: string, availability: GroupAvailability) {
      if (disposed || !handle.leaseHeld()) return;
      const hadSynced = synced.has(id);
      if (availability.sync === 'synced') synced.add(id);
      else synced.delete(id);
      if (started && !hadSynced && synced.has(id)) decline.startupRetry();
      const wasFenced = fenced.has(id);
      const isFenced = availability.fence.state === 'fenced';
      if (isFenced === wasFenced) return;
      if (isFenced) fenced.add(id);
      else fenced.delete(id);
      deps.onGroupsChanged();
    },
    onGroupNotification(group: MarmotGroup, notification: GroupNotification) {
      if (disposed || !handle.leaseHeld()) return;
      const id = group.id;
      route(id, notification);
      const membershipChanged = notification.type === 'applied' &&
        (notification.kind === 'memberAdded' || notification.kind === 'memberRemoved' || notification.kind === 'selfRemoved');
      if (started && (notification.type === 'withdrawn' || notification.type === 'message-withdrawn' ||
          notification.type === 'own-change-reapplied' || notification.type === 'own-change-lost' ||
          notification.type === 'leaf-removed' || notification.type === 'leaf-removal-withdrawn' ||
          membershipChanged)) decline.startupRetry();
      const refresh = scheduled.get(id);
      if (refresh && notification.type === 'own-change-lost') refresh.force = true;
      // The approver's own Add was dropped: its approval must not stay a non-restorable tombstone (AC-ADM-3).
      if (notification.type === 'own-change-lost') outcomes.onAddAtRisk(id);
    },
    syncOverlay: (group: MarmotGroup) => syncOverlay(group),
    /** Test-only: the settle point of successor linking; queues a linker run and resolves when every queued run has finished. */
    runLinker: () => linkPendingSuccessors(),
    reviveDeprecated,
    isGroupFenced: (id: string) => fenced.has(id),
    listLiveGroupIds: () => [...live.keys()].filter((id) => !hidden.has(id)),
    listLiveGroups: () => [...live.entries()].filter(([id]) => !hidden.has(id)).map(([, group]) => group),
    visibleGroups: (groups: readonly Group[]) => groups.filter((group) => !hidden.has(group.id))
      .map((group) => fenced.has(group.id) ? { ...group, fenced: true } : group),
    async syncListed(groups: readonly MarmotGroup[]) {
      assertLease();
      const snapshot = groups.flatMap((group) => { try { return [{ id: group.id, group }]; } catch { return []; } });
      const removed = new Set(await removal.checkListedGroups(snapshot.map(({ group }) => group)));
      const kept: MarmotGroup[] = [];
      for (const { id, group } of snapshot) {
        if (!handle.leaseHeld() || disposed) return;
        if (removed.has(id) || purging.has(id)) continue;
        // Revival BEFORE the first sync of a listed id: syncOverlay re-applies the stored `deprecated`.
        await reviveDeprecated(id);
        if (!handle.leaseHeld() || disposed) return;
        try { await syncOverlay(group); kept.push(group); }
        catch (error) {
          // Only suppress a concurrently abandoned handle or a purge in progress.
          if (purging.has(id) || (error as { code?: string })?.code === 'group-purging') continue;
          try { void group.id; } catch { continue; }
          throw error;
        }
      }
      assertLease();
      await disband.syncListed(kept);
    },
    async start() {
      assertLease();
      await pendingView.seed();
      assertLease();
      await contextBinding.reconcileNow();
      assertLease();
      await autoAccept.reconcileJoinedAtStartup();
      assertLease();
      started = true;
      void linkPendingSuccessors();
      if (pendingDisposition) pendingView.scheduleRefresh();
      decline.startupRetry();
      publishPendingInvitations();
      // Every listed group was synced (so is attached) before `start`; the service still gates its session-start hooks on
      // the held-but-unattached groups. Outside the library frame, on the client queue.
      enqueue(() => linkAdmission.onSessionStart());
    },
    create: createGroup,
    invite: inviteMember,
    /**
     * Recreates a deprecated group the account is an eligible recreator of (AC-REC-1..5, 9): a new group, the link
     * persisted, then invitations. Lease holder only; refuses a live, unknown or not-eligible source with
     * `RecreateRefusedError`. `anyway` creates a new group even when the source is already linked.
     */
    recreate: recreateFrom,
    async accept(id: string) {
      assertLease();
      const group = await actions.accept(id, () => { assertLease(); return true; });
      await syncOverlay(group);
      return group;
    },
    async decline(id: string) { assertLease(); await actions.decline(id); },
    async leave(id: string) { await refuseDeprecated(id); return leaver.leave(id); },
    /** Local-only deletion of a deprecated group (AC-VIEW-4); lease holder only (AC-VIEW-7). Publishes nothing. */
    async deleteDeprecated(id: string) {
      try {
        await deleteDeprecatedGroup({
          groupId: id, assertLease, loadRow: (groupId) => loadGroup(groupId, pubkey),
          hasLiveHandle: async (groupId) => !!(await getGroup(groupId)),
          purge: (groupId, precondition) => purger.purgeLocalGroup(groupId, {
            precondition,
            removeOverlay: (id) => deleteDeprecatedOverlay(id, pubkey, assertLease),
          }),
        });
      } catch (error) {
        if (error instanceof DeprecatedDeleteRefusedError) {
          // A refusal means the group is live again (or gone): a revival that `syncListed` skipped while this delete was
          // purging is retried here, and the list is refreshed.
          try {
            const group = await getGroup(id);
            if (group) await syncOverlay(group);
          } catch (retryError) { report(retryError); }
          if (!disposed && handle.leaseHeld()) deps.onGroupsChanged();
        }
        throw error;
      }
    },
    async removeMember(id: string, account: string) {
      await refuseDeprecated(id);
      const group = await requiredGroup(id);
      const marker = await markers.get(id, account).catch((error) => { report(error); return undefined; });
      await removeMember(queue, group, account, scheduleOverlay);
      await purgeRemovedMember(group, account, marker?.inviteeRef);
    },
    async rename(id: string, name: string) { await refuseDeprecated(id); await renameGroup(queue, await requiredGroup(id), name, scheduleOverlay); },
    async grantAdmin(id: string, account: string) { await refuseDeprecated(id); await grantAdmin(queue, await requiredGroup(id), account, scheduleOverlay); },
    async cancelInvitation(id: string, invitation: PendingInviteSelection & { account: string }) {
      await refuseDeprecated(id);
      const group = await requiredGroup(id);
      const removed = await cancelInvitation(queue, group, invitation, markers, scheduleOverlay, async (marker) => {
        if (!marker.operationId || !marker.operationRef || !marker.candidateId) return false;
        const issuance = await client.invitations.currentIssuance({ groupId: id, operationId: marker.operationId, inviteeRef: marker.inviteeRef });
        assertLease();
        return issuance.status === 'current' && !issuance.lastKnown &&
          issuance.occupancy === 'occupying' && issuance.candidateId === marker.candidateId;
      });
      if (removed) await purgeRemovedMember(group, invitation.account);
      return removed;
    },
    async sendJoinRequest(params: Parameters<typeof joinSender.send>[0]) { assertLease(); return joinSender.send(params); },
    /** Link creation (AC-KEY-1..4, AC-CHAN-4): the session action behind the invite dialog; resolves with the URL, replicates to the other admins. */
    async createLink(input: CreateLinkInput) { assertLease(); return linkAdmission.createLink(input); },
    /** Link deletion (AC-KEY-5, AC-ADM-7): local removal, then `link-deleted` and the NIP-09 deletion. */
    async deleteLink(input: DeleteLinkInput) { assertLease(); return linkAdmission.deleteLink(input); },
    /** The service later stories register their hooks with (S3 link-key subscriptions, S5 handover and sync). */
    linkAdmission,
    /** S5: handover, sync triggers, request forwarding and the own-demotion drop (`idle()` settles launched sends; tests). */
    handoverSync,
    /** S3 receive path: `start` / `stop` / `stopAll` for S5 (handover and sync). */
    linkKeyReceive,
    async approveJoinRequest(request: PendingJoinRequest) { await refuseDeprecated(request.groupId); return approval.approve(request); },
    async denyJoinRequest(request: PendingJoinRequest) { assertLease(); await outcomes.denyRequest(request); },
    /** Seam for S5's handover builder (N-S4): only approval tombstones for which this is true may be handed over. */
    isSettledApproval: (groupId: string, nonce: string, requester: string, addObserved?: boolean) => outcomes.isSettledApproval(groupId, nonce, requester, addObserved),
    /** The pending requests the UI shows: the stored rows of the group without those an approval tombstone hides (AC-ADM-3). */
    async visiblePendingRequests(groupId: string) { return outcomes.filterVisible(await loadPendingJoinRequests(pubkey, groupId)); },
    async dispose() {
      if (disposed) return;
      disposed = true;
      contexts.stopExpiry();
      offContexts();
      offPending();
      contextBinding.dispose();
      autoAccept.dispose();
      decline.dispose();
      leaver.dispose();
      pendingView.dispose();
      outcomes.dispose();
      linkExpiry.dispose();
      relayRecovery.abort();
      handoverSync.dispose();
      await linkKeyReceive.dispose();
      await linkAdmission.dispose();
      live.clear();
      liveAdmins.clear();
      liveRosters.clear();
      fenced.clear();
      synced.clear();
      await Promise.allSettled(writes);
    },
  };
}
