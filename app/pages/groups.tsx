import WaitingGroupThread, { GroupDeliveryWarning } from '@/src/components/groups/WaitingGroupThread';
import { mirrorGroups } from '@/src/lib/marmot/groupTabs';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { acceptErrorKind } from '@/src/lib/marmot/inviteAcceptError';
import {
  Box,
  Flex,
  Heading,
  Text,
  VStack,
  HStack,
  Button,
  Input,
  Divider,
  Badge,
  Alert,
  AlertIcon,
  AlertDescription,
  useDisclosure,
  useToast,
} from '@chakra-ui/react';
import Head from 'next/head';
import { useRouter } from 'next/router';
import NextLink from 'next/link';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import type { PendingInviteSelection } from '@/src/lib/marmot/membership/cancelInvitation';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { useProfile } from '@/src/context/ProfileContext';
import { readContactCache } from '@/src/lib/contactCache';
import { buildMemberProfileMap } from '@/src/lib/marmot/memberProfileMap';
import GroupCard from '@/src/components/groups/GroupCard';
import DeviceRecovery from '@/src/components/groups/DeviceRecovery';
import QrScanFab from '@/src/components/QrScanFab';
import CreateGroupModal from '@/src/components/groups/CreateGroupModal';
import BackupReminderBanner from '@/src/components/groups/BackupReminderBanner';
import OfflineBanner from '@/src/components/groups/OfflineBanner';
import MemberList from '@/src/components/groups/MemberList';
import ThemeIcon from '@/src/components/ThemeIcon';
import InviteMemberModal from '@/src/components/groups/InviteMemberModal';
import GenerateInviteLinkModal from '@/src/components/groups/GenerateInviteLinkModal';
import ManageInviteLinksModal from '@/src/components/groups/ManageInviteLinksModal';
import GroupsLeaseHeldAlert from '@/src/components/groups/GroupsLeaseHeldAlert';
import JoinRequestCard from '@/src/components/groups/JoinRequestCard';
import InviteAwaitingBanner from '@/src/components/groups/InviteAwaitingBanner';
import { resolveInviteLinkKey } from '@/src/lib/inviteBannerState';
import { INVITE_RELAY_HINT_PARAM, isRelayUrl } from '@/src/lib/marmot/linkAdmission/relayLimits';
import OutboundJoinRequestCard from '@/src/components/groups/OutboundJoinRequestCard';
import { pubkeyToNpub } from '@/src/lib/nostrKeys';
import { useOutboundJoinRequests } from '@/src/hooks/useOutboundJoinRequests';
import InvitationCard from '@/src/components/groups/InvitationCard';
import { resolveInviterLabel } from '@/src/lib/pubkeyDisplay';
import { BADGE_ACCENT } from '@/src/lib/badgeAccent';
import LeaveGroupButton from '@/src/components/groups/LeaveGroupButton';
import GroupChat from '@/src/components/groups/GroupChat';
import DeprecatedGroupDetail from '@/src/components/groups/DeprecatedGroupDetail';
import WaitingMembersList from '@/src/components/groups/WaitingMembersList';
import { deprecatedGroupView, inviteWaitingMember, loadWaitingNames, waitingListProfiles, waitingMembersOf, type WaitingInviteOutcome } from '@/src/components/groups/deprecatedGroupView';
// Voice/video calls are gated behind the CALLS_ENABLED feature toggle.
import { GroupCallToolbar } from '@/src/components/calls/CallToolbar';
import { CALLS_ENABLED, GROUP_DEVICE_RECOVERY_ENABLED, MANAGE_LINKS_ENABLED, POLLS_ENABLED } from '@/src/config/features';
import { prefetchMessages } from '@/src/lib/marmot/chatPersistence';
import { ChatStoreProvider } from '@/src/context/ChatStoreContext';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { PollStoreProvider } from '@/src/context/PollStoreContext';
import PollPanel from '@/src/components/groups/PollPanel';
import CreatePollModal from '@/src/components/groups/CreatePollModal';
import { markAsRead, markInviteExpiriesRead } from '@/src/lib/unreadStore';
import { setActiveView, clearActiveView } from '@/src/lib/activeViewStore';
import type { Group, MemberProfile } from '@/src/types';
import { isDeprecated } from '@/src/lib/marmot/deprecatedRow';
import { hasUnresolvedOutboundJoinClaim, type OutboundJoinRequestRecord } from '@/src/lib/marmot/outboundJoinRequests';

/* ---------- Detail view (shown when ?id=xxx is present) ---------- */

function PendingRotation({ group }: { group: MarmotGroupType }) {
  const copy = useCopy().groups;
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const value = await group.rotationPending();
        if (active) {
          setPending(value);
          if (!value) setChecked(false);
        }
      } catch { /* The group may be changing sessions. Preserve any visible warning. */ }
      if (active) timer = setTimeout(refresh, 15_000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [group, busy]);
  if (!pending) return null;
  async function check() {
    setBusy(true);
    try { await group.recheckRotation(); }
    catch { /* Leave the hold visible until the durable record clears. */ }
    try {
      const remaining = await group.rotationPending();
      setPending(remaining);
      setChecked(remaining);
    } catch { setChecked(true); }
    finally { setBusy(false); }
  }
  return <Alert status="warning" borderRadius="md">
    <AlertIcon />
    <VStack align="start">
      <AlertDescription>{copy.rotationPending}</AlertDescription>
      <Button size="sm" isLoading={busy} onClick={check}>{copy.rotationCheck}</Button>
      {checked && !busy && <Text>{copy.rotationUnconfirmed}</Text>}
    </VStack>
  </Alert>;
}

type MarmotGroupType = import('@941design/marmot').MarmotGroup;

function GroupsUnavailableAlert({
  reason,
  unsupported,
}: {
  reason: ReturnType<typeof useMarmot>['unavailableReason'];
  unsupported: boolean;
}) {
  const copy = useCopy();
  if (!reason && !unsupported) return null;

  const insecure = reason === 'insecure-context';
  const storage = reason === 'storage' || reason === 'store-incompatible';
  const description = !unsupported ? copy.groups.startupRetrying
    : insecure ? copy.groups.httpsRequiredBody
    : reason === 'nip44' ? copy.groups.unsupportedNip44
    : reason === 'stale-build' ? copy.groups.staleBuild
    : reason === 'unverifiable' ? copy.groups.unverifiableBuild
    : storage ? copy.groups.storageUnavailable
    : copy.groups.startupUnavailable;

  return (
    <Alert
      status={unsupported ? 'warning' : 'info'}
      borderRadius="md"
      flexDirection="column"
      alignItems="flex-start"
      gap={2}
      data-testid={insecure ? 'groups-https-required' : 'groups-unavailable'}
    >
      <AlertIcon />
      <Box>
        <Text fontWeight="semibold">{insecure ? copy.groups.httpsRequired : copy.groups.unavailableHeading}</Text>
        <AlertDescription>{description}</AlertDescription>
      </Box>
      {unsupported && reason === 'stale-build' && (
        <Button size="sm" colorScheme="brand" onClick={() => window.location.reload()} data-testid="groups-stale-build-reload">
          {copy.updateBanner.reload}
        </Button>
      )}
    </Alert>
  );
}

