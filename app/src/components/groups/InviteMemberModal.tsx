import React from 'react';
import { Button, Text, VStack } from '@chakra-ui/react';
import InvitePicker from './InvitePicker';
import NextLink from 'next/link';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot, type GroupActionResult } from '@/src/context/MarmotContext';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { listContacts, selectableContactsForGroup } from '@/src/lib/contacts';
import { pubkeyToNpub, truncateNpub } from '@/src/lib/nostrKeys';
import ProfileSummary from '@/src/components/ProfileSummary';

type InviteMemberModalProps = {
  isOpen: boolean;
  onClose: () => void;
  groupId: string;
  sendAnnouncement?: (content: string) => Promise<void>;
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

export default function InviteMemberModal({ isOpen, onClose, groupId, sendAnnouncement }: InviteMemberModalProps) {
  const copy = useCopy();
  const { inviteByNpub, groups } = useMarmot();
  const { pubkeyHex: ownPubkeyHex } = useNostrIdentity();
  if (!isOpen) return null;
  const group = groups.find(g => g.id === groupId);
  const readEntries = () => group
    ? selectableContactsForGroup(listContacts(ownPubkeyHex, { includeArchived: true }), group)
    : [];
  const candidates = readEntries().map(({ contact, selectable }) => {
    const fallbackName = truncateNpub(pubkeyToNpub(contact.pubkeyHex));
    return {
      key: contact.pubkeyHex,
      label: contact.nickname || fallbackName,
      selectable,
      reason: selectable ? null : copy.groups.inviteReasonPendingConfirmation,
      content: (
        <ProfileSummary
          profile={{ nickname: contact.nickname, avatar: contact.avatar }}
          fallbackName={fallbackName}
          size="sm"
        />
      ),
    };
  });

  return (
    <InvitePicker
      kind="contact"
      title={copy.groups.inviteTitle}
      prompt={copy.groups.inviteContactLabel}
      unavailable={copy.groups.inviteUnavailable}
      candidates={candidates}
      isEligible={key => readEntries().some(e => e.selectable && e.contact.pubkeyHex === key)}
      invite={key => submitInvite(key, groupId, inviteByNpub, sendAnnouncement)}
      onClose={onClose}
      guidance={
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
      }
    />
  );
}
