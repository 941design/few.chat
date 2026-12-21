import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Head from 'next/head';
import NextLink from 'next/link';
import Router, { useRouter } from 'next/router';
import {
  Alert,
  AlertDescription,
  AlertIcon,
  Badge,
  Box,
  Button,
  Divider,
  Flex,
  Heading,
  HStack,
  IconButton,
  Image,
  Text,
  VStack,
} from '@chakra-ui/react';
import ThemeIcon from '@/src/components/ThemeIcon';
import UserCard, { ConfirmButton } from '@/src/components/UserCard';
import UnreadCountBadge from '@/src/components/UnreadCountBadge';
import { prefetchMessages } from '@/src/lib/marmot/chatPersistence';
import { directConversationId } from '@/src/lib/directMessages';
import { prefetchDmHistory } from '@/src/lib/dmHistory';
import { useInboxRevision } from '@/src/lib/ndkClient';
import ContactChat from '@/src/components/contacts/ContactChat';
import { clearedBannerRoute, navigationInFlightAfter, type NavigationEvent } from '@/src/components/contacts/addedBanner';
import ShareContactCard from '@/src/components/contacts/ShareContactCard';
import BlockContactButton from '@/src/components/contacts/BlockContactButton';
// Voice/video calls are gated behind the CALLS_ENABLED feature toggle.
import { ContactCallToolbar } from '@/src/components/calls/CallToolbar';
import { CALLS_ENABLED } from '@/src/config/features';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { useProfile } from '@/src/context/ProfileContext';
import { buildDmProfileMap, commonGroups, confirmContact, getContact, listContacts, rememberContactsFromGroups } from '@/src/lib/contacts';
import { isBlockedPeer, loadBlockedPeers } from '@/src/lib/blockedPeers';
import { useUnreadCounts, clearPendingContact, reconcileConfirmedContactDirectMessageCount } from '@/src/lib/unreadStore';
import { contactUnreadCount } from '@/src/lib/notificationCounts';
import { isMaintainerPubkey } from '@/src/config/maintainer';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { pubkeyToNpub, truncateNpub } from '@/src/lib/nostrKeys';
import type { UserProfile } from '@/src/types';

