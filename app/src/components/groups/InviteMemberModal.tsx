import React, { useEffect, useRef, useState } from 'react';
import {
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Button,
  Box,
  Flex,
  VStack,
  Alert,
  AlertIcon,
  AlertDescription,
  Text,
} from '@chakra-ui/react';
import NextLink from 'next/link';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot, type GroupActionResult } from '@/src/context/MarmotContext';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { listContacts, selectableContactsForGroup } from '@/src/lib/contacts';
import { pubkeyToNpub, truncateNpub } from '@/src/lib/nostrKeys';
import ProfileSummary from '@/src/components/ProfileSummary';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

type InviteMemberModalProps = {
  isOpen: boolean;
  onClose: () => void;
  groupId: string;
  sendAnnouncement?: (content: string) => Promise<void>;
  /**
   * Members with a confirmed (non-provisional) profile, as computed by
   * groups.tsx for the Pending badge. A member outside it is labelled
   * "invitation pending" instead of "already in group". Omit while unloaded.
   */
  confirmedPubkeys?: ReadonlySet<string>;
};

export type ResolveInviteTargetResult =
  | { ok: true; npub: string }
  | { ok: false; error: 'invalid_npub' };

/**
 * Thin adapter (DD-11, epic: invite-group-member-from-contacts S2). Converts
 * a stored contact's pubkeyHex directly to a canonical npub via
 * pubkeyToNpub.
 *
 * This is NOT the app's decode seam — that remains `parseContactCard`
 * (app/src/lib/contactCard.ts, DD-1 of epic-contact-card-exchange), which
 * handles free-text/card/link input elsewhere in the app. This function's
 * input is already a pubkey sourced from a picker-selected contact, so there
 * is nothing to decode; it only validates hex shape and re-encodes to npub
 * form. The 'invalid_npub' case is defensive (a malformed/empty pubkeyHex
 * from a stale picker selection) — not expected via the normal picker path
 * since pubkeyHex is sourced from a stored ContactListItem.
 */
export function resolveInviteTarget(pubkeyHex: string): ResolveInviteTargetResult {
  if (!pubkeyHex || !/^[0-9a-fA-F]{64}$/.test(pubkeyHex)) {
    return { ok: false, error: 'invalid_npub' };
  }
  return { ok: true, npub: pubkeyToNpub(pubkeyHex) };
}

/** Resolves the selected contact and posts the invitation announcement after a successful invite. */
export async function submitInvite(
  pubkeyHex: string,
  groupId: string,
  inviteByNpub: (groupId: string, npub: string) => Promise<GroupActionResult>,
  sendAnnouncement?: (content: string) => Promise<void>,
): Promise<GroupActionResult> {
  const resolved = resolveInviteTarget(pubkeyHex);
  if (!resolved.ok) return resolved;
  const result = await inviteByNpub(groupId, resolved.npub);
  if (result.ok) {
    sendAnnouncement?.(buildInvitedAnnouncementContent(pubkeyHex)).catch(() => {});
  }
  return result;
}

/**
 * Pure invite_lifecycle payload builder (S2, epic: group-invite-lifecycle,
 * DD-8, AC-PROD-1/AC-PROD-2). Produces the JSON-stringified
 * StructuredContent announcement fired after a direct invite's MLS Add
 * succeeds. `pubkey` is canonicalized to lowercase hex (AC-STRUCT-1
 * hex-guard contract in parseStructured.ts) — callers may pass an
 * already-lowercased or mixed-case pubkeyHex.
 */
export function buildInvitedAnnouncementContent(inviteeHex: string): string {
  return JSON.stringify({
    type: 'invite_lifecycle',
    event: 'invited',
    pubkey: inviteeHex.toLowerCase(),
  });
}

// A legacy store may have several case variants of one peer. A block on
// any of those records applies to the whole identity.
export function inviteContacts(ownPubkeyHex: string | null | undefined) {
  const contacts = listContacts(ownPubkeyHex, { includeArchived: true });
  const excluded = new Set(contacts.filter(c => c.archivedAt != null).map(c => c.pubkeyHex.toLowerCase()));
  return contacts.filter(contact => {
    const key = contact.pubkeyHex.toLowerCase();
    if (excluded.has(key)) return false;
    excluded.add(key);
    return true;
  });
}

export function computeSelectionState(
  entries: { selectable: boolean; contact: { pubkeyHex: string } }[],
  selected: readonly string[],
) {
  const eligible = new Set(entries.filter(e => e.selectable).map(e => e.contact.pubkeyHex));
  return {
    hasSelectable: eligible.size > 0,
    targets: selected.filter(key => eligible.has(key)),
  };
}

type InviteFailure = { key: string; error?: string; undelivered?: boolean };