/**
 * Pure decision logic for the `manageLinks=1` deep-link (epic:
 * invite-link-lifecycle, story S4, Design Decision 10). Extracted from the
 * page's `useEffect`s so it is unit-testable without mounting React or
 * Next's router (this repo has no jsdom/@testing-library precedent —
 * mirrors `profile.tsx`'s `planProfileAnnounceFanout` extraction).
 *
 * AC-DEEPLINK-1: the overlay must open only once the detail view for `id`
 * has actually rendered — `groupResolved` is the caller's `group?.id === id`
 * check (the resolved group must MATCH the route; MLS init is async and, on
 * client-side nav, `group` briefly holds the previous route's group, so a
 * bare `group !== null` would fire against stale state per Design Decision 10).
 */
export function shouldOpenManageLinksOverlay(params: {
  manageLinksParam: string | undefined;
  groupResolved: boolean;
  alreadyHandled: boolean;
}): boolean {
  return params.manageLinksParam === '1' && params.groupResolved && !params.alreadyHandled;
}

/**
 * Guard-state transition for the `manageLinks=1` deep link. Returns whether to
 * open the overlay this cycle and the next value of the id-keyed "handled"
 * guard ref. Keyed to the group `id` so a deep link for a DIFFERENT group
 * re-opens (Finding 1), and RESET whenever the param is absent so a repeat
 * deep link for the SAME group re-opens (Finding 2, same-mount): the param is
 * stripped after opening, so its absence is the natural reset signal. `open`
 * still requires `manageLinksParam === '1'`, so clearing the guard on absence
 * never itself re-opens a stripped URL (AC-DEEPLINK-2 holds).
 */
export function nextManageLinksGuard(params: {
  manageLinksParam: string | undefined;
  groupResolved: boolean;
  handledForId: string | null;
  id: string;
}): { open: boolean; handledForId: string | null } {
  const { manageLinksParam, groupResolved, handledForId, id } = params;
  if (manageLinksParam !== '1') {
    return { open: false, handledForId: null };
  }
  const open = shouldOpenManageLinksOverlay({
    manageLinksParam,
    groupResolved,
    alreadyHandled: handledForId === id,
  });
  return { open, handledForId: open ? id : handledForId };
}

/**
 * AC-DEEPLINK-3: when `manageLinks=1` targets a `groupId` absent from the
 * admin's current group list, the page must render the groups list (not
 * the detail view) instead of falling through to `GroupDetailView`'s own
 * "not found" alert state. Gated on `ready` — before the group list has
 * loaded, "absent" cannot yet be distinguished from "not loaded yet", and
 * the caller must keep rendering the (loading) detail view until `ready`
 * flips true.
 */
export function shouldRedirectToGroupsList(params: {
  manageLinksParam: string | undefined;
  ready: boolean;
  id: string | undefined;
  groupIds: string[];
}): boolean {
  const { manageLinksParam, ready, id, groupIds } = params;
  return manageLinksParam === '1' && ready && id !== undefined && !groupIds.includes(id);
}

/* ---------- S9: Remove Member / post-removal purge+clear gate ----------
 * Epic: invite-rescind-and-member-removal. Pure helpers extracted so the
 * order-sensitive post-removal gate (architecture.md's Order-Sensitive
 * Composition guarantee #2: "Purge-on-removal is commit-independent") is
 * unit-testable without mounting React. */

/** Result shape of MarmotContext.cancelPendingInvitation (the shared removal helper). */
export type CancelPendingInvitationResult = {
  ok: boolean;
  error?: string;
  raceDetected?: boolean;
  announcementError?: string;
};

/**
 * Case-insensitive membership test against a freshly-read live member list.
 *
 * Fail-closed toward "still a member" (returns true) when `liveMembers` is
 * `undefined` (getLiveMemberPubkeys couldn't read live MLS state) — an
 * ambiguous read must never trigger a purge/marker-clear that could destroy
 * real data. This is the opposite polarity from LeaveGroupButton's
 * fail-closed direction (which blocks the "abandon" branch on unknown
 * state) — same "undefined means we don't know" input, different safe
 * default for a different decision.
 */
export function computeStillMember(
  liveMembers: string[] | undefined,
  pubkey: string,
): boolean {
  if (liveMembers === undefined) return true;
  return liveMembers.some((pk) => pk.toLowerCase() === pubkey.toLowerCase());
}

/**
 * AC-MARKER-7/8, AC-PURGE-2/3/4: the post-hoc purge/clear gate.
 *
 * Gated SOLELY on `stillMember` (tree membership), never on whether this
 * client's commit succeeded — architecture.md's guarantee #2 requires the
 * purge and marker-clear to run on every exit where the pubkey ends up no
 * longer in the tree, including both `raceDetected` short-circuits where
 * this client performed no MLS commit at all. A genuine removal failure
 * that leaves the pubkey still a member (AC-PURGE-4) is excluded purely
 * because `stillMember` is true in that case — no separate `result.ok`
 * check is needed or consulted here.
 *
 * Best-effort: a purge/clear failure is logged, not thrown, so it never
 * breaks the caller's toast flow.
 */
export async function runPostRemovalCleanup(params: {
  groupId: string;
  pubkey: string;
  stillMember: boolean;
  deleteMemberProfile: (groupId: string, pubkey: string) => Promise<void>;
  clearPendingDirectInvite: (groupId: string, pubkey: string) => Promise<void>;
}): Promise<void> {
  if (params.stillMember) return;
  try {
    await Promise.all([
      params.deleteMemberProfile(params.groupId, params.pubkey),
      params.clearPendingDirectInvite(params.groupId, params.pubkey),
    ]);
  } catch (err) {
    console.warn('[GroupsPage] post-removal purge/clear failed:', err);
  }
}

/**
 * AC-REMOVE-1: the shared removal helper both onCancelInvite and
 * onRemoveMember invoke — a single code path, never two divergent
 * MLS-remove implementations. Calls the shared `cancelPendingInvitation`
 * MLS-remove wrapper, then independently re-reads LIVE tree membership via
 * `getLiveMemberPubkeys` (never the pre-removal `group.memberPubkeys`
 * closure snapshot, which will not have re-rendered yet), and runs the
 * post-removal purge/clear gate. Returns the raw removal result so each
 * caller can render its own (differently-worded) toast.
 */
export async function performGroupMemberRemoval(params: {
  groupId: string;
  pubkey: string;
  sendAnnouncement?: (content: string) => Promise<void>;
  cancelPendingInvitation: (
    groupId: string,
    pubkey: string,
    sendAnnouncement?: (content: string) => Promise<void>,
  ) => Promise<CancelPendingInvitationResult>;
  getLiveMemberPubkeys: (groupId: string) => Promise<string[] | undefined>;
  deleteMemberProfile: (groupId: string, pubkey: string) => Promise<void>;
  clearPendingDirectInvite: (groupId: string, pubkey: string) => Promise<void>;
}): Promise<CancelPendingInvitationResult> {
  const result = await params.cancelPendingInvitation(
    params.groupId,
    params.pubkey,
    params.sendAnnouncement,
  );
  const liveMembers = await params.getLiveMemberPubkeys(params.groupId);
  const stillMember = computeStillMember(liveMembers, params.pubkey);
  await runPostRemovalCleanup({
    groupId: params.groupId,
    pubkey: params.pubkey,
    stillMember,
    deleteMemberProfile: params.deleteMemberProfile,
    clearPendingDirectInvite: params.clearPendingDirectInvite,
  });
  return result;
}