function ContactListView() {
  const copy = useCopy();
  const router = useRouter();
  const inboxRevision = useInboxRevision();
  const { pubkeyHex, privateKeyHex, hydrated } = useNostrIdentity();
  // `contactsRevision` (context) bumps whenever an arriving event changes a
  // contact's list membership or profile (epic: contacts-live-updates), so the
  // list re-derives live without a reload. Aliased to avoid colliding with the
  // page-local `contactsRevision` state for manual actions.
  const {
    activeGroups: groups, ready, waitingForLease, unsupported, unavailableReason, contactsRevision: contactsSignal,
  } = useMarmot();
  const unreadSlices = useUnreadCounts();
  const [showHidden, setShowHidden] = useState(false);
  const [contactsRevision, setContactsRevision] = useState(0);
  const [rememberedGroups, setRememberedGroups] = useState<typeof groups | null>(null);

  // The page can render before AccountSession's effect. Re-read the book
  // after importing members so an empty book never flashes between the two.
  useEffect(() => {
    if (!ready) return;
    rememberContactsFromGroups(groups, pubkeyHex);
    setRememberedGroups(groups);
  }, [groups, pubkeyHex, ready]);

  // Read and sort the device contact book once per revision. Changing the
  // hidden filter needs no storage access or profile decoding.
  const allContacts = useMemo(
    () => hydrated ? listContacts(pubkeyHex, { includeArchived: true })
      .filter((contact) => !isMaintainerPubkey(contact.pubkeyHex)) : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hydrated, pubkeyHex, rememberedGroups, contactsRevision, contactsSignal],
  );
  const visibleContacts = useMemo(() => allContacts.filter((contact) => !contact.isArchived), [allContacts]);
  useEffect(() => {
    if (!pubkeyHex) return;
    const peers = visibleContacts.filter(contact => !contact.isPendingConfirmation).map(contact => contact.pubkeyHex);
    const stopLocal = prefetchMessages(pubkeyHex, peers.map(directConversationId));
    const stopRelay = peers.length && privateKeyHex && globalThis.isSecureContext
      ? prefetchDmHistory(privateKeyHex, pubkeyHex) : undefined;
    return () => { stopLocal(); stopRelay?.(); };
  }, [visibleContacts, pubkeyHex, privateKeyHex, inboxRevision]);
  const contacts = showHidden ? allContacts : visibleContacts;
  const hiddenCount = allContacts.length - visibleContacts.length;
  const hasAnyContacts = allContacts.length > 0;
  const loadingContacts = !hydrated || (ready
    ? rememberedGroups !== groups
    : pubkeyHex && !waitingForLease && !unsupported && !unavailableReason);

  // Epic: pending-contact-confirmation, S2 (AC-UX-1). Confirms a pending
  // contact directly from the list row, then bumps the existing
  // `contactsRevision` counter so the badge/row re-renders in the
  // same session — no new revision counter needed here, unlike the detail
  // view's `ContactDetailView` below.
  //
  // Epic: pending-contact-notification (AC-DM-3). This path now reconciles
  // the unread pill on confirm — reversing the prior "list row never mounts
  // ContactChat, so never reconcile" decision. That decision assumed nothing
  // was retained while pending; the retain-and-reveal change
  // (directMessageNotifications.ts) now persists a pending peer's inbound DMs,
  // so on Confirm `reconcileConfirmedContactDirectMessageCount` finds them and
  // the pill appears immediately — for BOTH confirm entry points (the prompt
  // path already reconciles via `confirmPendingContact`). `confirmContact`
  // clears the pending flag first, so the recompute is no longer gated by
  // `isPendingConfirmation`. The reconcile reads via a raw idb-keyval lookup
  // (never `loadMessages`), so it does not consume ContactChat's one-time
  // self-heal signal. The revision bump is issued BEFORE the await so the row
  // flips to its confirmed state immediately; the pill reveal follows.
  async function handleConfirmFromList(peerPubkeyHex: string) {
    confirmContact(peerPubkeyHex);
    // Clear the pending-contact bell entry on confirm (AC-LIFE-3).
    clearPendingContact(peerPubkeyHex);
    setContactsRevision((r) => r + 1);
    if (pubkeyHex) {
      await reconcileConfirmedContactDirectMessageCount(peerPubkeyHex, pubkeyHex);
    }
  }

  return (
    <>
      <Head>
        <title>{`${copy.contacts.pageTitle} - ${copy.appName}`}</title>
      </Head>
      <Box data-testid="contacts-page">
        <Heading as="h1" size="xl" mb={6}>
          {copy.contacts.heading}
        </Heading>

        {/* The same "Share contact card" surface the profile page offers,
            duplicated here because handing out your own card is what a user
            comes to this page to do when the list is still short or empty. */}
        <Box mb={6}>
          <ShareContactCard context="contacts" />
          <Divider mt={6} />
        </Box>

        {!hasAnyContacts && loadingContacts ? (
          <Text color="textMuted" role="status">{copy.groups.loading}</Text>
        ) : !hasAnyContacts ? (
          <Alert
            status="info"
            borderRadius="md"
            flexDirection="column"
            alignItems="flex-start"
            gap={2}
            data-testid="contacts-empty-state"
          >
            <AlertIcon />
            <Box>
              <Text fontWeight="semibold">{copy.contacts.emptyTitle}</Text>
              <AlertDescription>
                <Text>{copy.contacts.emptyBody}</Text>
              </AlertDescription>
            </Box>
          </Alert>
        ) : contacts.length === 0 ? (
          <Alert status="info" borderRadius="md" data-testid="contacts-hidden-state">
            <AlertIcon />
            <AlertDescription>{copy.contacts.hiddenOnlyBody(hiddenCount)}</AlertDescription>
          </Alert>
        ) : (
          <VStack spacing={3} align="stretch" data-testid="contacts-list">
            {contacts.map((contact) => {
              const fallbackName = truncateNpub(pubkeyToNpub(contact.pubkeyHex));
              const profile: UserProfile = {
                nickname: contact.nickname,
                avatar: contact.avatar,
              };
              const sharedGroupNames = commonGroups(groups, contact.pubkeyHex).map((group) => group.name);
              // A blocked or pending contact has no openable detail page: the
              // row is NOT a link, and every action for that state is inline
              // below. Blocking is how a user declines a pending contact, so
              // a blocked row offers Unblock even if its pending flag remains
              // (spec.md Design Decision 9). A direct
              // /contacts?id=<hex> URL for such a contact is separately guarded
              // by ContactDetailView's redirect, with one exception: a rescan of
              // a blocked contact (?exists=1) stays on the detail view to show
              // the already-in-contacts notice, without mounting the chat.
              const isBlocked = contact.isArchived;
              const isPending = !isBlocked && contact.isPendingConfirmation;
              const restricted = isBlocked || isPending;
              const unreadCount = contactUnreadCount(unreadSlices, contact.pubkeyHex.toLowerCase());
              const unreadBadge = unreadCount > 0 ? (
                <Flex
                  align="center"
                  color="textMuted"
                  role="img"
                  aria-label={copy.layout.unreadMessages(unreadCount)}
                  data-testid={`contact-unread-mail-${contact.pubkeyHex}`}
                >
                  <ThemeIcon name="mail" size={22} />
                  <Box alignSelf="start" ml="-1" mt="-1">
                    <UnreadCountBadge count={unreadCount} testId={`contact-unread-badge-${contact.pubkeyHex}`} />
                  </Box>
                </Flex>
              ) : null;
              const profileButton = (
                <IconButton
                  aria-label={copy.profile.viewProfile}
                  icon={<ThemeIcon name="person" size={18} />}
                  variant="ghost"
                  size="sm"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    router.push(`/profile?pubkey=${contact.pubkeyHex}`);
                  }}
                />
              );
              return (
                <UserCard
                  key={contact.pubkeyHex}
                  profile={profile}
                  fallbackName={fallbackName}
                  href={restricted ? undefined : `/contacts?id=${contact.pubkeyHex}`}
                  cardTestId={`contact-card-${contact.pubkeyHex}`}
                  nameBadge={isPending ? undefined : unreadBadge}
                  headerActions={profileButton}
                  subline={isPending || sharedGroupNames.length > 0 ? (
                    <>
                      {isPending && <Text>{copy.contacts.pendingCaption}</Text>}
                      {sharedGroupNames.length > 0 && (
                        <Text noOfLines={1} data-testid={`contact-common-groups-${contact.pubkeyHex}`}>
                          {sharedGroupNames.join(', ')}
                        </Text>
                      )}
                    </>
                  ) : null}
                  actions={isBlocked ? (
                    <>
                      <Badge colorScheme="neutral">{copy.contacts.hiddenBadge}</Badge>
                      <BlockContactButton
                        peerPubkeyHex={contact.pubkeyHex}
                        isArchived
                        size="sm"
                        onChanged={() => setContactsRevision((r) => r + 1)}
                        testId={`contact-unblock-${contact.pubkeyHex}`}
                      />
                    </>
                  ) : isPending ? (
                    <>
                      {/* Reject IS block (reject-is-block; spec.md
                          Non-Goals — no separate mechanism): clicking opens
                          the block confirm modal that spells out the
                          consequences before anything is actioned. */}
                      <BlockContactButton
                        peerPubkeyHex={contact.pubkeyHex}
                        isArchived={false}
                        label={copy.contacts.pendingRejectButton}
                        danger
                        size="sm"
                        onChanged={() => {
                          // Reject-is-block: clear the pending-contact bell
                          // entry so no stranded contribution remains in the
                          // badge total (epic: pending-contact-notification,
                          // AC-LIFE-4).
                          clearPendingContact(contact.pubkeyHex);
                          setContactsRevision((r) => r + 1);
                        }}
                        testId={`contact-pending-reject-${contact.pubkeyHex}`}
                      />
                      <ConfirmButton
                        data-testid={`contact-pending-confirm-${contact.pubkeyHex}`}
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          void handleConfirmFromList(contact.pubkeyHex);
                        }}
                      >
                        {copy.contacts.pendingConfirmButton}
                      </ConfirmButton>
                    </>
                  ) : undefined}
                />
              );
            })}
          </VStack>
        )}

        {hasAnyContacts ? (
          <Box mt={6} pt={4} borderTopWidth="1px" borderColor="borderSubtle">
            <HStack spacing={4} flexWrap="wrap" data-testid="contacts-hidden-filter">
              {showHidden ? (
                <Button
                  variant="outline"
                  colorScheme="success"
                  onClick={() => setShowHidden(false)}
                  data-testid="contacts-filter-hide-hidden"
                  size="md"
                >
                  {copy.contacts.hideHiddenOption}
                </Button>
              ) : (
                <Button
                  variant="outline"
                  colorScheme="success"
                  onClick={() => setShowHidden(true)}
                  data-testid="contacts-filter-show-hidden"
                  size="md"
                >
                  {copy.contacts.showHiddenOption(hiddenCount)}
                </Button>
              )}
            </HStack>
          </Box>
        ) : null}
      </Box>
    </>
  );
}