export async function submitInvites(
  targets: readonly string[],
  isEligible: (key: string) => boolean,
  invite: (key: string) => Promise<GroupActionResult>,
) {
  const failures: InviteFailure[] = [];
  // Each invite advances the same group's membership. Recheck the next
  // contact after each await, including blocks made while the picker is open.
  for (const key of targets) {
    try {
      if (!isEligible(key)) {
        failures.push({ key, error: 'unavailable' });
        continue;
      }
      const result = await invite(key);
      if (!result.ok) failures.push({ key, error: result.error, undelivered: result.undelivered });
    } catch {
      failures.push({ key });
    }
  }
  const retry = failures.filter(f => !f.undelivered && f.error !== 'unavailable').map(f => f.key);
  return { failures, retry, sent: targets.length - failures.length };
}

export function getErrorMessage(
  errorCode: string | undefined,
  copy: {
    inviteErrorInvalidNpub: string;
    inviteErrorNoKeyPackage: string;
    inviteErrorOffline: string;
    inviteErrorTimeout: string;
    inviteErrorGeneric: string;
  },
): string {
  switch (errorCode) {
    case 'invalid_npub':
      return copy.inviteErrorInvalidNpub;
    case 'no_key_package':
      return copy.inviteErrorNoKeyPackage;
    case 'offline':
      return copy.inviteErrorOffline;
    case 'timeout':
      return copy.inviteErrorTimeout;
    default:
      return copy.inviteErrorGeneric;
  }
}

/**
 * Pure disabledReason → user-facing copy mapping (same hooks-via-pure-
 * function-extraction convention as getErrorMessage/computeSelectionState
 * above — lifted out so this branch is unit-testable without rendering the
 * component, per this repo's no-jsdom-hooks testing convention).
 *
 * Gate-remediation (Codex P3, 2026-07-15): previously an inline ternary that
 * only handled `'already_member'` and `'blocked'`, falling through to `null`
 * for `'pending_confirmation'` (epic: pending-contact-confirmation added
 * that disabledReason value to `selectableContactsForGroup`, contacts.ts) —
 * a pending contact's invite row rendered disabled with no explanation.
 */
export function getInviteReasonText(
  disabledReason: 'already_member' | 'invite_pending' | 'blocked' | 'pending_confirmation' | undefined,
  copy: {
    inviteReasonAlreadyMember: string;
    inviteReasonInvitePending: string;
    inviteReasonBlocked: string;
    inviteReasonPendingConfirmation: string;
  },
): string | null {
  switch (disabledReason) {
    case 'already_member':
      return copy.inviteReasonAlreadyMember;
    case 'invite_pending':
      return copy.inviteReasonInvitePending;
    case 'blocked':
      return copy.inviteReasonBlocked;
    case 'pending_confirmation':
      return copy.inviteReasonPendingConfirmation;
    default:
      return null;
  }
}