/** Toast-routing outcomes shared by onCancelInvite and onRemoveMember; only the
 * copy keys used for 'success'/'error' differ between the two callers. */
export type RemovalToastOutcome = 'raceNotice' | 'announcementWarning' | 'success' | 'error';

export function classifyRemovalResult(result: CancelPendingInvitationResult): RemovalToastOutcome {
  if (result.ok && result.raceDetected) return 'raceNotice';
  if (result.ok && result.announcementError) return 'announcementWarning';
  if (result.ok) return 'success';
  return 'error';
}

function GroupDetailView({ id }: { id: string }) {
  const copy = useCopy();
  const router = useRouter();
  const { accountPubkey, groups, ready, waitingForLease, unavailableReason, unsupported, sendGroupNotice, removeMember, getMemberProfiles, getGroup: getMarmotGroup, profileVersion, chatVersion, groupDataVersion, pollVersion, reactionsVersion, cancelPendingInvitation, requestProfilesIfStale, grantAdmin, inviteByNpub, pendingInvitations, renameGroup, getPendingDirectInvites, pendingRequests, loadPendingRequestsForGroup, approveJoinRequest, denyJoinRequest } = useMarmot();
  const { pubkeyHex, privateKeyHex } = useNostrIdentity();
  const signer = useMemo(
    () => (privateKeyHex ? createPrivateKeySigner(privateKeyHex) : null),
    [privateKeyHex],
  );
  const { profile: ownProfile } = useProfile();
  const toast = useToast();
  const inviteDisclosure = useDisclosure();
  const inviteLinkDisclosure = useDisclosure();
  const manageLinksDisclosure = useDisclosure();
  const membersDisclosure = useDisclosure({ defaultIsOpen: true });
  const pollDisclosure = useDisclosure();
  const group = groups.find((g) => g.id === id);
  const tabDraft = useMemo(() => ({ current: '' }), [id, accountPubkey, group?.createdAt]);
  const [profileMap, setProfileMap] = useState<Record<string, MemberProfile>>({});
  // Names of members still waiting for an update: they are not in this group, so their profiles come from the deprecated group this one recreates (local read).
  const [waitingNames, setWaitingNames] = useState<Record<string, MemberProfile>>({});
  const [confirmedPubkeys, setConfirmedPubkeys] = useState<Set<string>>(new Set());
  // AC-LABEL-1: pending-direct-invite marker Set, loaded exactly once per
  // member-list load (alongside confirmedPubkeys below) — never per-row.
  const [pendingInviteMarkers, setPendingInviteMarkers] = useState<Map<string, PendingInviteSelection>>(new Map());
  const [liveGroup, setLiveGroup] = useState<{
    group: MarmotGroupType;
    adminPubkeys: string[];
    recoverable: string[];
  } | null>(null);
  // Join-request row UI state (formerly owned by the standalone
  // PendingRequestsSection): which request is mid-approve, and per-request
  // approve-failure flags. The request list itself lives in MarmotContext and
  // updates live as requests arrive/are approved/denied.
  const [approvingRequestId, setApprovingRequestId] = useState<string | null>(null);
  const [requestErrors, setRequestErrors] = useState<Record<string, string>>({});
  // Guards requestProfilesIfStale so it fires only once per group entry (on mount /
  // group-ID change), not on every profileVersion / groupDataVersion tick.
  const requestedOnEntryForRef = useRef<string | null>(null);

  const announceMemberRemoval = useCallback(async (groupId: string, pubkey: string) => {
    if (!pubkeyHex) return false;
    try {
      await sendGroupNotice(groupId, JSON.stringify({
        type: 'invite_cancelled', pubkey: pubkey.toLowerCase(), by: pubkeyHex,
      }));
      return true;
    } catch {
      return false;
    }
  }, [pubkeyHex, sendGroupNotice]);

  const onCancelInvite = useCallback(async (pubkey: string) => {
    const selection = pendingInviteMarkers.get(pubkey.toLowerCase());
    if (!group || !selection) return;
    const result = await cancelPendingInvitation(group.id, pubkey, selection);
    const announced = result.ok && result.changed !== false ? await announceMemberRemoval(group.id, pubkey) : true;
    toast({
      title: !result.ok ? copy.groups.cancelInviteError : result.changed === false
        ? copy.groups.cancelInviteRaceNotice : announced ? copy.groups.cancelInviteSuccess : copy.groups.cancelInviteAnnouncementWarning,
      status: !result.ok ? 'error' : result.changed === false ? 'info' : announced ? 'success' : 'warning',
      duration: 4000,
      isClosable: true,
    });
  }, [group, pendingInviteMarkers, cancelPendingInvitation, announceMemberRemoval, toast, copy.groups]);

  const onRemoveMember = useCallback(async (pubkey: string) => {
    if (!group) return;
    const result = await removeMember(group.id, pubkey);
    const announced = result.ok ? await announceMemberRemoval(group.id, pubkey) : true;
    toast({
      title: !result.ok ? copy.groups.removeMemberError : announced ? copy.groups.removeMemberSuccess : copy.groups.cancelInviteAnnouncementWarning,
      status: !result.ok ? 'error' : announced ? 'success' : 'warning',
      duration: 4000,
      isClosable: true,
    });
  }, [group, removeMember, announceMemberRemoval, toast, copy.groups]);

  // Join-request approve/deny — the merged inline affordance that replaced the
  // standalone admission section. MarmotContext owns the request list and
  // removes the row on success (approve) or discard (deny); this only tracks
  // the per-row spinner and error flag. Mirrors the former
  // PendingRequestsSection handlers verbatim.
  const handleApproveRequest = useCallback(async (request: import('@/src/lib/marmot/joinRequestStorage').PendingJoinRequest) => {
    setApprovingRequestId(request.eventId);
    setRequestErrors((prev) => { const next = { ...prev }; delete next[request.eventId]; return next; });
    const result = await approveJoinRequest(request);
    if (result.ok) {
      // Fire-and-forget in-chat notice, mirroring the group_renamed announcement
      // (AC-SEND-1). Only on success — a failed approval posts nothing. The
      // admitter is attributed from the protocol MLS sender on render, never
      // from this payload (DD-2) — the payload carries only the admitted
      // member's pubkey.
      void sendGroupNotice(request.groupId, JSON.stringify({
        type: 'member_admitted', pubkey: request.pubkeyHex,
      })).catch(console.warn);
    } else {
      setRequestErrors((prev) => ({ ...prev, [request.eventId]: result.error ?? 'unknown' }));
    }
    setApprovingRequestId(null);
  }, [approveJoinRequest, sendGroupNotice]);

  const handleDenyRequest = useCallback(async (request: import('@/src/lib/marmot/joinRequestStorage').PendingJoinRequest) => {
    await denyJoinRequest(request);
  }, [denyJoinRequest]);

  // Explicit invite of a member waiting for an update (AC-REC-4): the key package is looked up again right now.
  const handleInviteWaiting = useCallback(async (pubkey: string): Promise<WaitingInviteOutcome> => {
    if (!group) return 'failed';
    return inviteWaitingMember(inviteByNpub, pubkeyToNpub, group.id, pubkey);
  }, [group, inviteByNpub]);

  const handleMakeAdmin = useCallback(async (pubkey: string) => {
    if (!group) return;
    try {
      const result = await grantAdmin(group.id, pubkey);
      if (result.ok) {
        toast({
          title: copy.groups.makeAdminSuccess,
          status: 'success',
          duration: 3000,
          isClosable: true,
        });
      } else {
        // All non-ok results (closed codes + exhausted-retry raw messages) map to makeAdminError.
        toast({
          title: copy.groups.makeAdminError,
          status: 'error',
          duration: 4000,
          isClosable: true,
        });
      }
    } catch {
      toast({
        title: copy.groups.makeAdminError,
        status: 'error',
        duration: 4000,
        isClosable: true,
      });
    }
  }, [group, grantAdmin, toast, copy.groups]);

  // Inline group-rename (admin-only). The pencil swaps the heading for an input;
  // saving commits the new name to shared MLS metadata, then posts an in-chat
  // notice via the same sendMessage-backed closure used for other announcements.
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [renaming, setRenaming] = useState(false);

  const startRename = useCallback(() => {
    if (!group) return;
    setNameDraft(group.name);
    setEditingName(true);
  }, [group]);

  const cancelRename = useCallback(() => {
    setEditingName(false);
  }, []);

  const handleRename = useCallback(async () => {
    if (!group) return;
    const trimmed = nameDraft.trim();
    // No-op: empty or unchanged relative to the displayed name — just close.
    if (!trimmed || trimmed === group.name) {
      setEditingName(false);
      return;
    }
    setRenaming(true);
    try {
      const result = await renameGroup(group.id, trimmed);
      if (result.ok) {
        setEditingName(false);
        if (result.changed) {
          void sendGroupNotice(group.id, JSON.stringify({
            type: 'group_renamed', name: trimmed,
          })).catch(console.warn);
        }
        toast({
          title: copy.groups.renameGroupSuccess,
          status: 'success',
          duration: 3000,
          isClosable: true,
        });
      } else {
        toast({
          title: copy.groups.renameGroupError,
          status: 'error',
          duration: 4000,
          isClosable: true,
        });
      }
    } catch {
      toast({
        title: copy.groups.renameGroupError,
        status: 'error',
        duration: 4000,
        isClosable: true,
      });
    } finally {
      setRenaming(false);
    }
  }, [group, nameDraft, renameGroup, sendGroupNotice, toast, copy.groups]);

  useEffect(() => {
    if (!ready || !group || group.disbanded || group.fenced || isDeprecated(group)) {
      setLiveGroup(null);
      return;
    }
    let cancelled = false;
    void getMarmotGroup(id).then((handle) => {
      if (cancelled) return;
      // The client can abandon a handle between lookup and the admin read.
      setLiveGroup(handle ? { group: handle, adminPubkeys: [...handle.activeAdmins()],
        recoverable: GROUP_DEVICE_RECOVERY_ENABLED ? handle.members().filter(key => handle.leaves(key).length === 1) : [] } : null);
    }).catch(() => {
      if (!cancelled) setLiveGroup(null);
    });
    return () => { cancelled = true; };
  }, [ready, group, id, getMarmotGroup, groupDataVersion]);

  useEffect(() => {
    // A deprecated group is read-only history: no profile request, read marker or join-request load.
    if (!ready || !group || group.disbanded || group.fenced || isDeprecated(group)) return;
    let cancelled = false;
    if (requestedOnEntryForRef.current !== id) {
      requestedOnEntryForRef.current = id;
      void requestProfilesIfStale(id);
    }
    // Load open join requests for the inline approve/deny rows at the top of
    // the member list (admin-only render; harmless empty read for non-admins).
    void loadPendingRequestsForGroup(id);
    // AC-LABEL-1: load the pending-direct-invite marker Set exactly ONCE per
    // member-list load, alongside (not per-row inside) the profile fetch below.
    void getPendingDirectInvites(id, group.memberPubkeys).then((markers) => {
      if (!cancelled) setPendingInviteMarkers(markers);
    }).catch(() => {
      if (!cancelled) setPendingInviteMarkers(new Map());
    });
    void getMemberProfiles(id).then((profiles) => {
      if (cancelled) return;
      const { map, confirmed } = buildMemberProfileMap({
        profiles, memberPubkeys: group.memberPubkeys, contactCache: readContactCache(), ownPubkey: pubkeyHex, ownProfile,
      });
      setProfileMap(map);
      setConfirmedPubkeys(confirmed);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [ready, group, id, getMemberProfiles, getPendingDirectInvites, loadPendingRequestsForGroup, pubkeyHex, ownProfile, profileVersion, groupDataVersion, requestProfilesIfStale]);

  const recreatedFromId = group?.recreatedFrom;
  const waitingKey = group ? waitingMembersOf(group).join(',') : '';
  useEffect(() => {
    if (!ready || !recreatedFromId || !waitingKey) { setWaitingNames({}); return; }
    let cancelled = false;
    void loadWaitingNames(getMemberProfiles, recreatedFromId, waitingKey.split(','), readContactCache()).then((names) => {
      if (!cancelled) setWaitingNames(names);
    });
    return () => { cancelled = true; };
  }, [ready, recreatedFromId, waitingKey, getMemberProfiles, profileVersion]);

  // Register this group as the active view (epic: notification-domain-
  // invariants, INV-2): while its detail is open, a chat message, join request
  // or invite-link expiry for THIS group must not ring the bell — the increment
  // sites consult the registry (via getActiveGroupId / isActiveView('group',id))
  // and update the open view instead. Gated on the resolved group matching the
  // route id so we never register a stale previous-route group during client
  // nav. Cleared on unmount / navigation to the list so events for this group
  // ring the bell again once it is no longer on screen (INV-1).
  useEffect(() => {
    if (!ready || group?.id !== id || isDeprecated(group)) return;
    const update = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) {
        setActiveView({ domain: 'group', id });
        if (!group.disbanded && !group.fenced) markAsRead(id);
      } else clearActiveView();
    };
    update();
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
      clearActiveView();
    };
  }, [ready, group, id]);

  // Deep-link: `?manageLinks=1` opens the manage-invite-links overlay once
  // this detail view has actually rendered (AC-DEEPLINK-1). The effect waits
  // for the lease and for the current route to match a group in the overlay.
  // Opens exactly once per deep-link arrival (the ref guard), then
  // strips the query param via router.replace (AC-DEEPLINK-2) so a reload of
  // the resulting URL does not re-open it.
  //
  // The guard resets when the query param is absent so a later notification
  // for the same group can open the overlay again.
  const manageLinksDeepLinkHandledRef = useRef<string | null>(null);
  const manageLinksParam = MANAGE_LINKS_ENABLED ? router.query.manageLinks as string | undefined : undefined;
  useEffect(() => {
    const { open, handledForId } = nextManageLinksGuard({
      manageLinksParam,
      groupResolved: ready && !!group && !isDeprecated(group),
      handledForId: manageLinksDeepLinkHandledRef.current,
      id,
    });
    manageLinksDeepLinkHandledRef.current = handledForId;
    if (!open) return;
    manageLinksDisclosure.onOpen();
    const nextQuery = { ...router.query };
    delete nextQuery.manageLinks;
    void router.replace({ pathname: router.pathname, query: nextQuery }, undefined, { shallow: true });
  }, [manageLinksParam, ready, group, id, manageLinksDisclosure, router]);

  // AC-CLEAR-5 (epic: obsolete-notification-bell): opening the manage-invite-links
  // overlay for the current group acknowledges that group's expiry notifications.
  // This trigger previously lived in the deleted notification bell's expiry-row
  // onClick (which deep-linked to `?manageLinks=1` AND called markInviteExpiriesRead).
  // Without it, a current group whose only notification is an expired invite link
  // would keep a stuck card/nav pill — opening the group clears only chat messages
  // (markAsRead), and the redirect-branch clear at the bottom of this component
  // fires only for a stale groupId ABSENT from the list. Keyed on the disclosure
  // opening for the resolved current group; covers both the deep-link and the
  // in-view "Manage links" button. markInviteExpiriesRead persists
  // expiryAcknowledged so the badge stays cleared across sweep re-derives.
  const manageLinksOpen = MANAGE_LINKS_ENABLED && manageLinksDisclosure.isOpen;
  useEffect(() => {
    if (!ready || !manageLinksOpen || !id || group?.id !== id || isDeprecated(group)) return;
    void markInviteExpiriesRead(id);
  }, [ready, manageLinksOpen, id, group]);

  // A deprecated group is read-only history: it needs neither the library nor the lease to be shown, so it is
  // rendered in every availability state; only the delete action depends on holding the lease (AC-VIEW-7).
  const deprecatedView = group ? deprecatedGroupView(group, accountPubkey, ready, {
    groupIds: groups.map((candidate) => candidate.id),
    pendingInvitations: pendingInvitations.map((invitation) => ({ id: invitation.id, groupId: invitation.groupId })),
  }) : undefined;
  if (group && deprecatedView) return <DeprecatedGroupDetail group={group} view={deprecatedView} />;

  if (waitingForLease) {
    return (
      <VStack align="stretch" spacing={3}>
        {group && <Heading size="md">{group.name}</Heading>}
        <GroupsLeaseHeldAlert />
        {group && <GroupDeliveryWarning key={group.id} group={group} />}
        {mirrorGroups && group && !group.disbanded && !group.fenced && !group.unloadable &&
          <WaitingGroupThread key={accountPubkey + group.id + group.createdAt} group={group} draft={tabDraft} />}
      </VStack>
    );
  }

  if (unavailableReason || unsupported) {
    return <GroupsUnavailableAlert reason={unavailableReason} unsupported={unsupported} />;
  }

  if (!ready) {
    return (
      <Box data-testid="group-detail-loading" py={8} textAlign="center">
        <Text color="textMuted">{copy.groups.loading}</Text>
      </Box>
    );
  }

  if (!group) {
    return (
      <Box data-testid="group-detail-not-found">
        <Alert status="warning" borderRadius="md">
          <AlertIcon />
          <AlertDescription>
            {copy.groups.groupNotFound}{' '}
            <NextLink href="/groups" passHref legacyBehavior>
              <Button as="a" variant="link" size="sm">
                {copy.groups.backToGroups}
              </Button>
            </NextLink>
          </AlertDescription>
        </Alert>
      </Box>
    );
  }

  if (group.disbanded) {
    return <Alert status="info" data-testid="group-disbanded"><AlertIcon />{copy.groups.groupDisbanded(group.name)}</Alert>;
  }
  if (group.fenced) {
    return <Alert status="warning" data-testid="group-fenced"><AlertIcon />{copy.groups.groupFenced(group.name)}</Alert>;
  }

  const memberCount = group.memberPubkeys.length;
  // adminPubkeys is the single source of truth for both isAdmin and all child components.
  const mlsGroup = liveGroup?.group ?? null;
  const adminPubkeys = liveGroup?.adminPubkeys ?? [];
  const isAdmin = !!(
    pubkeyHex &&
    adminPubkeys.some(
      (pk: string) => pk.toLowerCase() === pubkeyHex.toLowerCase(),
    )
  );
  return (
    <>
      <Head>
        <title>{`${group.name} - ${copy.groups.pageTitle} - ${copy.appName}`}</title>
      </Head>
      <Box data-testid="group-detail-page">
        <GroupDeliveryWarning key={group.id} group={group} />
        <HStack mb={4} justify="space-between" flexWrap="wrap" gap={3}>
          <Box minW={0} maxW="full">
            {/* Back-link is desktop-only: on mobile the always-present bottom
                tab bar carries the Groups destination, so this row is redundant. */}
            <NextLink href="/groups" passHref legacyBehavior>
              <Button as="a" variant="ghost" size="sm" mb={2} display={{ base: 'none', lg: 'inline-flex' }}>
                ← {copy.groups.navLabel}
              </Button>
            </NextLink>
            {editingName ? (
              <HStack spacing={2} align="center">
                <Input
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleRename();
                    if (e.key === 'Escape') cancelRename();
                  }}
                  maxLength={64}
                  size="lg"
                  autoFocus
                  bg="surfaceBg"
                  maxW="360px"
                  aria-label={copy.groups.createGroupNameLabel}
                  data-testid="rename-group-input"
                />
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={cancelRename}
                  isDisabled={renaming}
                  aria-label={copy.groups.renameGroupCancel}
                  data-testid="rename-group-cancel"
                >
                  ✕
                </Button>
                <Button
                  size="sm"
                  onClick={() => void handleRename()}
                  isLoading={renaming}
                  isDisabled={!nameDraft.trim() || nameDraft.trim() === group.name}
                  aria-label={copy.groups.renameGroupSave}
                  data-testid="rename-group-save"
                >
                  ✓
                </Button>
              </HStack>
            ) : (
              <HStack spacing={1} align="center">
                <Heading as="h1" size="xl" overflowWrap="anywhere">
                  {group.name}
                </Heading>
                {isAdmin && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={startRename}
                    aria-label={copy.groups.renameGroupButton}
                    data-testid="rename-group-btn"
                  >
                    ✎
                  </Button>
                )}
              </HStack>
            )}
            <HStack mt={1} spacing={2}>
              <Badge colorScheme="brand" variant="subtle">
                {copy.groups.memberCount(memberCount)}
              </Badge>
              {memberCount >= 45 && (
                <Text fontSize="xs" color="textMuted">
                  {copy.groups.softLimitWarning}
                </Text>
              )}
            </HStack>
          </Box>
          <HStack spacing={2} flexWrap="wrap">
            <Button
              size="sm"
              onClick={inviteDisclosure.onOpen}
              isDisabled={!isAdmin}
              data-testid="invite-member-btn"
            >
              {copy.groups.inviteMember}
            </Button>
            <Button
              size="sm"
              onClick={inviteLinkDisclosure.onOpen}
              isDisabled={!isAdmin}
              data-testid="invite-link-btn"
            >
              {copy.groups.inviteLinkButton}
            </Button>
            {MANAGE_LINKS_ENABLED && isAdmin && (
              <Button
                size="sm"
                variant="outline"
                onClick={manageLinksDisclosure.onOpen}
                data-testid="manage-links-btn"
              >
                {copy.groups.manageLinksButton}
              </Button>
            )}
            <LeaveGroupButton groupId={group.id} adminPubkeys={adminPubkeys} ownPubkeyHex={pubkeyHex} />
          </HStack>
        </HStack>

        <Divider mb={6} />

        <VStack spacing={6} align="stretch">
          {mlsGroup && <PendingRotation key={pubkeyHex + group.id} group={mlsGroup} />}
          {/* Members Section — a SINGLE list. Open join requests (admin-only)
              render as inline approve/deny rows at the top; in-tree members
              follow. The former standalone admission section is merged here. */}
          <Box>
            <Heading as="h2" size="md" mb={3}>
              <Box as="span" display={{ base: 'none', md: 'inline' }}>{copy.groups.membersHeading}</Box>
              <Button
                type="button"
                display={{ base: 'inline-flex', md: 'none' }}
                w="full"
                justifyContent="space-between"
                variant="ghost"
                fontSize="inherit"
                aria-controls="group-members-panel"
                aria-expanded={membersDisclosure.isOpen}
                onClick={membersDisclosure.onToggle}
              >
                {copy.groups.membersHeading}
                <ThemeIcon name="next" size={18} style={{ transform: membersDisclosure.isOpen ? 'rotate(90deg)' : undefined }} />
              </Button>
            </Heading>
            <Box id="group-members-panel" display={{ base: membersDisclosure.isOpen ? 'block' : 'none', md: 'block' }}>
              {/* AC-GATE-3: onCancelInvite/onRemoveMember are admin-only actions */}
              <MemberList
                key={`${pubkeyHex}:${group.id}`}
                memberPubkeys={group.memberPubkeys}
                ownPubkeyHex={pubkeyHex}
                memberProfiles={profileMap}
                confirmedPubkeys={confirmedPubkeys}
                pendingInviteMarkers={new Set(pendingInviteMarkers.keys())}
                onCancelInvite={isAdmin ? onCancelInvite : undefined}
                onRemoveMember={isAdmin ? onRemoveMember : undefined}
                adminPubkeys={adminPubkeys}
                isCurrentUserAdmin={isAdmin}
                onMakeAdmin={isAdmin ? handleMakeAdmin : undefined}
                pendingRequests={isAdmin ? (pendingRequests[group.id] ?? []) : undefined}
                onApproveRequest={isAdmin ? handleApproveRequest : undefined}
                onDenyRequest={isAdmin ? handleDenyRequest : undefined}
                approvingRequestId={approvingRequestId}
                requestErrors={requestErrors}
              />
              {GROUP_DEVICE_RECOVERY_ENABLED && isAdmin && liveGroup?.recoverable.some(key => key !== pubkeyHex) && <DeviceRecovery key={pubkeyHex + group.id} admin={{
                groupId: group.id,
                members: liveGroup.recoverable.filter(key => key !== pubkeyHex)
                  .map(key => ({ key, name: profileMap[key]?.nickname })),
              }} />}
              <WaitingMembersList group={group} isAdmin={isAdmin} profiles={waitingListProfiles(waitingNames, profileMap)} onInvite={handleInviteWaiting} />
            </Box>
          </Box>

          {/* Chat + Polls Section */}
          <Box>
            <HStack mb={3} justify="space-between">
              <Heading as="h2" size="md">
                {copy.groups.chatHeading}
              </Heading>
              <HStack spacing={2}>
                {/* Voice/video call icons — rendered only while the call
                    feature is enabled (CALLS_ENABLED); code retained when off. */}
                {CALLS_ENABLED && pubkeyHex && (
                  <GroupCallToolbar
                    groupId={group.id}
                    memberPubkeys={group.memberPubkeys}
                    ownPubkeyHex={pubkeyHex}
                  />
                )}
                {POLLS_ENABLED && (
                  <Button
                    size="xs"
                    onClick={pollDisclosure.onOpen}
                    data-testid="create-poll-btn"
                  >
                    {copy.polls.pollButton}
                  </Button>
                )}
              </HStack>
            </HStack>
            <ChatStoreProvider
              groupId={group.id}
              group={mlsGroup}
              pubkey={pubkeyHex ?? ''}
              privateKeyHex={privateKeyHex}
              signer={signer}
              chatVersion={chatVersion}
              reactionsVersion={reactionsVersion}
              isCurrentUserAdmin={isAdmin}
            >
              <Flex gap={4} direction={{ base: 'column', md: 'row' }}>
                <Box flex="1" minW={0}>
                  <GroupChat initialDraft={tabDraft} threadId={group.id} pubkey={pubkeyHex ?? ''} profileMap={profileMap} isCurrentUserAdmin={isAdmin} />
                </Box>
                {POLLS_ENABLED && (
                  <PollStoreProvider
                    groupId={group.id}
                    group={mlsGroup}
                    pubkey={pubkeyHex ?? ''}
                    pollVersion={pollVersion}
                  >
                    <Box w={{ base: '100%', md: '280px' }} flexShrink={0}>
                      <PollPanel pubkey={pubkeyHex ?? ''} profileMap={profileMap} />
                    </Box>
                    <CreatePollModal isOpen={pollDisclosure.isOpen} onClose={pollDisclosure.onClose} />
                  </PollStoreProvider>
                )}
              </Flex>
            </ChatStoreProvider>
          </Box>
        </VStack>
      </Box>

      <InviteMemberModal
        key={group.id}
        isOpen={inviteDisclosure.isOpen}
        onClose={inviteDisclosure.onClose}
        groupId={group.id}
        sendAnnouncement={(content) => sendGroupNotice(group.id, content)}
        // An empty set means the member-profile load has not completed (it always
        // contains the viewer once loaded): degrade to the plain "already in
        // group" label rather than labelling every member "invitation pending".
        confirmedPubkeys={confirmedPubkeys.size > 0 ? confirmedPubkeys : undefined}
      />

      <GenerateInviteLinkModal
        isOpen={inviteLinkDisclosure.isOpen && !!group.accountPubkey &&
          groups.some((current) => current.id === group.id && current.accountPubkey === group.accountPubkey)}
        onClose={inviteLinkDisclosure.onClose}
        groupId={group.id}
        groupName={group.name}
        ownerPubkey={group.accountPubkey}
      />

      {MANAGE_LINKS_ENABLED && (
        <ManageInviteLinksModal
          isOpen={manageLinksOpen}
          onClose={manageLinksDisclosure.onClose}
          groupId={group.id}
        />
      )}
    </>
  );
}

