import type { GroupAvailability, GroupNotification, MarmotGroup, PendingInvitation } from '@941design/marmot';
import type { Group } from '@/src/types';
import type { AccountClientHandle } from './client/createClient';
import type { ClientTransport } from './client/transport';
import { INBOX_CALLBACK, type ClientCallbackScope } from './client';
import { createGroupOpQueue, type GroupRumorSender } from './send';
import { createLocalGroupPurger, createGroupLeaver, createGroupRemovalHandlers, createDisbandMarker, removeMember, renameGroup, grantAdmin, cancelInvitation, recreateGroup, isInviteCommitted, RecreateRefusedError, linkSuccessors } from './membership';
import { createPendingInvitationView, createDenyLayer, createTrustedSponsorPredicate, createInviteContextStore, bindInviteContextToPendingView, createInviteContextHandler, createInvitationActions, withInviteContextCleanup, createKeyPackageLookup, createKeyPackageInviter, createMarkerRecordingInviter, createAdmissionDecline, createInviteContextSender, createContextSendingInviter, createAutoAccept, isCurrentKeyPackageEvent } from './invitations';
import { createGroupNotificationRouter } from './handlers/groupRumorDispatch';
import { createIdbInviteContextPort } from './inviteContextIdbPort';
import { loadBlockedPeers } from '../blockedPeers';
import { isActiveView } from '../activeViewStore';
import { isKnownPeer } from '../knownPeers';
import { loadGroup, loadAllGroups, saveGroup, updateRecreationFields, linkSuccessorStored, withoutPreserved, isDeprecated, reviveStoredGroup, reviveStoredGroupIfDeprecated, deleteGroup, hasOtherGroupOwner, clearMemberProfiles, mergeMemberProfile, deleteMemberProfile } from './groupStorage';
import { clearMessages } from './chatPersistence';
import { clearMessageEditsStateForThread } from '../messageEdits/api';
import { clearReactionsForGroup, purgeHeldReactionsForGroup } from '../reactions/api';
import { clearPollData, releasePollPurgeMark } from './pollPersistence';
import { clearGroupMedia } from './mediaPersistence';
import { clearProfileRequestMemos } from './profileRequestStorage';
import { clearUnreadGroup, clearJoinRequestGroup, clearInviteExpiries, incrementJoinRequest, decrementJoinRequest } from '../unreadStore';
import { clearPendingJoinRequestsForGroup, deletePendingJoinRequest, type PendingJoinRequest } from './joinRequestStorage';
import { clearInviteLinksForGroup, incrementInviteLinkUsage } from './inviteLinkStorage';
import { clearPendingDirectInvitesForGroup, clearSponsorPendingDirectInvites, createSponsorDeclineMarkerStore } from './pendingDirectInviteStorage';
import { createJoinRequestInboxHandler, joinRequestStorePorts } from './joinRequestHandler';
import { createJoinRequestSender } from './joinRequestSender';
import { GroupDeprecatedError } from './deprecatedGroupGuard';
import { deleteDeprecatedGroup, DeprecatedDeleteRefusedError } from './deprecation';
import { createDeclinePublication } from './invitations/declinePublication';
import type { PendingInviteSelection } from './membership/cancelInvitation';
import { createJoinRequestApproval } from './joinRequestApproval';
import {
  associateOutboundJoinRequestGroup,
  saveOutboundJoinRequest,
  loadUnexpiredOutboundJoinRequestsForAdmin,
  loadBoundOutboundJoinRequests,
  claimOutboundJoinRequest,
  releaseOutboundJoinRequestClaim,
  consumeOutboundJoinRequestClaim,
  type OutboundJoinRequestRecord,
} from './outboundJoinRequests';

export interface GroupSessionMembershipDeps {
  handle: AccountClientHandle;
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
}