export default function InviteMemberModal({ isOpen, onClose, groupId, sendAnnouncement, confirmedPubkeys }: InviteMemberModalProps) {
  const copy = useCopy();
  const { inviteByNpub, groups } = useMarmot();
  const { pubkeyHex: ownPubkeyHex } = useNostrIdentity();
  const [selected, setSelected] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [failures, setFailures] = useState<InviteFailure[]>([]);
  const [sent, setSent] = useState(0);
  const success = sent > 0 && failures.length === 0;

  const group = groups.find(g => g.id === groupId);
  const latestGroup = useRef(group);
  useEffect(() => { latestGroup.current = group; }, [group]);

  function readEntries(current: typeof group) {
    return current
      ? selectableContactsForGroup(inviteContacts(ownPubkeyHex), { memberPubkeys: current.memberPubkeys, confirmedPubkeys })
      : [];
  }

  const entries = isOpen ? readEntries(group) : [];
  const { hasSelectable, targets } = computeSelectionState(entries, selected);
  const locked = isLoading || success;

  function toggle(key: string) {
    setSelected(targets.includes(key) ? targets.filter(k => k !== key) : [...targets, key]);
    setFailures([]);
    setSent(0);
  }

  async function handleInvite() {
    if (!targets.length || locked) return;
    setIsLoading(true);
    setFailures([]);
    setSent(0);
    try {
      const result = await submitInvites(
        targets,
        key => readEntries(latestGroup.current).some(e => e.selectable && e.contact.pubkeyHex === key),
        key => submitInvite(key, groupId, inviteByNpub, sendAnnouncement),
      );
      setFailures(result.failures);
      setSelected(result.retry);
      setSent(result.sent);
    } finally {
      setIsLoading(false);
    }
  }

  function handleClose() {
    if (isLoading) return;
    setSelected([]);
    setFailures([]);
    setSent(0);
    onClose();
  }

  useEffect(() => {
    if (!success || !isOpen) return;
    const timer = setTimeout(() => {
      setSent(0);
      onClose();
    }, 1500);
    return () => clearTimeout(timer);
  }, [success, isOpen, onClose]);

  return (
    <Modal isOpen={isOpen} onClose={handleClose} isCentered size="lg" data-testid="invite-member-modal">
      <ModalOverlay />
      <ModalContent data-testid="invite-member-modal-content">
        <ModalHeader>{copy.groups.inviteTitle}</ModalHeader>
        <LocalizedModalCloseButton isDisabled={isLoading} />
        <ModalBody>
          <VStack spacing={4} align="stretch">
            {failures.length > 0 && (
              <Alert status="error" borderRadius="md" data-testid="invite-error">
                <AlertIcon />
                <AlertDescription maxH="9rem" overflowY="auto">
                  {failures.map(({ key, error, undelivered }) => {
                    const contact = entries.find(e => e.contact.pubkeyHex === key)?.contact;
                    const message = undelivered ? copy.groups.inviteUndelivered
                      : error === 'unavailable' ? copy.groups.inviteUnavailable
                      : getErrorMessage(error, copy.groups);
                    return <Text key={key}>{contact?.nickname || truncateNpub(pubkeyToNpub(key))} — {message}</Text>;
                  })}
                </AlertDescription>
              </Alert>
            )}
            {sent > 0 && (
              <Alert status="success" borderRadius="md" data-testid={success ? 'invite-success' : 'invite-partial-success'}>
                <AlertIcon />
                <AlertDescription>{copy.groups.inviteSuccess(sent)}</AlertDescription>
              </Alert>
            )}
            {hasSelectable ? (
              <Box>
                <Text fontWeight="medium" mb={2}>
                  {copy.groups.inviteContactLabel}
                </Text>
                <VStack
                  align="stretch"
                  spacing={2}
                  maxH="320px"
                  overflowY="auto"
                  data-testid="invite-contact-list"
                >
                  {entries.map((entry) => {
                    const isSelected = targets.includes(entry.contact.pubkeyHex);
                    const enabled = entry.selectable && !locked;
                    const fallbackName = truncateNpub(pubkeyToNpub(entry.contact.pubkeyHex));
                    const reasonText = getInviteReasonText(entry.disabledReason, copy.groups);
                    return (
                      <Box
                        key={entry.contact.pubkeyHex}
                        data-testid={`invite-contact-row-${entry.contact.pubkeyHex}`}
                        role="button"
                        aria-pressed={entry.selectable ? isSelected : undefined}
                        aria-disabled={!enabled}
                        tabIndex={enabled ? 0 : -1}
                        p={3}
                        borderWidth="1px"
                        borderRadius="lg"
                        borderColor={isSelected ? 'brand.400' : 'borderSubtle'}
                        boxShadow={isSelected ? '0 0 0 2px var(--chakra-colors-brand-400)' : undefined}
                        bg="surfaceBg"
                        transition="all 0.15s"
                        cursor={enabled ? 'pointer' : 'not-allowed'}
                        _hover={enabled ? { borderColor: 'brand.400', bg: 'surfaceMutedBg' } : undefined}
                        {...(enabled
                          ? {
                              onClick: () => toggle(entry.contact.pubkeyHex),
                              onKeyDown: (e: React.KeyboardEvent) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  toggle(entry.contact.pubkeyHex);
                                }
                              },
                            }
                          : {})}
                      >
                        <Flex align="center" justify="space-between" gap={2}>
                          <ProfileSummary
                            profile={{ nickname: entry.contact.nickname, avatar: entry.contact.avatar }}
                            fallbackName={fallbackName}
                            size="sm"
                          />
                          {isSelected && <Text aria-hidden="true" color="brand.400">✓</Text>}
                          {reasonText && (
                            <Text fontSize="xs" color="textMuted" flexShrink={0}>
                              {reasonText}
                            </Text>
                          )}
                        </Flex>
                      </Box>
                    );
                  })}
                </VStack>
              </Box>
            ) : (
              <VStack align="stretch" spacing={2} data-testid="invite-guidance-state">
                <Text fontSize="sm" color="textMuted">
                  {copy.groups.inviteGuidanceMessage}
                </Text>
                <NextLink href="/contacts" passHref legacyBehavior>
                  <Button as="a" variant="link" size="sm" alignSelf="flex-start" data-testid="invite-guidance-link">
                    {copy.groups.inviteGuidanceLink}
                  </Button>
                </NextLink>
              </VStack>
            )}
          </VStack>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" mr={3} onClick={handleClose} isDisabled={isLoading}>
            {copy.groups.cancel}
          </Button>
          <Button
            onClick={() => void handleInvite()}
            isLoading={isLoading}
            isDisabled={!targets.length || locked}
            data-testid="invite-submit-btn"
          >
            {targets.length > 1 ? copy.groups.inviteMultiple(targets.length) : copy.groups.inviteSubmit}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