function ContactDetailView({ contactPubkeyHex }: { contactPubkeyHex: string }) {
  const copy = useCopy();
  const router = useRouter();
  // `?added=1` is set by the /add deep-link page after a successful card add
  // (it redirects here instead of showing its own success screen). Surface the
  // green "Contact added" confirmation on this, the selected-contact view.
  const justAdded = router.query.added === '1';
  // The card handler sets this flag when the scan resolves to an existing contact.
  const alreadyInContacts = router.query.exists === '1';
  // Epic: contact-pairing-code, story S4 (AC-SCAN-4). `?pairing=sent|pending`
  // is set by /add.tsx exactly when a pairing-ack echo was attempted for this
  // add (v2 code, unexpired). Neither value implies A has admitted yet — no
  // ack-of-ack exists — so this MUST show honesty copy ("reciprocation in
  // flight"), never a "connected"/"paired" claim. Copy TEXT is S5's; this
  // story only wires the key and the trigger condition.
  const pairingEchoInFlight = router.query.pairing === 'sent' || router.query.pairing === 'pending';
  // Router.query/pathname only update when a navigation COMPLETES, so they cannot reveal an
  // in-flight one. Track it via Router.events; a router.replace issued meanwhile would cancel
  // the user's navigation and pull them back here.
  const navigationInFlightRef = useRef(false);
  useEffect(() => {
    const on = (event: NavigationEvent) => () => {
      navigationInFlightRef.current = navigationInFlightAfter(navigationInFlightRef.current, event);
    };
    const start = on('start');
    const complete = on('complete');
    const error = on('error');
    Router.events.on('routeChangeStart', start);
    Router.events.on('routeChangeComplete', complete);
    Router.events.on('routeChangeError', error);
    return () => {
      Router.events.off('routeChangeStart', start);
      Router.events.off('routeChangeComplete', complete);
      Router.events.off('routeChangeError', error);
    };
  }, []);
  // Returns true when the replace was issued (ContactChat latches its once-only dismissal
  // on that); false = bailed, ContactChat retries on its next run.
  const clearAddedBanner = useCallback((): boolean => {
    const query = clearedBannerRoute(Router.query, contactPubkeyHex, navigationInFlightRef.current);
    if (!query) return false;
    void Router.replace({ pathname: Router.pathname, query }, undefined, { shallow: true, scroll: false });
    return true;
  }, [contactPubkeyHex]);
  const { pubkeyHex, privateKeyHex } = useNostrIdentity();
  const { profile: ownProfile } = useProfile();
  // Re-read the contact after block changes or incoming profile updates.
  // Unmounting ContactChat tears down its subscriptions as soon as the block lands.
  const { blockedPeersRevision, contactsRevision: contactsSignal } = useMarmot();
  const contact = useMemo(
    () => getContact(contactPubkeyHex, pubkeyHex, { includeArchived: true }),
    [contactPubkeyHex, pubkeyHex, blockedPeersRevision, contactsSignal],
  );
  const signer = useMemo(
    () => (privateKeyHex ? createPrivateKeySigner(privateKeyHex) : null),
    [privateKeyHex],
  );
  // The list owns management of restricted contacts. A blocked rescan can
  // display the contact's identity and notice without mounting the chat.
  const blocked = isBlockedPeer(contactPubkeyHex, loadBlockedPeers());
  const restricted = !!contact && (blocked || contact.isPendingConfirmation);
  const redirectToList = restricted && !(alreadyInContacts && blocked);
  useEffect(() => {
    if (redirectToList) {
      router.replace('/contacts');
    }
  }, [redirectToList, router]);

  if (!contact) {
    return (
      <Box data-testid="contact-detail-not-found">
        <Alert status="warning" borderRadius="md">
          <AlertIcon />
          <AlertDescription>
            {copy.contacts.contactNotFound}{' '}
            <NextLink href="/contacts" passHref legacyBehavior>
              <Button as="a" variant="link" size="sm">
                {copy.contacts.backToContacts}
              </Button>
            </NextLink>
          </AlertDescription>
        </Alert>
      </Box>
    );
  }

  if (redirectToList) {
    return null;
  }

  if (!pubkeyHex || !privateKeyHex || !signer) {
    return null;
  }

  const fallbackName = truncateNpub(pubkeyToNpub(contact.pubkeyHex));
  const displayName = contact.nickname || fallbackName || copy.contacts.profileNameFallback;
  const peerPubkeyHex = contact.pubkeyHex.toLowerCase();
  const profileMap = buildDmProfileMap({
    selfHex: pubkeyHex,
    selfProfile: ownProfile,
    peerHex: peerPubkeyHex,
    peerNickname: contact.nickname || fallbackName,
    peerAvatar: contact.avatar,
    peerUpdatedAt: contact.updatedAt ?? contact.lastSeenAt,
  });

  return (
    <>
      <Head>
        <title>{`${displayName} - ${copy.contacts.pageTitle} - ${copy.appName}`}</title>
      </Head>
      <Flex data-testid="contact-detail-page" direction="column" display={{ base: 'flex', lg: 'block' }} flex="1 0 auto">
        {/* Back-link is desktop-only: on mobile the always-present bottom tab
            bar carries the Contacts destination, so this row is redundant. */}
        <NextLink href="/contacts" passHref legacyBehavior>
          <Button as="a" variant="ghost" size="sm" mb={2} display={{ base: 'none', lg: 'inline-flex' }}>
            ← {copy.contacts.backToContacts}
          </Button>
        </NextLink>
        <Flex align={{ base: 'start', md: 'center' }} justify="space-between" gap={3} wrap="wrap" flexShrink={0}>
          <HStack spacing={3} align="center" minW={0}>
            {/* Contact's avatar image at the top of the DM thread — mirrors the
                round avatar treatment used in the contacts list (ProfileSummary):
                the shared image when the contact has one, otherwise the display
                name's initial on a muted disc. */}
            <Box
              w="56px"
              h="56px"
              borderRadius="full"
              overflow="hidden"
              bg="surfaceMutedBg"
              display="flex"
              alignItems="center"
              justifyContent="center"
              borderWidth="1px"
              borderColor="borderSubtle"
              flexShrink={0}
              data-testid="contact-detail-avatar"
            >
              {contact.avatar ? (
                <Image
                  src={contact.avatar.imageUrl}
                  alt={displayName}
                  w="100%"
                  h="100%"
                  objectFit="cover"
                />
              ) : (
                <Text fontWeight="bold" color="textMuted" fontSize="xl">
                  {displayName.slice(0, 1).toUpperCase()}
                </Text>
              )}
            </Box>
            <Heading as="h1" size="xl" noOfLines={1}>
              {displayName}
            </Heading>
          </HStack>
          <HStack spacing={2}>
            {/* Voice/video call icons — rendered only while the call feature
                is enabled (CALLS_ENABLED); feature code retained when off. */}
            {CALLS_ENABLED && !restricted && <ContactCallToolbar peerPubkeyHex={peerPubkeyHex} />}
            {/* Link to the contact's profile — same affordance as the
                contacts-list row's view-profile icon. */}
            {!restricted && (
              <IconButton
                aria-label={copy.profile.viewProfile}
                icon={<ThemeIcon name="person" size={18} />}
                variant="ghost"
                size="sm"
                flexShrink={0}
                data-testid="contact-detail-view-profile"
                onClick={() => router.push(`/profile?pubkey=${contact.pubkeyHex}`)}
              />
            )}
          </HStack>
        </Flex>
        {justAdded && !restricted ? (
          <Alert status="success" borderRadius="md" mt={4} flexShrink={0} data-testid="contact-added-success">
            <AlertIcon />
            <AlertDescription>
              {pairingEchoInFlight ? copy.contacts.addContactPairingInFlight : copy.contacts.addContactSuccess}
            </AlertDescription>
          </Alert>
        ) : null}
        {alreadyInContacts ? (
          <Alert status="info" borderRadius="md" mt={4} flexShrink={0} data-testid="contact-already-exists-info">
            <AlertIcon />
            <AlertDescription>
              {blocked
                ? copy.contacts.blockedContactAlreadyExists(displayName)
                : copy.contacts.contactAlreadyExists(displayName)}
            </AlertDescription>
          </Alert>
        ) : null}
        {!restricted && (
          <>
            <Divider my="var(--chat-spacing, 1.5rem)" flexShrink={0} />
            <ContactChat
              // Keyed by account: an in-place account switch must not carry the previous
              // account's rendered rows into the merge-based thread seed.
              key={pubkeyHex}
              peerPubkeyHex={peerPubkeyHex}
              pubkeyHex={pubkeyHex}
              privateKeyHex={privateKeyHex}
              signer={signer}
              profileMap={profileMap}
              onPeerMessageVisible={justAdded ? clearAddedBanner : undefined}
            />
          </>
        )}
      </Flex>
    </>
  );
}

export default function ContactsPage() {
  const router = useRouter();
  // router.query.id is string | string[] | undefined — for a repeated query
  // param (?id=a&id=b) it is an array. Normalize to the first value so the
  // maintainer check below never calls hex.toLowerCase() on an array.
  const rawId = router.query.id;
  const id = Array.isArray(rawId) ? rawId[0] : rawId;

  // Maintainer keys are reserved for the feedback channel and must not be
  // reachable as an ordinary contact chat (spec §2.7). A contact record can
  // exist (a reply called rememberContact), so a direct /contacts?id=<maintainer>
  // URL would otherwise render ContactDetailView and send DMs WITHOUT the sealed
  // feedback marker tags. Redirect such IDs to the feedback surface.
  useEffect(() => {
    if (id && isMaintainerPubkey(id)) {
      router.replace('/feedback');
    }
  }, [id, router]);

  if (id) {
    if (isMaintainerPubkey(id)) {
      // Render nothing while the redirect effect runs — never the ordinary chat.
      return null;
    }
    return <ContactDetailView contactPubkeyHex={id} />;
  }

  return <ContactListView />;
}
