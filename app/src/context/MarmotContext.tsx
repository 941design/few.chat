import { mirroredThread } from '@/src/lib/marmot/mirroredThread';
import { markAsRead, recomputeUnread } from '@/src/lib/unreadStore';
import { invalidatePrefetchedMessages, subscribeGroupCommits } from '@/src/lib/marmot/chatPersistence';
import type { ExecuteText } from '@/src/lib/marmot/send/tabText';
import { performGroupSendMessage } from '@/src/lib/marmot/send/groupText';
import { subscribeOwnRowStatus } from '@/src/lib/pendingOwnSends';
import { connectGroupTabs, holdGroupSession, mirrorGroups, trackedActions, type GroupTabs } from '@/src/lib/marmot/groupTabs';
import { GROUP_DEVICE_RECOVERY_ENABLED } from '@/src/config/features';
import { markMessagingStartup } from '@/src/lib/messagingStartup';
import { beginRecovery, requestRecovery, approveRecovery, type RecoveryChallenge } from '@/src/lib/marmot/deviceRecovery';
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react';
import { useToast } from '@chakra-ui/react';
import type { MarmotGroup, PendingInvitation } from '@941design/marmot';
import type { WritableStores } from '@941design/marmot/storage';
import { groupSessionWipeCheckpoint, isStoredWipeAccount, resumeApplicationWipe, wipeApplicationGroups } from '@/src/lib/marmot/groupSessionWipeCheckpoint';
import { startInviteExpirySweep } from '@/src/lib/marmot/inviteExpirySweep';
import { clearAllGroupData } from '@/src/lib/marmot/groupSessionStores';
import { deprecatedGroupPeers, rosterPeers, selectDmMembership } from '@/src/lib/walledGarden';
import { useNostrIdentity } from './NostrIdentityContext';
import { useProfile } from './ProfileContext';
import { useCopy } from './LanguageContext';
import { type Group, type UserProfile } from '@/src/types';
import {
  bootstrapAccountClient, createStoreWipeGuard, inboxRelayList, createPublishedBuildGuard, reconcileOverlayGroups, openAccountStores,
  rebuildAccountForRelays, startAccountLifecycle, type AccountClient, type AccountClientHandle, type AccountLifecycle, type BootstrapInput, type LeaseState,
} from '@/src/lib/marmot/client';
import { isInviteUndelivered, readLiveMembers } from '@/src/lib/marmot/membership';
import { buildInvitationCardViewModels } from '@/src/lib/marmot/invitations';
import { recoverBrowserDmSends } from '@/src/lib/dmSendRecoveryRuntime';
import { createGroupSessionHistory } from '@/src/lib/marmot/groupSessionHistory';
import { createGroupSessionMembership } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupProfileActions } from '@/src/lib/marmot/groupSessionProfile';
import { isDeclinePublicationRef } from '@/src/lib/marmot/publicationRefs';
import { createGroupImageService, type GroupImageService } from '@/src/lib/media/imageMessage';
import { blossomMediaPorts } from '@/src/lib/media/blossomClient';
import { groupMediaCachePort } from '@/src/lib/marmot/mediaPersistence';
import { activeEventSignerOverride, createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { activeGroups as selectActiveGroups } from '@/src/lib/marmot/deprecatedRow';
import { bareRowBelongsTo, isDeprecated, loadAllGroups, loadGroup, loadMemberProfiles } from '@/src/lib/marmot/groupStorage';
import { createRecreationJournal } from '@/src/lib/marmot/membership/recreationJournal';
import { readLegacyAdmins } from '@/src/lib/marmot/legacy';
import { accountOwnerOf, retireDeprecatedCounters, claimLegacyOnce, claimOwnerOf, claimPortOf, claimThenReconcile, createIncompatibleWipePlan, deprecateAccountRows, listOwnerOf, listStoredGroupsWithoutClient } from '@/src/lib/marmot/deprecation';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { type JoinRequestSender } from '@/src/lib/marmot/joinRequestSender';
import type { CreateLinkInput, DeleteLinkInput } from '@/src/lib/marmot/linkAdmission/linkAdmissionService';
import { getPendingDirectInviteMarker } from '@/src/lib/marmot/pendingDirectInviteStorage';
import type { PendingInviteSelection } from '@/src/lib/marmot/membership/cancelInvitation';
import type { GroupRumorSender } from '@/src/lib/marmot/send';
import { getActiveGroupId } from '@/src/lib/activeViewStore';
import { isInformativeAnnouncementContent } from '@/src/lib/marmot/announcementFamily';
import { getEffectiveRelays, groupRecoverySettings } from '@/src/lib/relay';
import { getDeviceResetGeneration, resetAllData } from '@/src/lib/storage';
import { npubToPubkeyHex } from '@/src/lib/nostrKeys';
import { loadKnownPeers, markKnownPeersMigrationComplete, rememberKnownPeers } from '@/src/lib/knownPeers';
import { MAINTAINER_PUBKEYS_HEX } from '@/src/config/maintainer';
import { purgeStrangerContacts } from '@/src/lib/contacts';
import { purgeStrangerDmThreads } from '@/src/lib/marmot/chatPersistence';
import { sendGroupNotice as publishGroupNotice } from '@/src/lib/marmot/sendGroupNotice';
import { disposeSessionParts } from '@/src/lib/marmot/sessionDispose';
import { purgeStrangerDmReactions, refreshReactionsFromStorage } from '@/src/lib/reactions/api';
import { initInviteExpiries, initJoinRequestCounts, initUnreadCounts, purgeStrangerDmCounters, resetJoinRequestCounts, scopeInviteExpiriesToOwner } from '@/src/lib/unreadStore';
import { fetchPublishedBuildId } from '@/src/lib/publishedBuild';
import { subscribeStoreChanged } from '@/src/lib/crossTab';
import { applyStoreChanged } from '@/src/lib/crossTabReceiver';

export type InvitationView = PendingInvitation & { displayName?: string };
export type GroupActionResult = { ok: boolean; error?: string; changed?: boolean; reason?: string; undelivered?: boolean };

/** Result of recreating a deprecated group: the new group and how many members were invited vs wait for an update. */
export type RecreateGroupOutcome = { ok: true; groupId: string; invited: number; waiting: number; undelivered: number } | { ok: false; error?: string };

type Session = {
  handle: AccountClientHandle;
  listedGroupIds: string[];
  inbound: ReturnType<typeof createGroupSessionHistory>;
  membership: ReturnType<typeof createGroupSessionMembership>;
  profile: ReturnType<typeof createGroupProfileActions>;
  images: GroupImageService;
};

type RelayChange = {
  pubkey: string;
  previous: AccountClient | null;
  previousRelays: string[];
  targetRelays: string[];
  promise: Promise<void>;
  complete(error?: unknown): void;
};
type RelayChangeRetry = Pick<RelayChange, 'pubkey' | 'previousRelays' | 'targetRelays'> & { inboxOnly: boolean };
type ExplicitWipe = {
  owner: string;
  run(stores: WritableStores): Promise<void>;
  completed: boolean;
  failure?: { error: unknown };
};

type UnavailableReason = Extract<LeaseState, { reason: string }>['reason'];

/** The group ids with a pending invitation in the session's library (the one rule for keeping held invite contexts). */
const pendingGroupIdsOf = (session: Session) => async () =>
  new Set((await session.handle.client.invitations.pending()).map((invitation) => invitation.groupId));

interface MarmotContextValue {
  /**
   * The account that owns the stored group rows: the live session's account, else the overlay owner the list is read
   * under. In a signer mode this is the signer's account, not the device identity key.
   */
  accountPubkey: string | null;
  ready: boolean;
  waitingForLease: boolean;
  verifyGroupView?: NonNullable<GroupTabs>['verifyView'];
  reportGroupRead?: NonNullable<GroupTabs>['reportRead'];
  sendTabText?: NonNullable<GroupTabs>['sendText'];
  requestGroupTransfer?: () => void;
  unsupported: boolean;
  unavailableReason: UnavailableReason | null;
  whenReady(): Promise<void>;
  whenDmGroupsReady(): Promise<void>;
  getDmGroups(): readonly Pick<Group, 'memberPubkeys'>[];
  groups: Group[];
  /** `groups` without the deprecated (read-only) ones: the list every live feature consumes. */
  activeGroups: Group[];
  pendingInvitations: InvitationView[];
  createGroup(name: string): Promise<Group | null>;
  inviteByNpub(groupId: string, npub: string): Promise<GroupActionResult>;
  /** Recreates a deprecated group (AC-REC-1..5, 9); `anyway` creates a new group although one is already linked. Lease holder only. */
  recreateGroup(sourceGroupId: string, options?: { anyway?: boolean }): Promise<RecreateGroupOutcome>;
  leaveGroup(groupId: string): Promise<'accepted' | 'blocked' | 'failed'>;
  publishProfileUpdate(profile?: UserProfile): Promise<boolean>;
  getMemberProfiles: typeof loadMemberProfiles;
  getGroup(groupId: string): Promise<MarmotGroup | null>;
  getLiveMemberPubkeys(groupId: string): Promise<string[] | undefined>;
  sendGroupNotice(groupId: string, content: string): Promise<void>;
  groupSender: GroupRumorSender | null;
  groupImages: GroupImageService | null;
  /** Sync view of the overlay: whether the group is a deprecated (read-only) group of the signed-in account. */
  isGroupDeprecated(groupId: string): boolean;
  /** Local-only deletion of a deprecated group (AC-VIEW-4); refuses without the lease (AC-VIEW-7). */
  deleteDeprecatedGroup(groupId: string): Promise<'deleted' | 'failed'>;
  profileVersion: number;
  chatVersion: number;
  groupDataVersion: number;
  pollVersion: number;
  reactionsVersion: number;
  pendingRequests: Record<string, PendingJoinRequest[]>;
  loadPendingRequestsForGroup(groupId: string): Promise<void>;
  approveJoinRequest(request: PendingJoinRequest): Promise<GroupActionResult>;
  denyJoinRequest(request: PendingJoinRequest): Promise<void>;
  sendJoinRequest: JoinRequestSender['send'];
  /**
   * Creates one invite link through the session action (link-key 10050 acknowledged, record stored, URL, then `link-created` to
   * the other admins). Resolves with the URL only: the link record and its private key never reach the UI. Rejects without a writable session.
   */
  createInviteLink(input: CreateLinkInput): Promise<{ url: string }>;
  /** Deletes one invite link through the session action (local removal, `link-deleted`, NIP-09 deletion of the link 10050). */
  removeInviteLink(input: DeleteLinkInput): Promise<{ deletionPublished: boolean }>;
  getPendingDirectInvites(groupId: string, members: readonly string[]): Promise<Map<string, PendingInviteSelection>>;
  cancelPendingInvitation(groupId: string, pubkey: string, selection: PendingInviteSelection): Promise<GroupActionResult>;
  removeMember(groupId: string, pubkey: string): Promise<GroupActionResult>;
  requestProfilesIfStale(groupId: string): Promise<void>;
  acceptPendingInvitation(id: string): Promise<void>;
  declinePendingInvitation(id: string): Promise<void>;
  beginRecovery(groupId: string, member: string): Promise<RecoveryChallenge>;
  requestRecovery(code: string): Promise<string>;
  approveRecovery(challenge: RecoveryChallenge, response: string): ReturnType<typeof approveRecovery>;
  grantAdmin(groupId: string, pubkey: string): Promise<GroupActionResult>;
  renameGroup(groupId: string, name: string): Promise<GroupActionResult>;
  rebuildForRelays(relays: string[]): Promise<void>;
  wipeLocalGroups(assertPageCurrent: () => void): Promise<void>;
  knownPeersRevision: number;
  notifyKnownPeersChanged(): void;
  blockedPeersRevision: number;
  notifyBlockedPeersChanged(): void;
  contactsRevision: number;
  notifyContactsChanged(): void;
}

function readiness() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

/**
 * The page's one incompatible-wipe guard (at most one wipe per page load, AC-DEP-10). Its build guard compares
 * the published build id with this bundle's (AC-VER-2); non-production builds skip the check.
 */
const pageWipeGuard = createStoreWipeGuard({
  buildGuard: createPublishedBuildGuard({
    production: process.env.NODE_ENV === 'production',
    bundledBuildId: process.env.NEXT_PUBLIC_BUILD_VERSION ?? '',
    fetchPublishedBuildId: (signal) => fetchPublishedBuildId({ signal }),
  }),
});

// Global watchers and navigation do not consume per-message, reaction, poll
// or profile revisions. Keep their provider stable during those updates.
type SessionSignals = Pick<MarmotContextValue,
  'activeGroups' | 'groups' | 'ready' | 'pendingInvitations' | 'knownPeersRevision' |
  'blockedPeersRevision' | 'notifyContactsChanged' | 'getDmGroups' | 'whenDmGroupsReady' |
  'getLiveMemberPubkeys' | 'sendGroupNotice'>;
const SessionSignalsContext = createContext<SessionSignals | null>(null);

export function useSessionSignals(): SessionSignals {
  const signals = useContext(SessionSignalsContext);
  if (!signals) throw new Error('Missing MarmotProvider');
  return signals;
}

const MarmotContext = createContext<MarmotContextValue | null>(null);
const notReady = () => new Error('Groups are not ready');
const unavailable = async (): Promise<never> => { throw notReady(); };
const failed = async (): Promise<GroupActionResult> => ({ ok: false, error: 'not_ready' });
const ignore = () => {};
const ignoreAsync = async () => {};
const errorOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function useVersion() {
  const [version, setVersion] = useState(0);
  return [version, useCallback(() => setVersion((n) => n + 1), [])] as const;
}

export function MarmotProvider({ children }: { children: ReactNode }) {
  const { pubkeyHex, privateKeyHex, signerMode, signerAccountPubkey, signerAvailable, hydrated } = useNostrIdentity();
  const { profile } = useProfile();
  const toast = useToast();
  const copy = useCopy();
  const ui = useRef({ profile, copy, toast });
  ui.current = { profile, copy, toast };

  const [groups, setGroups] = useState<Group[]>([]);
  const activeGroups = useMemo(() => selectActiveGroups(groups), [groups]);
  const [pendingInvitations, setPendingInvitations] = useState<InvitationView[]>([]);
  const [pendingRequests, setPendingRequests] = useState<Record<string, PendingJoinRequest[]>>({});
  const [status, setStatus] = useState<LeaseState['state'] | 'loading'>('loading');
  const [unavailableReason, setUnavailableReason] = useState<UnavailableReason | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profileVersion, bumpProfiles] = useVersion();
  const [chatVersion, bumpChat] = useVersion();
  const [groupDataVersion, bumpGroups] = useVersion();
  const [pollVersion, bumpPolls] = useVersion();
  const [reactionsVersion, bumpReactions] = useVersion();
  const [knownPeersRevision, notifyKnownPeersChanged] = useVersion();
  const [blockedPeersRevision, notifyBlockedPeersChanged] = useVersion();
  const [contactsRevision, notifyContactsChanged] = useVersion();

  const current = useRef<Session | null>(null);
  const claimLegacy = useCallback((owner: string) => claimLegacyOnce(owner, () => {
    const running = current.current;
    return running && running.handle.pubkey.toLowerCase() === owner.toLowerCase() ? claimPortOf(running, pendingGroupIdsOf(running)) : undefined;
  }, { readLegacyAdmins }), []);
  const dmOverlay = useRef<readonly Group[]>([]);
  /**
   * Ids of the signed-in account's deprecated rows, refreshed with every overlay read (the sync guard view).
   * It starts empty on each lifecycle run until the first overlay read lands, so the chat/poll/sender guards that
   * read it are belt-and-braces: a deprecated group has no library handle (no live group to send into), and the
   * authority is the storage-reading guards of the session membership actions (`refuseDeprecated`).
   */
  const deprecatedIds = useRef<ReadonlySet<string>>(new Set());
  const noteDeprecated = useCallback((rows: readonly Group[]) => {
    deprecatedIds.current = retireDeprecatedCounters(rows, deprecatedIds.current);
  }, []);
  const isGroupDeprecated = useCallback((groupId: string) => deprecatedIds.current.has(groupId), []);
  const dmGate = useRef<ReturnType<typeof readiness> | null>(null);
  dmGate.current ??= readiness();
  const account = useRef<AccountClient | null>(null);
  const resolvedAccount = useRef<string | null>(null);
  // The same resolved account as state, so the account exposed to the UI follows the rule the overlay reads use.
  const [resolvedAccountState, setResolvedAccountState] = useState<string | null>(null);
  const closing = useRef(Promise.resolve());
  const tabs = useRef<GroupTabs>(null);
  const activeLifecycle = useRef<AccountLifecycle | null>(null);
  const wipeIdentityKey = `${signerMode}:${pubkeyHex ?? ''}:${signerAccountPubkey ?? ''}`;
  const wipeIdentity = useRef(wipeIdentityKey);
  wipeIdentity.current = wipeIdentityKey;
  const [deviceResetGeneration] = useState(getDeviceResetGeneration);
  const [lifecycleRevision, restartLifecycle] = useVersion();
  const explicitWipe = useRef<ExplicitWipe | null>(null);
  /** Re-reads the overlay of the running lifecycle effect (set by it, called when a claim finishes). */
  const overlayRefresh = useRef<(() => void) | null>(null);
  const gate = useRef<ReturnType<typeof readiness> | null>(null);
  gate.current ??= readiness();
  const [relays, setRelays] = useState<string[] | null>(null);
  const relayChange = useRef<RelayChange | null>(null);
  const retryRelayChange = useRef<RelayChangeRetry | null>(null);
  const effectiveRelays = useRef<string[]>([]);

  const whenReady = useCallback(() => gate.current!.promise, []);
  const whenDmGroupsReady = useCallback(() => dmGate.current!.promise, []);
  const getDmGroups = useCallback(() => {
    const session = current.current;
    if (session?.handle.leaseHeld()) return selectDmMembership([], session.membership.listLiveGroups(), true);
    return dmOverlay.current;
  }, []);

  // Claiming legacy rows needs no client: it runs whether the bootstrap ends held, waiting or unsupported (AC-DEP-11).
  // Only a verified account claims (see claimOwnerOf); a deferred one claims when its client resolves it.
  useEffect(() => {
    if (!hydrated) return;
    const owner = claimOwnerOf({ signerMode, pubkeyHex, signerAccountPubkey, signerAvailable });
    if (!owner) return;
    let active = true;
    void claimLegacy(owner)
      .catch((error) => console.warn('[marmot] legacy group claim failed', error))
      .then(() => { if (active) overlayRefresh.current?.(); });
    return () => { active = false; };
  }, [hydrated, signerMode, pubkeyHex, signerAccountPubkey, signerAvailable, deviceResetGeneration]);

  useEffect(() => {
    let live = true;
    const prior = closing.current;
    const changes = relayChange.current;
    let resolvedPubkey = signerMode === 'local' ? pubkeyHex : null;
    resolvedAccount.current = resolvedPubkey;
    setResolvedAccountState(resolvedPubkey ?? null);
    const ownGate = readiness();
    const ownDmGate = readiness();
    dmGate.current?.resolve();
    dmGate.current = ownDmGate;
    dmOverlay.current = [];
    deprecatedIds.current = new Set();
    resetJoinRequestCounts();
    scopeInviteExpiriesToOwner(null, []);
    let leaseSettled = false;
    gate.current?.resolve();
    gate.current = ownGate;
    setStatus('loading');
    setUnavailableReason(null);
    setSession(null);
    setGroups([]);
    setPendingInvitations([]);
    setPendingRequests({});
    // The overlay owner before a client resolved it (and when none ever does).
    const listOwner = listOwnerOf({ signerMode, pubkeyHex, signerAccountPubkey, signerAvailable });
    const claimOwner = claimOwnerOf({ signerMode, pubkeyHex, signerAccountPubkey, signerAvailable });
    // Lists the account's stored groups (deprecated ones included) while no client runs; returns its cleanup.
    const listWithoutClient = () => listStoredGroupsWithoutClient({
      owner: listOwner, claimOwner, claim: claimLegacy, refreshSlot: overlayRefresh,
      publish: (own, active) => { dmOverlay.current = active; noteDeprecated(own); setGroups(own); },
    });
    const noClientCleanup = (stopListing: () => void) => () => { live = false; stopListing(); };
    if (!hydrated || !pubkeyHex || !signerAvailable) {
      let stopListing = () => {};
      if (hydrated) {
        stopListing = listWithoutClient();
        if (signerMode === 'nip07' && !window.nostr?.nip44) {
          setStatus('unsupported');
          setUnavailableReason('nip44');
        } else if (pubkeyHex && !signerAvailable) {
          setStatus('unsupported');
          setUnavailableReason('startup');
        }
        ownGate.resolve();
        ownDmGate.resolve();
        changes?.complete(new Error('Group relay update requires a signer'));
      }
      return noClientCleanup(stopListing);
    }

    const eventSigner = signerMode === 'local'
      ? privateKeyHex && createPrivateKeySigner(privateKeyHex)
      : activeEventSignerOverride.current;
    if (!eventSigner) {
      const stopListing = listWithoutClient();
      ownGate.resolve();
      ownDmGate.resolve();
      changes?.complete(new Error('Group relay update requires a signer'));
      setStatus('unsupported');
      setUnavailableReason('startup');
      return noClientCleanup(stopListing);
    }

    const defaults = relays ?? getEffectiveRelays();
    effectiveRelays.current = defaults;
    let latestOverlayRead = 0;
    let publishedSession: Session | null = null;
    async function reloadOverlay(source?: Session) {
      const owner = accountOwnerOf({ session: source?.handle.pubkey, resolved: resolvedPubkey, listOwner });
      if (!owner) return;
      const seq = ++latestOverlayRead;
      let overlay: Group[];
      try {
        overlay = (await loadAllGroups()).filter((group) => group.accountPubkey?.toLowerCase() === owner);
      } catch (error) {
        if (source && live && seq === latestOverlayRead && current.current === source && !publishedSession) {
          setStatus('unsupported');
          setUnavailableReason('startup');
          ownGate.resolve();
          ownDmGate.resolve();
        }
        throw error;
      }
      if (!live || seq !== latestOverlayRead || (source && current.current !== source)) return;
      const shown = source ? source.membership.visibleGroups(overlay) : overlay;
      // A deprecated group is read-only history: it is listed, but feeds no DM membership and no invite-expiry badge.
      const active = shown.filter((group) => !isDeprecated(group));
      dmOverlay.current = active;
      noteDeprecated(shown);
      setGroups(shown);
      scopeInviteExpiriesToOwner(owner, active.map(({ id }) => id));
      void initInviteExpiries().catch(console.warn);
      if (leaseSettled) ownDmGate.resolve();
      if (source?.handle.leaseHeld()) {
        stopExpiry ??= startInviteExpirySweep({
          belongsToSession: (id) => source.handle.leaseHeld() && current.current === source &&
            source.membership.listLiveGroupIds().includes(id),
        });
        publishedSession = source;
        tabs.current?.changed();
        setStatus('held');
        setSession(source);
        ownGate.resolve();
      }
      bumpGroups();
    }
    const refreshOverlay = () => {
      if (live) void reloadOverlay(current.current ?? undefined).catch(console.warn);
    };
    overlayRefresh.current = refreshOverlay;
    // Read at once (the claim may wait on another tab's lock), then again once the claim moved legacy rows.
    void reloadOverlay().catch(console.warn);
    if (claimOwner) {
      void claimLegacy(claimOwner).catch(console.warn)
        .then(() => { if (live) return reloadOverlay(current.current ?? undefined); }).catch(console.warn);
    }
    const resumeOverlay = () => {
      if (!current.current && document.visibilityState === 'visible') refreshOverlay();
    };
    window.addEventListener('focus', refreshOverlay);
    window.addEventListener('pageshow', resumeOverlay);
    window.document?.addEventListener('visibilitychange', resumeOverlay);

    let assembling: Session | null = null;
    let removeTestHook: (() => void) | undefined;
    let stopExpiry: (() => Promise<void>) | undefined;
    let expiryDrain: Promise<void> | undefined;
    const drainExpiry = () => {
      if (stopExpiry) { expiryDrain = stopExpiry(); stopExpiry = undefined; }
      return expiryDrain ?? Promise.resolve();
    };
    const lifecycle = startAccountLifecycle({
      shouldYield: () => !!publishedSession && !explicitWipe.current && !relayChange.current && !!tabs.current?.shouldYield(),
      isCurrent: () => deviceResetGeneration === getDeviceResetGeneration(),
      async start(input) {
        await prior;
        if (input.signal?.aborted) return { status: 'aborted' };
        if (!changes || relayChange.current !== changes) return bootstrapAccountClient(input);
        const finishChange = (error?: unknown, inboxOnly = false) => {
          if (relayChange.current === changes) {
            relayChange.current = null;
            retryRelayChange.current = error === undefined ? null : {
              pubkey: changes.pubkey, previousRelays: changes.previousRelays, targetRelays: changes.targetRelays, inboxOnly,
            };
          }
          changes.complete(error);
        };
        let result: Awaited<ReturnType<typeof rebuildAccountForRelays>>;
        try {
          result = await rebuildAccountForRelays(changes.previous, input, changes.previousRelays, changes.pubkey);
        } catch (error) {
          if (!input.signal?.aborted) finishChange(error);
          throw error;
        }
        if (result.bootstrap.status === 'ready') {
          const errors = [...result.rotationErrors];
          if (result.inboxRelayListFailure) errors.push(result.inboxRelayListFailure.error);
          if (result.bootstrap.account.ensure.keyPackage === 'failed') errors.push(new Error('Key package ensure failed'));
          finishChange(
            errors.length ? new AggregateError(errors, 'Group relay update was incomplete') : undefined,
            errors.length === 1 && !!result.inboxRelayListFailure && result.rotationErrors.length === 0,
          );
        }
        return result.bootstrap;
      },
      makeInput(signal): BootstrapInput {
        let opened: Session | undefined;
        const available = () => {
          if (!opened) throw new Error('Group session has not opened');
          return opened;
        };
        const membership = () => available().membership;
        return {
          eventSigner,
          signerKind: signerMode,
          relays: defaults,
          groupRecovery: groupRecoverySettings(defaults),
          excludeChat: isInformativeAnnouncementContent,
          signal,
          guardApplicationPublications: true,
          deferLease: () => !!tabs.current?.defer(),
          onAccountResolved(pubkey) {
            if (!live || signal.aborted) return;
            if (changes && relayChange.current === changes && changes.pubkey !== pubkey) {
              changes.complete(new Error('The group relay update belongs to another account'));
              relayChange.current = null;
            }
            if (!tabs.current || resolvedPubkey !== pubkey) {
              tabs.current?.close();
              tabs.current = connectGroupTabs(pubkey, deviceResetGeneration, () => {
                bumpGroups();
                refreshOverlay();
              }, trackedActions<{send: ExecuteText}>({
                async send(intent, bind) {
                  const active = current.current;
                  const { groupId } = intent;
                  const eligible = () => live && !!active && current.current === active && active === publishedSession &&
                    active.handle.pubkey === pubkey && active.handle.leaseHeld() && !explicitWipe.current &&
                    !relayChange.current && !active.membership.isGroupFenced(groupId) &&
                    active.membership.listLiveGroupIds().includes(groupId) && !deprecatedIds.current.has(groupId) &&
                    deviceResetGeneration === getDeviceResetGeneration() && intent.expires > Date.now();
                  if (!active || !eligible()) return 'refused' as const;
                  const group = await active.handle.client.groups.get(groupId);
                  const row = await loadGroup(groupId, pubkey);
                  if (!group || !row || row.accountPubkey !== pubkey || row.createdAt !== intent.createdAt ||
                      row.disbanded || isDeprecated(row) || !eligible() || !group.members().includes(pubkey)) return 'refused' as const;
                  const result = await performGroupSendMessage(intent.content, {
                    group, groupId, pubkey, sender: active.inbound.sender,
                    onPrepared: async prepared => {
                      await bind(prepared);
                      if (!eligible()) throw new Error('Group session changed');
                    },
                  });
                  if (live) bumpChat();
                  const id = result.rumorId;
                  if (!id || result.status !== 'committed') return 'unknown' as const;
                  if (active.inbound.tracker.statusOf(groupId, id) === 'confirmed') return 'confirmed' as const;
                  return new Promise<'confirmed' | 'unknown'>(resolve => {
                    const timer = setTimeout(() => finish('unknown'), 10_000);
                    const finish = (status: 'confirmed' | 'unknown') => {
                      clearTimeout(timer);
                      unsubscribe();
                      resolve(status);
                    };
                    const unsubscribe = subscribeOwnRowStatus(pubkey, groupId, event => {
                      if (event.id === id && event.status === 'confirmed') finish('confirmed');
                    });
                  });
                },
              }).send, id => {
                invalidatePrefetchedMessages(id);
                if (dmOverlay.current.some(group => group.id === id)) bumpChat();
              }, async (id, createdAt, messageId) => {
                const active = current.current;
                if (!active || !active.membership.listLiveGroupIds().includes(id)) return;
                const { messages: displayed, cursor } = await mirroredThread(id);
                const latest = displayed.at(-1);
                if (latest && cursor === messageId && active === current.current && active.handle.leaseHeld() &&
                    dmOverlay.current.some(group => group.id === id && group.createdAt === createdAt)) {
                  markAsRead(id, Math.min(Date.now(), latest.createdAt), cursor);
                  await recomputeUnread(id, pubkey);
                }
              }, (id, createdAt) => {
                const active = current.current;
                const row = dmOverlay.current.find(group => group.id === id && group.createdAt === createdAt);
                return !!active && active === publishedSession && active.handle.leaseHeld() &&
                  !!row && !row.disbanded && !row.unloadable && row.memberPubkeys.includes(pubkey) &&
                  active.membership.listLiveGroupIds().includes(id) && !active.membership.isGroupFenced(id) &&
                  active.membership.visibleGroups([row]).length === 1;
              });
            }
            if (resolvedPubkey === pubkey) return;
            resolvedPubkey = pubkey;
            resolvedAccount.current = pubkey;
            setResolvedAccountState(pubkey);
            void claimLegacy(pubkey).catch(console.warn).then(() => reloadOverlay(current.current ?? undefined)).catch(console.warn);
          },
          inboxRelayList,
          history: {
            async append(entry) {
              if (process.env.NODE_ENV === 'development') {
                const { beforeLiveGroupHistory } = await import('@/src/lib/testHooks/marmotSession');
                await beforeLiveGroupHistory(entry.groupId);
              }
              return available().inbound.history.append(entry);
            },
            list: (groupId) => available().inbound.history.list(groupId),
            async withdraw(groupId, ids) {
              if (process.env.NODE_ENV === 'development') {
                const { beforeLiveGroupHistory } = await import('@/src/lib/testHooks/marmotSession');
                await beforeLiveGroupHistory(groupId);
              }
              return available().inbound.history.withdraw(groupId, ids);
            },
            purge: (groupId) => available().inbound.history.purge(groupId),
            sweep: () => available().inbound.history.sweep(),
            async dispose() {
              if (!opened) return;
              if (current.current === opened) current.current = null;
              const session = opened;
              await disposeSessionParts(drainExpiry, [
                () => session.profile.dispose(),
                () => session.membership.dispose(),
                () => session.inbound.dispose(),
              ]);
            },
          },
          onAccountOpened(handle, transport, attachGroup, onRelayRecovered, groupFactory) {
            const groupOf = (id: string) => {
              if (!handle.leaseHeld() || signal.aborted) return Promise.resolve(undefined);
              return handle.client.groups.get(id);
            };
            const inbound = createGroupSessionHistory({
              pubkey: handle.pubkey, groupOf, leaseHeld: handle.leaseHeld, enqueue: handle.enqueue, getActiveGroupId,
              onLegacyPublications: (report) => console.warn('[marmot] Legacy publication is holding the application queue', report),
              sendOwnProfile: (groupId) => available().profile.sendOwnProfile(groupId),
              isGroupDeprecated,
              onChatChanged: bumpChat, onProfilesChanged: bumpProfiles,
              onReactionsChanged: bumpReactions, onPollsChanged: bumpPolls,
              heldGroupIds: () => available().listedGroupIds,
            });
            const groupProfile = createGroupProfileActions({
              pubkey: handle.pubkey, signer: eventSigner, sender: inbound.sender, groupOf,
              profile: () => ui.current.profile,
              writable: () => handle.leaseHeld() && !signal.aborted,
              isFenced: (id) => opened?.membership.isGroupFenced(id) ?? false,
            });
            const groupMembership = createGroupSessionMembership({
              handle, transport, defaultRelays: defaults, attachGroup, onRelayRecovered,
              recreationJournal: createRecreationJournal(groupFactory),
              history: inbound.history, sender: inbound.sender,
              getOwnName: () => ui.current.profile.nickname,
              onJoined: (groupId) => { void groupProfile.sendOwnProfile(groupId).catch(console.warn); },
              onGroupsChanged: () => void reloadOverlay(opened).catch(console.warn),
              onInvitationsChanged: (invitations) => {
                if (!live || !opened || signal.aborted) return;
                const models = buildInvitationCardViewModels(
                  invitations, opened.membership.contexts.snapshot(), ui.current.copy.groups.pendingInvitations.unknownGroupFallback, Date.now(),
                );
                setPendingInvitations(invitations.map((invitation, index) => ({
                  ...invitation,
                  displayName: models[index].nameSource === 'context' ? models[index].displayName : undefined,
                })));
              },
              onJoinRequestsChanged: (groupId) => {
                // Rows an approval tombstone hides (AC-ADM-3) are not part of the visible list.
                void groupMembership.visiblePendingRequests(groupId).then((rows) => {
                  if (live && current.current === opened) setPendingRequests((prev) => ({ ...prev, [groupId]: rows }));
                }).catch(console.warn);
              },
              isGroupDeprecated,
              onLeaveFailed: () => ui.current.toast({ title: ui.current.copy.groups.leaveFailed, status: 'error' }),
              onLastAdminBlocked: () => ui.current.toast({ title: ui.current.copy.groups.lastAdminLeaveBlocked, status: 'warning' }),
            });
            const images = createGroupImageService({
              ...blossomMediaPorts(eventSigner), cache: groupMediaCachePort, sender: inbound.sender,
            });
            opened = { handle, listedGroupIds: [], inbound, membership: groupMembership, profile: groupProfile, images };
            assembling = opened;
          },
          async afterGroupsListed(listed) {
            // Handles can be abandoned by a removal event while startup is running.
            const listedSnapshot = listed.flatMap((group) => {
              try { return [{ id: group.id, group }]; } catch { return []; }
            });
            const value = available();
            value.listedGroupIds = listedSnapshot.map(({ id }) => id);
            for (const id of value.listedGroupIds) value.inbound.recoverPublications(id);
            // Claim happens-before reconcile: a legacy row is deprecated and owned before it is looked at
            // (reconcile skips unowned rows anyway, so a failed claim never leads to a purge).
            await claimThenReconcile({
              owner: value.handle.pubkey,
              readLegacyAdmins,
              session: claimPortOf(value, pendingGroupIdsOf(value))!,
              loadRows: loadAllGroups,
              reconcile: (overlayGroups) => reconcileOverlayGroups({
                hasLease: () => value.handle.leaseHeld() && !signal.aborted,
                owner: value.handle.pubkey,
                overlayGroups,
                listedGroups: listedSnapshot,
                purger: value.membership.purger,
                revive: (id) => value.membership.reviveDeprecated(id),
              }),
              syncListed: () => value.membership.syncListed(listedSnapshot.map(({ group }) => group)),
            });
            await value.membership.start();
          },
          async beforeClientConstruction(stores) {
            await resumeApplicationWipe(stores, clearAllGroupData);
          },
          async beforeStoresClose(stores) {
            const wipe = explicitWipe.current;
            if (!stores.lease.held || wipe?.owner !== stores.account.account) return;
            try {
              await wipe.run(stores);
              wipe.completed = true;
            } catch (error) {
              wipe.failure = { error };
              throw error;
            }
          },
          clientEvents: {
            groupRemoved: (event) => membership().onGroupRemoved(event),
            inboxDisposition: (event) => membership().onInboxDisposition(event),
            welcomeFailed: ({ reason, replacement }) => {
              if (reason === 'delivered-on-abandoned-branch' || (replacement && reason === 'commit-withdrawn')) {
                ui.current.toast({ title: ui.current.copy.groups.inviteRewound, status: 'warning', duration: null, isClosable: true });
              }
            },
            welcomeRecorded: (event) => membership().onWelcomeRecorded(event),
            declineCandidate: (event) => membership().onDeclineCandidate(event),
            cleanupDisposition: (event) => membership().onCleanupDisposition(event),
            publication: (event) => {
              if (isDeclinePublicationRef(event.operationRef)) membership().onDeclinePublication(event);
              else available().inbound.onPublication(event);
            },
            groupJoined: () => membership().onInvitationCommitted(),
            intentFailed: (event) => available().inbound.tracker.onIntentFailed(event),
            groupBranchSwitched: (event) => {
              available().inbound.tracker.onGroupBranchSwitched(event);
              membership().onGroupBranchSwitched(event);
              membership().onInvitationCommitted();
            },
            storeIncompatible: () => {},
          } satisfies Required<Omit<BootstrapInput['clientEvents'], 'welcomeDeclined'>>,
          onGroupNotification: (group, notification) => membership().onGroupNotification(group, notification),
          onGroupAvailability: (groupId, availability) => membership().onGroupAvailability(groupId, availability),
          inboxHandlers: {
            joinRequest: (event, meta) => membership().inboxHandlers.joinRequest(event, meta),
            inviteContext: (event, meta) => membership().inboxHandlers.inviteContext(event, meta),
            adminChannel: (event, meta) => membership().inboxHandlers.adminChannel(event, meta),
            admissionProof: (event, meta) => membership().inboxHandlers.admissionProof(event, meta),
          },
        };
      },
      // Incompatible wipe: deprecate, never delete (AC-DEP-4). The legacy claim runs first through the shared claim
      // path, so an unclaimed pre-adoption row naming the account becomes a deprecated group instead of staying
      // behind; deprecateAccountRows then marks the account's own rows and clears their library-dependent state.
      // It never calls clearAllGroupData (explicit wipes keep it, AC-DEP-9). A claim failure is logged and
      // does not block (bare rows are never purged, the next claim retries); a deprecation failure rejects
      // before the library store is wiped.
      incompatibleWipe: createIncompatibleWipePlan({
        claim: claimLegacy,
        deprecate: (owner) => deprecateAccountRows(owner, 'incompatible'),
      }),
      wipeGuard: pageWipeGuard,
      wipeCheckpoint: groupSessionWipeCheckpoint,
      onError: (error) => console.warn('[marmot] account lifecycle failed', error),
      onState(result) {
        if (!live) return;
        leaseSettled = true;
        if (changes && relayChange.current === changes && result.state !== 'held') {
          if (result.state === 'unsupported') {
            relayChange.current = null;
            retryRelayChange.current = {
              pubkey: changes.pubkey, previousRelays: changes.previousRelays, targetRelays: changes.targetRelays, inboxOnly: false,
            };
          }
          changes.complete(new Error(result.state === 'waiting'
            ? 'Group relay update is waiting for the account lease'
            : 'Group relay update could not start'));
        }
        tabs.current?.setOwner(result.state === 'held');
        setStatus(result.state);
        setUnavailableReason('reason' in result ? result.reason : null);
        if (result.state !== 'held' || !assembling) {
          void drainExpiry();
          removeTestHook?.();
          current.current = null;
          account.current = null;
          setSession(null);
          publishedSession = null;
          setPendingInvitations([]);
          ownGate.resolve();
          if (!resolvedPubkey) ownDmGate.resolve();
          void reloadOverlay().catch((error) => { console.warn(error); ownDmGate.resolve(); });
          return;
        }
        markMessagingStartup('groups');
        account.current = result.account;
        if (process.env.NODE_ENV !== 'production') {
          void import('@/src/lib/testHooks/marmotSession').then(({ installMarmotSessionTestHook }) => {
            if (!live || account.current !== result.account) return;
            removeTestHook?.();
            removeTestHook = installMarmotSessionTestHook(result.account);
          });
        }
        const opened = assembling;
        current.current = opened;
        ownDmGate.resolve();
        void reloadOverlay(opened).catch((error) => console.warn('[marmot] failed to load group overlay', error));
        const ids = opened.membership.listLiveGroupIds();
        void initUnreadCounts(ids, opened.handle.pubkey).catch(console.warn);
        void initJoinRequestCounts(ids, (groupId) => opened.membership.visiblePendingRequests(groupId).then((rows) => rows.length)).catch(console.warn);
        const writableIds = ids.filter((id) => !opened.membership.isGroupFenced(id));
        // Accept can be durable before a reload interrupts its first profile send.
        void opened.profile.recoverMissingOwnProfiles(opened.listedGroupIds.filter((id) => writableIds.includes(id))).catch(console.warn);
        void opened.profile.requestProfiles(writableIds).catch(console.warn);
      },
    });

    activeLifecycle.current = lifecycle;
    return () => {
      live = false;
      if (overlayRefresh.current === refreshOverlay) overlayRefresh.current = null;
      scopeInviteExpiriesToOwner(null, []);
      resetJoinRequestCounts();
      window.removeEventListener('focus', refreshOverlay);
      window.removeEventListener('pageshow', resumeOverlay);
      window.document?.removeEventListener('visibilitychange', resumeOverlay);
      removeTestHook?.();
      changes?.complete(new Error('Group relay update was interrupted'));
      resolvedAccount.current = null;
      setResolvedAccountState(null);
      current.current = null;
      account.current = null;
      ownGate.resolve();
      ownDmGate.resolve();
      tabs.current?.close();
      tabs.current = null;
      activeLifecycle.current = null;
      closing.current = lifecycle.stop().catch(console.warn);
    };
  }, [privateKeyHex, pubkeyHex, signerMode, signerAccountPubkey, signerAvailable, hydrated, relays, lifecycleRevision, deviceResetGeneration, bumpChat, bumpGroups, bumpPolls, bumpProfiles, bumpReactions]);

  // Own direct messages the last page load left unacknowledged are shown again and republished
  // (same rumor id) at session start, whichever thread the user opens first.
  useEffect(() => {
    if (!hydrated || !pubkeyHex || !privateKeyHex) return;
    // Re-run when the groups load: peers are judged against them. A pass skips sends already in this document.
    void recoverBrowserDmSends(pubkeyHex, privateKeyHex, groups).catch(console.warn);
  }, [hydrated, pubkeyHex, privateKeyHex, groups]);

  useEffect(() => {
    if (process.env.NODE_ENV === 'production') return;
    void import('@/src/lib/marmot/profileSync').then(({ parseProfilePayload }) => {
      const scope = window as Window & { __fewTest?: Record<string, unknown> };
      (scope.__fewTest ??= {}).parseProfilePayload = parseProfilePayload;
    });
  }, []);

  useEffect(() => {
    const active = session?.handle;
    if (!session || !active?.leaseHeld()) return;
    let currentSweep = true;
    const canSweep = () => currentSweep && active.leaseHeld();
    void (async () => {
      let bareLegacyPeers: string[] = [];
      try {
        bareLegacyPeers = rosterPeers((await loadAllGroups(active.pubkey)).filter((row) => !row.accountPubkey && bareRowBelongsTo(row, active.pubkey)), active.pubkey);
      } catch (error) {
        console.warn('[marmot] reading unclaimed legacy rows failed', error);
      }
      if (!currentSweep) return;
      const membership = selectDmMembership(groups, session.membership.listLiveGroups(), active.leaseHeld());
      const peers = membership.flatMap(({ memberPubkeys }) => memberPubkeys.filter((peer) => peer !== active.pubkey));
      // Deprecated groups have no live roster; their former members are remembered before the sweeps look at the whitelist.
      // So are the members of this account's still-unclaimed legacy rows (a claim deferred by an unreadable state).
      rememberKnownPeers([...MAINTAINER_PUBKEYS_HEX, ...peers, ...deprecatedGroupPeers(groups, active.pubkey), ...bareLegacyPeers]);
      notifyKnownPeersChanged();
      const whitelist = () => ({
        groups: selectDmMembership(groups, session.membership.listLiveGroups(), active.leaseHeld()),
        ownPubkeyHex: active.pubkey,
        knownPeers: loadKnownPeers(),
      });
      purgeStrangerDmCounters(whitelist);
      purgeStrangerContacts(whitelist);
      if (canSweep()) {
        void Promise.all([purgeStrangerDmThreads(whitelist, canSweep), purgeStrangerDmReactions(whitelist, canSweep)])
          .then(() => { if (canSweep()) markKnownPeersMigrationComplete(); })
          .catch(console.warn);
      }
    })();
    return () => { currentSweep = false; };
  }, [session, groups, notifyKnownPeersChanged]);

  useEffect(() => () => invalidatePrefetchedMessages(), [wipeIdentityKey]);

  useEffect(() => subscribeStoreChanged((message) => {
    if (message.store === 'chat') invalidatePrefetchedMessages(message.id);
    applyStoreChanged(message, {
      bumpBlockedPeers: notifyBlockedPeersChanged,
      bumpKnownPeers: notifyKnownPeersChanged,
      bumpContacts: notifyContactsChanged,
      refreshReactions: (id) => { void refreshReactionsFromStorage(id); },
    });
  }), [notifyBlockedPeersChanged, notifyContactsChanged, notifyKnownPeersChanged]);

  useEffect(() => {
    if (!mirrorGroups || status !== 'held') return;
    return subscribeGroupCommits(id => tabs.current?.chatChanged(id));
  }, [status]);

  const liveSession = useCallback(() => {
    const value = current.current;
    return value?.handle.leaseHeld() ? value : null;
  }, []);
  const requireSession = useCallback(() => {
    const value = liveSession();
    if (!value) throw notReady();
    return value;
  }, [liveSession]);
  const getGroup = useCallback(async (groupId: string) =>
    (await liveSession()?.handle.client.groups.get(groupId)) ?? null, [liveSession]);
  const getLiveMemberPubkeys = useCallback((id: string) =>
    readLiveMembers(async (groupId) => (await getGroup(groupId)) ?? undefined, id), [getGroup]);
  const loadPendingRequestsForGroup = useCallback(async (groupId: string) => {
    const session = liveSession();
    if (!session) return;
    const rows = await session.membership.visiblePendingRequests(groupId);
    if (liveSession() === session) setPendingRequests((prev) => ({ ...prev, [groupId]: rows }));
  }, [liveSession]);
  const requestProfilesIfStale = useCallback(async (groupId: string) => {
    await liveSession()?.profile.requestProfiles([groupId]).catch(console.warn);
  }, [liveSession]);
  const getPendingDirectInvites = useCallback(async (groupId: string, members: readonly string[]) => {
    const sponsor = liveSession()?.handle.pubkey;
    if (!sponsor) return new Map<string, PendingInviteSelection>();
    const markers = await Promise.all(members.map((member) => getPendingDirectInviteMarker(groupId, member, sponsor)));
    return new Map<string, PendingInviteSelection>(markers.flatMap((marker) =>
      marker && !marker.declined && !marker.viaJoinRequest && !marker.issuanceUnavailable &&
        marker.operationRef && marker.operationId && marker.candidateId
        ? [[marker.pubkey, { inviteeRef: marker.inviteeRef, operationRef: marker.operationRef, candidateId: marker.candidateId }]]
        : []));
  }, [liveSession]);
  const rebuildForRelays = useCallback((next: string[]): Promise<void> => {
    const owner = resolvedAccount.current;
    const pending = relayChange.current;
    const sameAs = (relays: readonly string[]) => next.length === relays.length && next.every((relay, i) => relay === relays[i]);
    if (pending && (owner === null || pending.pubkey === owner) && sameAs(pending.targetRelays)) return pending.promise;
    pending?.complete(new Error('Relay update superseded'));
    if (!owner) {
      relayChange.current = null;
      if (!sameAs(effectiveRelays.current)) setRelays([...next]);
      return Promise.reject(new Error('Group account is still resolving'));
    }
    let retry = retryRelayChange.current?.pubkey === owner ? retryRelayChange.current : null;
    const active = account.current;
    const unchanged = sameAs(effectiveRelays.current);
    if (!pending && unchanged && (!retry || retry.inboxOnly) && active?.handle.leaseHeld() &&
        active.retryLegacyInboxDiscovery && (active.legacyInboxDiscoveryPending || active.ensure.inboxRelayList === 'failed')) {
      return active.retryLegacyInboxDiscovery().then(() => {
        if (retryRelayChange.current === retry) retryRelayChange.current = null;
      });
    }
    if (retry?.inboxOnly && sameAs(retry.targetRelays) && unchanged &&
        active?.handle.leaseHeld() && active.ensure.inboxRelayList === 'ok') {
      retryRelayChange.current = retry = null;
    }
    if (!pending && !retry && unchanged) return Promise.resolve();
    const carriedRelays = pending?.pubkey === owner ? pending.previousRelays : [];
    let complete!: RelayChange['complete'];
    const promise = new Promise<void>((resolve, reject) => {
      complete = (error) => error === undefined ? resolve() : reject(error);
    });
    relayChange.current = {
      pubkey: owner,
      previous: account.current,
      previousRelays: [...new Set([...effectiveRelays.current, ...carriedRelays, ...(retry?.previousRelays ?? [])])],
      targetRelays: [...next],
      promise,
      complete,
    };
    setRelays([...next]);
    return promise;
  }, []);
  const wipeLocalGroups = useCallback(async (assertPageCurrent: () => void) => {
    const sameDeviceGeneration = () => deviceResetGeneration === getDeviceResetGeneration();
    if (!sameDeviceGeneration()) throw new Error('The device was already reset in another tab');
    const owner = signerMode === 'local' ? pubkeyHex : signerAccountPubkey;
    if (!owner) {
      if (signerMode !== 'local') throw new Error('Reconnect the signer to verify which group account to wipe');
      await resetAllData({ assertCurrent() {
        assertPageCurrent();
        if (!isStoredWipeAccount('local', null)) throw new Error('The stored account changed before the wipe');
      } });
      return;
    }
    if (explicitWipe.current !== null) throw new Error('A group wipe is already in progress');
    const lifecycle = activeLifecycle.current;
    const isCurrent = () => wipeIdentity.current === wipeIdentityKey &&
      (resolvedAccount.current === null || resolvedAccount.current === owner) && activeLifecycle.current === lifecycle;
    const assertCurrent = () => {
      if (!isCurrent()) throw new Error('The group account changed while waiting to wipe it');
    };
    const assertBeforeReset = () => {
      assertCurrent();
      if (!sameDeviceGeneration()) throw new Error('The device was already reset in another tab');
      if (!isStoredWipeAccount(signerMode, owner)) throw new Error('The stored signer account changed while waiting to wipe it');
    };
    const wipe: ExplicitWipe = {
      owner,
      completed: false,
      async run(stores) {
        assertBeforeReset();
        if (!stores.lease.held || stores.account.account !== owner) throw new Error('Group account lease is unavailable');
        const assertOwner = () => {
          assertCurrent();
          assertPageCurrent();
          if (!stores.lease.held) throw new Error('Group account lease was lost during the wipe');
          if (!isStoredWipeAccount(signerMode, owner)) throw new Error('The stored signer account changed during the wipe');
        };
        await resetAllData({
          assertCurrent: assertOwner,
          group: {
            owner,
            assertCurrent: assertBeforeReset,
            async clear() {
              assertOwner();
              await wipeApplicationGroups(stores, clearAllGroupData);
              assertOwner();
            },
          },
        });
      },
    };
    // Acquire the lease before stopping a waiting lifecycle: a refused wipe
    // must leave its retry loop alive for the eventual handoff.
    assertBeforeReset();
    let stopping = false;
    try {
      const preopened = account.current?.handle.leaseHeld() ? undefined : await openAccountStores(owner);
      try {
        assertBeforeReset();
        if (explicitWipe.current !== null) throw new Error('A group wipe is already in progress');
        if (preopened?.status === 'lease-held') throw new Error('Groups are active in another tab');
        if (preopened?.status === 'unsupported') throw new Error('Group storage is unsupported');
        explicitWipe.current = wipe;
        current.current = null;
        setSession(null);
        try {
          stopping = lifecycle !== null;
          await lifecycle?.stop();
          assertCurrent();
          if (wipe.failure) throw wipe.failure.error;
          if (!wipe.completed) {
            assertBeforeReset();
            const opened = preopened ?? await openAccountStores(owner);
            try {
              assertCurrent();
              if (opened.status === 'lease-held') throw new Error('Groups are active in another tab');
              if (opened.status === 'unsupported') throw new Error('Group storage is unsupported');
              await wipe.run(opened.stores);
            } finally {
              if (!preopened && opened.status === 'opened') await opened.stores.close();
            }
          }
        } finally {
          explicitWipe.current = null;
        }
      } finally {
        if (preopened?.status === 'opened') await preopened.stores.close();
      }
      assertCurrent();
    } catch (error) {
      if (stopping && isCurrent()) {
        if (sameDeviceGeneration() && isStoredWipeAccount(signerMode, owner)) restartLifecycle();
        else {
          setStatus('unsupported');
          setUnavailableReason('startup');
        }
      }
      throw error;
    }
  }, [pubkeyHex, signerMode, signerAccountPubkey, wipeIdentityKey, deviceResetGeneration, restartLifecycle]);
  const sendGroupNotice = useCallback((groupId: string, content: string) =>
    publishGroupNotice(liveSession, pubkeyHex, bumpChat, groupId, content), [liveSession, pubkeyHex, bumpChat]);

  const deleteDeprecatedGroup = useCallback(async (groupId: string): Promise<'deleted' | 'failed'> => {
    const active = liveSession();
    if (!active) return 'failed';
    try {
      await active.membership.deleteDeprecated(groupId);
      return 'deleted';
    } catch (error) {
      console.warn('[marmot] deleting a deprecated group failed', error);
      return 'failed';
    }
  }, [liveSession]);
  const action = useCallback(async (op: (membership: Session['membership']) => Promise<unknown>): Promise<GroupActionResult> => {
    try {
      const result = await op(requireSession().membership);
      return typeof result === 'object' && result && 'ok' in result ? result as GroupActionResult : { ok: true };
    } catch (error) {
      return { ok: false, error: errorOf(error) };
    }
  }, [requireSession]);

  const membershipActions = useMemo<Pick<MarmotContextValue,
    'createGroup' | 'inviteByNpub' | 'recreateGroup' | 'leaveGroup' | 'publishProfileUpdate' |
    'approveJoinRequest' | 'denyJoinRequest' | 'sendJoinRequest' | 'createInviteLink' | 'removeInviteLink' | 'acceptPendingInvitation' |
    'declinePendingInvitation' | 'removeMember' | 'cancelPendingInvitation' | 'grantAdmin' | 'renameGroup'
  >>(() => ({
    createGroup: async (name) => {
      const active = liveSession();
      if (!active) return null;
      const group = await active.membership.create(name);
      return (await loadGroup(group.id, active.handle.pubkey)) ?? null;
    },
    inviteByNpub: (groupId, npub) => {
      const pubkey = npubToPubkeyHex(npub);
      return pubkey ? action(async (membership) => {
        const result = await membership.invite(groupId, pubkey);
        if ('error' in result) return { ok: false, error: result.error, ...('reason' in result ? { reason: result.reason } : {}) };
        // The commit that adds the member was applied; a failed Welcome is reported as undelivered, not as an invite that did not happen.
        return isInviteUndelivered(result) ? { ok: false, undelivered: true } : { ok: true };
      }) : failed();
    },
    recreateGroup: async (sourceGroupId, options) => {
      const active = liveSession();
      if (!active) return { ok: false, error: 'not_ready' };
      try {
        const result = await active.membership.recreate(sourceGroupId, options);
        return { ok: true, groupId: result.groupId, invited: result.invited.length, waiting: result.waiting.length, undelivered: result.undelivered.length };
      } catch (error) {
        console.warn('[marmot] recreating a group failed', error);
        return { ok: false, error: errorOf(error) };
      }
    },
    leaveGroup: async (groupId) => {
      const result = await liveSession()?.membership.leave(groupId);
      if (!result) return 'failed';
      if (result.status === 'blocked') return 'blocked';
      // The solo group's local purge must finish before the UI navigates away.
      if (result.mode !== 'abandon') {
        const release = holdGroupSession();
        void result.settled.then(release, release);
      }
      if (result.mode === 'abandon' && (await result.settled).status !== 'left') return 'failed';
      return 'accepted';
    },
    publishProfileUpdate: async (override) => {
      const requested = gate.current;
      await requested?.promise;
      if (gate.current !== requested) return false;
      const active = liveSession();
      if (!active) return false;
      return active.profile.publishProfile(
        override ?? ui.current.profile,
        active.membership.listLiveGroupIds(),
        () => ui.current.toast({ title: ui.current.copy.groups.profileSendFailed, status: 'error' }),
      );
    },
    approveJoinRequest: (request) => action((membership) => membership.approveJoinRequest(request)),
    denyJoinRequest: (request) => requireSession().membership.denyJoinRequest(request),
    sendJoinRequest: (request) => requireSession().membership.sendJoinRequest(request),
    createInviteLink: async (input) => ({ url: (await requireSession().membership.createLink(input)).url }),
    removeInviteLink: async (input) => {
      const { deletionPublished } = await requireSession().membership.deleteLink(input);
      return { deletionPublished };
    },
    acceptPendingInvitation: async (id) => { await requireSession().membership.accept(id); },
    declinePendingInvitation: async (id) => { await requireSession().membership.decline(id); },
    removeMember: (groupId, pubkey) => action((membership) => membership.removeMember(groupId, pubkey)),
    cancelPendingInvitation: (groupId, pubkey, selection) => action(async (membership) => ({
      ok: true,
      changed: await membership.cancelInvitation(groupId, { account: pubkey, ...selection }),
    })),
    grantAdmin: (groupId, pubkey) => action((membership) => membership.grantAdmin(groupId, pubkey)),
    renameGroup: (groupId, name) => action(async (membership) => { await membership.rename(groupId, name); return { ok: true, changed: true }; }),
  }), [action, liveSession, requireSession]);

  const guardedActions = useMemo(() => trackedActions<typeof membershipActions & Pick<MarmotContextValue,
    'sendGroupNotice' | 'deleteDeprecatedGroup' | 'beginRecovery' | 'requestRecovery' | 'approveRecovery'>>({
    ...membershipActions, sendGroupNotice, deleteDeprecatedGroup,
    beginRecovery: GROUP_DEVICE_RECOVERY_ENABLED ? (id, member) => beginRecovery(requireSession().handle, id, member) : unavailable,
    requestRecovery: GROUP_DEVICE_RECOVERY_ENABLED ? code => requestRecovery(requireSession().handle, code) : unavailable,
    approveRecovery: GROUP_DEVICE_RECOVERY_ENABLED ? (challenge, response) => approveRecovery(requireSession().handle, challenge, response) : unavailable,
  }), [membershipActions, sendGroupNotice, deleteDeprecatedGroup, requireSession]);
  const accountPubkey = accountOwnerOf({
    session: session?.handle.pubkey, resolved: resolvedAccountState,
    listOwner: listOwnerOf({ signerMode, pubkeyHex, signerAccountPubkey, signerAvailable }),
  });
  const value: MarmotContextValue = {
    accountPubkey,
    ready: status === 'held' && !!session?.handle.leaseHeld(),
    waitingForLease: status === 'waiting',
    requestGroupTransfer: tabs.current?.request,
    verifyGroupView: tabs.current?.verifyView,
    reportGroupRead: tabs.current?.reportRead,
    sendTabText: tabs.current?.sendText,
    unsupported: status === 'unsupported',
    unavailableReason,
    whenReady, whenDmGroupsReady, getDmGroups, groups, activeGroups, pendingInvitations, getGroup, getLiveMemberPubkeys,
    getMemberProfiles: loadMemberProfiles, getPendingDirectInvites,
    groupSender: session?.inbound.sender ?? null,
    groupImages: session?.images ?? null,
    isGroupDeprecated,
    profileVersion, chatVersion, groupDataVersion, pollVersion, reactionsVersion,
    pendingRequests, loadPendingRequestsForGroup, requestProfilesIfStale,
    ...guardedActions,
    rebuildForRelays, wipeLocalGroups,
    knownPeersRevision, notifyKnownPeersChanged, contactsRevision, notifyContactsChanged,
    blockedPeersRevision, notifyBlockedPeersChanged,
  };
  const ready = value.ready;
  const signals = useMemo<SessionSignals>(() => ({
    activeGroups, groups, ready, pendingInvitations, knownPeersRevision, blockedPeersRevision,
    notifyContactsChanged, getDmGroups, whenDmGroupsReady, getLiveMemberPubkeys, sendGroupNotice: guardedActions.sendGroupNotice,
  }), [
    activeGroups, groups, ready, pendingInvitations, knownPeersRevision, blockedPeersRevision,
    notifyContactsChanged, getDmGroups, whenDmGroupsReady, getLiveMemberPubkeys, guardedActions,
  ]);
  return (
    <MarmotContext.Provider value={value}>
      <SessionSignalsContext.Provider value={signals}>{children}</SessionSignalsContext.Provider>
    </MarmotContext.Provider>
  );
}