/* ---------- Invitation preview (read-only, pre-join) ---------- */

/** Read-only, sponsor-attributed preview for a pending invitation. */
function InvitationPreviewView({ id }: { id: string }) {
  const router = useRouter();
  const copy = useCopy();
  const { ready, waitingForLease, unavailableReason, unsupported, pendingInvitations, acceptPendingInvitation, declinePendingInvitation } = useMarmot();
  const { pubkeyHex } = useNostrIdentity();
  const invitation = pendingInvitations.find((inv) => inv.id === id);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (ready && !invitation) void router.replace('/groups');
  }, [ready, invitation, router]);

  const displayName = invitation?.displayName ?? copy.groups.pendingInvitations.unknownGroupFallback;

  async function handleAccept() {
    if (!ready || !invitation) return;
    setAccepting(true);
    setError(undefined);
    try {
      await acceptPendingInvitation(invitation.id);
      await router.replace('/groups');
    } catch (err) {
      setError(acceptErrorKind(err));
      setAccepting(false);
    }
  }

  async function handleDecline() {
    if (!ready || !invitation) return;
    try {
      await declinePendingInvitation(invitation.id);
      await router.replace('/groups');
    } catch (err) {
      setError(acceptErrorKind(err));
    }
  }

  return (
    <>
      <Head>
        <title>{`${invitation ? displayName : copy.groups.pageTitle} - ${copy.appName}`}</title>
      </Head>
      <Box data-testid="invitation-preview">
        <Button variant="ghost" size="sm" mb={4} onClick={() => void router.replace('/groups')}>
          ← {copy.groups.backToGroups}
        </Button>
        {waitingForLease ? (
          <GroupsLeaseHeldAlert mb={4} />
        ) : (unavailableReason || unsupported) ? (
          <GroupsUnavailableAlert reason={unavailableReason} unsupported={unsupported} />
        ) : !invitation && !ready ? (
          <Text color="textMuted">{copy.groups.loading}</Text>
        ) : null}
        {invitation && (
          <VStack align="stretch" spacing={4} p={4} borderWidth="1px" borderRadius="lg" borderColor="borderSubtle" bg="surfaceBg">
            <HStack spacing={2} align="center" flexWrap="wrap">
              <Heading size="md" data-testid="invitation-preview-name">
                {displayName}
              </Heading>
              <Badge colorScheme={BADGE_ACCENT.invitation} variant="subtle">
                {copy.groups.pendingInvitations.badge}
              </Badge>
            </HStack>

            <Text fontSize="sm" color="textMuted" data-testid="invitation-preview-invited-by">
              {copy.groups.pendingInvitations.invitedBy(resolveInviterLabel(invitation.sponsorAccount, pubkeyHex))}
            </Text>

            {error && (
              <Alert status="error" borderRadius="md" py={1} px={3}>
                <AlertIcon />
                <AlertDescription fontSize="xs">
                  {error === 'retry'
                    ? copy.groups.pendingInvitations.acceptRetryError
                    : copy.groups.pendingInvitations.acceptError}
                </AlertDescription>
              </Alert>
            )}

            <Divider />
            <HStack spacing={2} flexWrap="wrap" justify="flex-end">
              <Button
                variant="ghost"
                onClick={() => void handleDecline()}
                isDisabled={!ready || accepting}
                data-testid="invitation-preview-decline"
              >
                {copy.groups.pendingInvitations.declineBtn}
              </Button>
              <Button
                colorScheme="success"
                onClick={() => void handleAccept()}
                isLoading={accepting}
                isDisabled={!ready}
                data-testid="invitation-preview-accept"
              >
                {copy.groups.pendingInvitations.acceptBtn}
              </Button>
            </HStack>
          </VStack>
        )}
      </Box>
    </>
  );
}