/** Compose once per account generation, before inbox handlers are registered. */
export function createGroupSessionMembership(deps: GroupSessionMembershipDeps) {
  const { handle, sender } = deps;
  const { client, pubkey } = handle;
  const baseQueue = createGroupOpQueue();
  const live = new Map<string, MarmotGroup>();
  const liveAdmins = new Map<string, string>();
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
  const saveLiveOverlay = guarded((row: Group) => saveGroup(row, assertLease, { live: true }));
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
    clearUnread: guarded((id: string) => { clearUnreadGroup(id); clearJoinRequestGroup(id); }),
    clearPendingJoinRequests: guarded(clearPendingJoinRequestsForGroup), clearInviteLinks: guarded(clearInviteLinksForGroup),
    clearInviteExpiries: guarded(clearInviteExpiries), clearPendingDirectInvites: guarded((id: string) => clearPendingDirectInvitesForGroup(id, pubkey)),
    clearSponsorDirectInvites: guarded((id: string) => clearSponsorPendingDirectInvites(pubkey, id)),
    clearInviteContexts: guarded((id: string) => contexts.discard({ groupId: id })),
    removeOverlay: guarded((id: string) => deleteGroup(id, pubkey)),
    markUnloadable: async (id) => {
      const group = await loadGroup(id, pubkey);
      if (group) await saveOverlay(withoutPreserved({ ...group, accountPubkey: pubkey, unloadable: true }));
    },
    onPurged: (id) => { if (!disposed && handle.leaseHeld()) { live.delete(id); liveAdmins.delete(id); fenced.delete(id); synced.delete(id); hidden.delete(id); joined.delete(id); deps.onJoinRequestsChanged(id); deps.onGroupsChanged(); } },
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
    if (result.status !== 'joined' || result.groupId !== group.id) throw new Error('Invitation did not join the group');
    return group;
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
  const lookup = createKeyPackageLookup({ transport: deps.transport, defaultRelays: deps.defaultRelays });
  // A key package of a format the library cannot use (the pre-adoption build's kind-30443) is never offered to group.invite.
  const baseInviter = createKeyPackageInviter({ lookup, queue, isUsableCandidate: isCurrentKeyPackageEvent });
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
      loadBound: loadBoundOutboundJoinRequests,
      claim: guarded(claimOutboundJoinRequest),
      associateGroup: guarded(associateOutboundJoinRequestGroup),
      releaseClaim: guarded(releaseOutboundJoinRequestClaim),
      consume: guarded(consumeOutboundJoinRequestClaim),
    },
    groupNameOf: (invitation) => contexts.snapshot().find((c) => c.groupId === invitation.groupId && c.sender === invitation.sponsorAccount.toLowerCase() && c.matched)?.name, onError: report });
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
  /** The recreation link a new group's FIRST overlay write carries (a retry then finds the linked row). */
  type RecreationLink = { sourceId: string; waiting: readonly string[]; members: readonly string[] };
  const syncOverlayNow = async (group: MarmotGroup, refresh?: OverlayRefresh, link?: RecreationLink): Promise<Group> => {
    assertLease();
    const id = group.id;
    let previous = await loadGroup(id, pubkey);
    const firstWrite = !previous;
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
    if (link && !previous) { owned.recreatedFrom = link.sourceId; owned.waitingMemberPubkeys = [...link.waiting]; owned.recreatedFromMembers = [...link.members]; }
    const admins = JSON.stringify(adminList);
    let rowChanged = revived || JSON.stringify(owned) !== JSON.stringify(previous && withoutPreserved(previous, ['adminPubkeys']));
    let stored = previous!;
    if (rowChanged) {
      const keep = [...(adminList.length ? ['adminPubkeys' as const] : []), ...(link && !previous ? ['recreatedFrom' as const, 'waitingMemberPubkeys' as const, 'recreatedFromMembers' as const] : [])];
      stored = await saveLiveOverlay(withoutPreserved(owned, keep));
    } else if (await reviveIfDeprecatedOverlay(id)) {
      // Nothing of the content changed, but a claim landed since the read: the stored row was deprecated and is live now.
      stored = (await loadGroup(id, pubkey)) ?? stored;
      rowChanged = true;
    }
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
      live.set(id, group);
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
    saveOutbound: guarded(async (record: OutboundJoinRequestRecord) => {
      if (!await saveOutboundJoinRequest({ ...record, accountPubkey: pubkey })) {
        throw new Error('Delivered join request could not be saved for automatic acceptance');
      }
      // An approval and its context can arrive while the request record is saving.
      autoAccept.evaluate();
    }),
    onError: report,
  });
  const consumeRequest = async (request: PendingJoinRequest) => { await guarded(deletePendingJoinRequest)(request.eventId); assertLease(); decrementJoinRequest(request.groupId); deps.onJoinRequestsChanged(request.groupId); };
  const approval = createJoinRequestApproval({ inviter: { inviteByPubkey: async (group, account, options) => { const full = await getGroup(group.id); if (!full) throw new Error('Group missing'); return inviter.inviteByPubkey(full, account, { ...options, viaJoinRequest: true }); } }, getGroup, enqueue, consumeRequest, onApproved: async (request) => {
    await guarded(incrementInviteLinkUsage)(request.nonce);
    if (request.nickname) await guarded(mergeMemberProfile)(request.groupId, { pubkeyHex: request.pubkeyHex, nickname: request.nickname, avatar: null, updatedAt: new Date(0).toISOString(), provisional: true });
    assertLease();
    deps.onGroupsChanged();
  }, onError: report });
  const inboxHandlers = {
    joinRequest: createJoinRequestInboxHandler({
      denyLayer,
      ...joinRequestStorePorts,
      requests: { ...joinRequestStorePorts.requests, save: guarded(joinRequestStorePorts.requests.save), remove: guarded(joinRequestStorePorts.requests.remove) },
      seen: { ...joinRequestStorePorts.seen, add: guarded(joinRequestStorePorts.seen.add) },
      memberPubkeys: (id) => { try { return live.get(id)?.members() ?? []; } catch { return []; } },
      now: Date.now,
      onReceived: (request) => {
        if (disposed || !handle.leaseHeld()) return;
        if (!isActiveView('group', request.groupId) && !deps.isGroupDeprecated?.(request.groupId)) incrementJoinRequest(request.groupId);
        deps.onJoinRequestsChanged(request.groupId);
      },
      onError: report,
    }),
    inviteContext: createInviteContextHandler({ store: contexts, denyLayer, onError: report }),
  };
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
  const createGroup = async (name: string, options?: Parameters<typeof client.groups.create>[1], link?: RecreationLink) => {
    assertLease();
    const group = await client.groups.create(name, { accountDevices: true, ...options });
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
    purger, pendingView, contexts, inboxHandlers, hiddenGroups: hidden,
    onInboxDisposition: (event: { readonly kind: string }) => { if (!started) { pendingDisposition = true; return; } pendingView.onInboxDisposition(event); autoAccept.onInboxDisposition(event); },
    onWelcomeRecorded: decline.onWelcomeRecorded,
    onDeclineCandidate: decline.onDeclineCandidate,
    onCleanupDisposition: decline.onCleanupDisposition,
    onDeclinePublication: decline.onPublication,
    onGroupRemoved: removal.onGroupRemoved,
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
          purge: (groupId, precondition) => purger.purgeLocalGroup(groupId, { precondition }),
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
    async approveJoinRequest(request: PendingJoinRequest) { await refuseDeprecated(request.groupId); return approval.approve(request); },
    async denyJoinRequest(request: PendingJoinRequest) { assertLease(); await consumeRequest(request); },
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
      live.clear();
      liveAdmins.clear();
      fenced.clear();
      synced.clear();
      await Promise.allSettled(writes);
    },
  };
}