const DEFAULT_MARMOT: MarmotContextValue = {
  accountPubkey: null, ready: false, unsupported: false, unavailableReason: null, waitingForLease: false, whenReady: ignoreAsync, whenDmGroupsReady: ignoreAsync, getDmGroups: () => [], groups: [], activeGroups: [],
  pendingInvitations: [], pendingRequests: {},
  groupSender: null, groupImages: null, isGroupDeprecated: () => false, deleteDeprecatedGroup: async () => 'failed',
  profileVersion: 0, chatVersion: 0, groupDataVersion: 0, pollVersion: 0, reactionsVersion: 0,
  createGroup: async () => null, getGroup: async () => null, getLiveMemberPubkeys: async () => undefined,
  inviteByNpub: failed, recreateGroup: async () => ({ ok: false, error: 'not_ready' }), leaveGroup: async () => 'failed', publishProfileUpdate: async () => false,
  getMemberProfiles: async () => [], loadPendingRequestsForGroup: ignoreAsync, requestProfilesIfStale: ignoreAsync,
  getPendingDirectInvites: async () => new Map(),
  approveJoinRequest: failed, denyJoinRequest: unavailable, sendJoinRequest: unavailable,
  beginRecovery: unavailable, requestRecovery: unavailable, approveRecovery: unavailable,
  createInviteLink: unavailable, removeInviteLink: unavailable,
  acceptPendingInvitation: unavailable, declinePendingInvitation: unavailable,
  cancelPendingInvitation: failed, removeMember: failed, grantAdmin: failed, renameGroup: failed,
  sendGroupNotice: unavailable, rebuildForRelays: unavailable, wipeLocalGroups: unavailable,
  knownPeersRevision: 0, blockedPeersRevision: 0, contactsRevision: 0,
  notifyKnownPeersChanged: ignore, notifyBlockedPeersChanged: ignore, notifyContactsChanged: ignore,
};

export function useMarmot(): MarmotContextValue {
  return useContext(MarmotContext) ?? DEFAULT_MARMOT;
}