/* ---------- List view (default) ---------- */

function awaitingGroupRequests(records: readonly OutboundJoinRequestRecord[], groups: readonly Pick<Group, 'id'>[]) {
  const joined = new Set(groups.map(({ id }) => id));
  return records.filter((record) => !hasUnresolvedOutboundJoinClaim(record) &&
    (record.claimedGroupId === undefined || !joined.has(record.claimedGroupId)));
}

export default function GroupsPage() {
  const router = useRouter();
  const id = router.query.id as string | undefined;
  const inviteId = router.query.invite as string | undefined;
  const joinNonce = router.query.join as string | undefined;
  const joinAdmin = router.query.admin as string | undefined;
  const joinName = router.query.name as string | undefined;
  // AC-KEY-3: the optional link key; undefined unless it is a valid npub, so a bad `key=` falls back to `admin=`.
  const joinLinkKeyQuery = router.query.key;
  const joinLinkKey = useMemo(() => resolveInviteLinkKey(joinLinkKeyQuery), [joinLinkKeyQuery]);
  const relayHintQuery = router.query[INVITE_RELAY_HINT_PARAM];
  const relayHint = joinLinkKey && isRelayUrl(relayHintQuery) ? relayHintQuery : undefined;
  const manageLinksParam = MANAGE_LINKS_ENABLED ? router.query.manageLinks as string | undefined : undefined;
  const copy = useCopy();
  const { accountPubkey, groups, activeGroups, ready, unsupported, unavailableReason, waitingForLease, pendingInvitations: invitations } = useMarmot();
  const { backedUp, isFreshIdentity, hydrated } = useNostrIdentity();
  const { records: storedOutboundRecords, loaded: outboundLoaded } = useOutboundJoinRequests();
  const outboundRecords = awaitingGroupRequests(storedOutboundRecords, activeGroups);
  // The account-scoped overlay arrives before the session. Only group cards
  // can be previewed during startup. Invitations keep their existing gate.
  const showRequests = ready || waitingForLease;
  const starting = !showRequests && !unsupported && !unavailableReason;
  const historyOnly = !showRequests && !starting;
  useEffect(() => {
    if (!accountPubkey || id || inviteId || joinNonce) return;
    const threads = historyOnly || (waitingForLease && !mirrorGroups) ? groups.filter(isDeprecated) : groups;
    return prefetchMessages(accountPubkey, threads.map(group => group.id));
  }, [accountPubkey, groups, historyOnly, id, inviteId, joinNonce, waitingForLease]);
  const listedGroups = historyOnly ? groups.filter(isDeprecated) : groups;
  const createDisclosure = useDisclosure();

  // AC-DEEPLINK-3: `?id=<id>&manageLinks=1` targeting a groupId absent from
  // the admin's current group list must render the groups list — not
  // GroupDetailView's own "not found" alert — and must clear that group's
  // inviteExpiries badge so a stale/foreign groupId can never wedge a
  // phantom, unreachable notification count. Use markInviteExpiriesRead (which
  // PERSISTS expiryAcknowledged on the stored links), not the in-memory-only
  // clearInviteExpiries: the badge is re-derived from persisted flags on every
  // cycle/reload, so an in-memory clear alone would be undone by the next
  // derive if this group still has expired+notified links on disk.
  const redirectToGroupsList = shouldRedirectToGroupsList({
    manageLinksParam,
    ready,
    id,
    groupIds: groups.map((g) => g.id),
  });
  const redirectHandledForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!redirectToGroupsList || !id) return;
    if (redirectHandledForRef.current === id) return;
    redirectHandledForRef.current = id;
    void markInviteExpiriesRead(id);
    void router.replace('/groups');
  }, [redirectToGroupsList, id, router]);

  // When ?join=xxx is present AND this is a genuine first-time visitor
  // (DD-5, AC-LAND-2), show the full-screen join request card unchanged
  // from pre-S3 behavior — the isFreshIdentity branch that swaps in the
  // blended WelcomeInvite (group variant) lives INSIDE JoinRequestCard
  // itself (epic: first-visit-invite-welcome, story S4; it already owns the
  // name-draft/send-guard state that variant reuses), not here.
  //
  // Epic: invite-link-awaiting-landing, story S3 (AC-LAND-1) — a RETURNING
  // user (isFreshIdentity === false) with the same query params no longer
  // gets this full-screen replacement; it falls through to the normal list
  // view below, which renders InviteAwaitingBanner above the list instead.
  //
  // `!hydrated` is part of the gate so the pre-hydration window is byte-
  // equivalent to pre-S3: both `isFreshIdentity` and `hydrated` initialise to
  // false, so before identity resolves EVERY visitor would otherwise fall
  // through and a genuine first-timer would briefly flash the list/banner
  // before snapping to the full-screen card. Holding the full-screen path
  // until `hydrated` (JoinRequestCard renders its own loading state) preserves
  // the old first-visit experience; only a confirmed returning user
  // (hydrated && !isFreshIdentity) reaches the new banner landing.
  if (joinNonce && joinAdmin && joinName && (isFreshIdentity || !hydrated)) {
    // Gate-remediation (Finding A, epic mobile-qr-scanner): `key={joinNonce}`
    // forces a remount whenever the invite changes while this branch stays
    // mounted. The FAB (this epic) makes that reachable for the first time —
    // it can `router.push` a NEW `?join=` invite while the visitor is still
    // sitting on this full-screen card (the FAB is visible here: no `id`
    // query on the invite-landing route, so `hideBottomNav` doesn't hide
    // it). Without the key, JoinRequestCard's mount-persistent `sent`/
    // `error`/name-draft state would leak across invites — e.g. a visitor
    // who sent a request for invite A would see the terminal "request sent"
    // alert for invite B, though nothing was ever sent for B. A remount
    // correctly resets that state for the new invite.
    return (
      <JoinRequestCard
        key={joinNonce}
        nonce={joinNonce}
        adminNpub={joinAdmin}
        groupName={joinName}
        linkKey={joinLinkKey}
        relayHint={relayHint}
        startupAlert={unavailableReason || unsupported
          ? <GroupsUnavailableAlert reason={unavailableReason} unsupported={unsupported} />
          : undefined}
      />
    );
  }

  // When ?invite=<id> is present, show the read-only invitation preview
  // (epic: inline-invitation-cards, S3). Query-param only, no dynamic path
  // segment (static-export routing rule). A stale/unknown id falls back to the
  // list inside the view itself (AC-PREVIEW-3).
  if (inviteId) {
    return <InvitationPreviewView key={inviteId} id={inviteId} />;
  }

  // When ?id=xxx is present, show the detail view — unless the S4 deep-link
  // redirect above determined the target group is absent (AC-DEEPLINK-3), in
  // which case fall through to the plain groups list below.
  if (id && !redirectToGroupsList) {
    return <GroupDetailView key={`${accountPubkey ?? ''}:${id}`} id={id} />;
  }

  return (
    <>
      <Head>
        <title>{`${copy.groups.pageTitle} - ${copy.appName}`}</title>
      </Head>
      <Box data-testid="groups-page">
        {/* Offline indicator */}
        <OfflineBanner />

        {/* Backup reminder: only when user is in groups and hasn't backed up */}
        {ready && groups.length > 0 && !backedUp && (
          <BackupReminderBanner />
        )}

        {/* AC-LAND-1/AC-BANNER-1..5: returning-user invite-link banner,
            rendered above the list — its own container, visually distinct
            from PendingInvitations below (AC-BANNER-5). Only mounted when
            join+admin+name are all present; the component itself resolves
            Invited/Awaiting/already-member/loading via S2's reactive store. */}
        {joinNonce && joinAdmin && joinName && (
          <InviteAwaitingBanner key={joinNonce} nonce={joinNonce} adminNpub={joinAdmin} groupName={joinName} linkKey={joinLinkKey} relayHint={relayHint} />
        )}

        <Box mb={6}>
          <Heading as="h1" size="xl" mb={4}>
            {copy.groups.heading}
          </Heading>

          {GROUP_DEVICE_RECOVERY_ENABLED && ready && <DeviceRecovery key={accountPubkey} />}
          {!unsupported && (
            <Flex gap={3} wrap="wrap">
              <QrScanFab placement="groups" />
              <Button onClick={createDisclosure.onOpen} isDisabled={!ready} data-testid="create-group-btn">
                {copy.groups.createGroup}
              </Button>
            </Flex>
          )}
        </Box>

        <GroupsUnavailableAlert reason={unavailableReason} unsupported={unsupported} />

        {waitingForLease && <GroupsLeaseHeldAlert />}

        {starting && listedGroups.length === 0 && (
          <Box py={8} textAlign="center" color="textMuted">
            <Text>{copy.groups.loading}</Text>
          </Box>
        )}

        {/* `outboundLoaded` gate (Codex pre-commit review, P2): the outbound
            store loads asynchronously, so `outboundRecords` is empty during
            its initial IDB read. Without this gate, a returning user with
            persisted awaiting requests but no joined groups would briefly see
            the "no groups" empty state before the awaiting cards render. Only
            treat an empty outbound set as authoritative once it has loaded. */}
        {ready && outboundLoaded && groups.length === 0 && outboundRecords.length === 0 && invitations.length === 0 && (
          <Alert
            status="info"
            borderRadius="md"
            flexDirection="column"
            alignItems="flex-start"
            gap={2}
            data-testid="groups-empty-state"
          >
            <AlertIcon />
            <Box>
              <Text fontWeight="semibold">{copy.groups.noGroups}</Text>
              <AlertDescription>
                <Text>{copy.groups.noGroupsBody}</Text>
              </AlertDescription>
            </Box>
          </Alert>
        )}

        {(listedGroups.length > 0 || (showRequests && (outboundRecords.length > 0 || invitations.length > 0))) && (
          <VStack spacing={3} align="stretch" data-testid={historyOnly ? 'groups-list-deprecated' : 'groups-list'}>
            {showRequests && !unsupported && invitations.length > 0 && (
              <Box data-testid="pending-invitations-section">
                {/* This testid is a deliberately retained stable readiness gate, NOT
                    a visible section anymore (AC-REMOVE-1: no heading text, no
                    empty-state — this wrapper renders only when >=1 invitation
                    exists). ~19 peripheral e2e spec files plus
                    helpers/group-setup.ts's invite-accept helper poll this testid
                    before interacting with an invitation card — do not rename it. */}
                <VStack spacing={3} align="stretch">
                  {invitations.map((inv) => (
                    <InvitationCard key={inv.id} invitation={inv} />
                  ))}
                </VStack>
              </Box>
            )}
            {listedGroups.map((group) => (
              <GroupCard key={group.id} group={group} />
            ))}
            {showRequests && outboundRecords.map((record) => (
              <OutboundJoinRequestCard key={`${record.accountPubkey ?? 'legacy'}:${record.nonce}`} record={record} />
            ))}
          </VStack>
        )}
      </Box>

      <CreateGroupModal
        isOpen={createDisclosure.isOpen}
        onClose={createDisclosure.onClose}
      />
    </>
  );
}
