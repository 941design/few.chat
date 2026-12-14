import React, { useEffect, useRef, useState } from 'react';
import {
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalBody,
  HStack,
  VStack,
  Text,
  Button,
  IconButton,
} from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';
import type { Copy } from '@/src/lib/i18n';
import {
  loadInviteLinks,
  isExpired,
  DAY_MS,
  toKeyFreeLinkView,
  type InviteLink,
  type InviteLinkView,
} from '@/src/lib/marmot/inviteLinkStorage';
import { initInviteExpiries } from '@/src/lib/unreadStore';
import { useMarmot } from '@/src/context/MarmotContext';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

type ManageInviteLinksModalProps = {
  isOpen: boolean;
  onClose: () => void;
  groupId: string;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/**
 * How often the modal re-derives `now` while it is open (AC-UI-8). Local to
 * this component — deliberately NOT the notifications module's sweep tick;
 * this overlay owns no dependency on the separate expiry-notification
 * module per architecture.md's module map.
 */
const TICK_MS = 60_000;

export type ExpiryDescriptor = {
  expired: boolean;
  unit: 'minutes' | 'hours';
  amount: number;
};

/**
 * Display-only mirror of inviteLinkStorage's `isExpired` timestamp fallback
 * (`expiresAt ?? createdAt + DAY_MS`, Design Decision 2); it does not model
 * `isExpired`'s stub rule (a stub is expired regardless of timestamp), so the
 * row clamps this value to `now` when `isExpired` is true. Needed because
 * `isExpired` returns only a boolean and the relative-time display needs the
 * actual timestamp; importing the shared `DAY_MS` constant keeps the
 * interval length single-sourced. This does NOT reimplement the expiry
 * gating decision — that stays on the imported `isExpired` everywhere a
 * boolean is needed.
 */
export function resolveEffectiveExpiresAt(link: Pick<InviteLink, 'expiresAt' | 'createdAt'>): number {
  return link.expiresAt ?? link.createdAt + DAY_MS;
}

/**
 * Pure, DOM-free classification of an effective expiry timestamp into a
 * relative-time descriptor. `now >= effectiveExpiresAt` decides `expired`
 * (matching `isExpired`'s own boundary); the magnitude buckets into minutes
 * (< 1h) or hours, always with a minimum displayed amount of 1 so a
 * near-boundary link never reads "0 h" / "0 min".
 */
export function describeExpiry(now: number, effectiveExpiresAt: number): ExpiryDescriptor {
  const diff = Math.abs(effectiveExpiresAt - now);
  const expired = now >= effectiveExpiresAt;
  if (diff < HOUR_MS) {
    return { expired, unit: 'minutes', amount: Math.max(1, Math.round(diff / MINUTE_MS)) };
  }
  return { expired, unit: 'hours', amount: Math.max(1, Math.round(diff / HOUR_MS)) };
}

/** Maps a descriptor to the matching Copy function call. */
export function expiryDescriptorToCopy(copy: Copy['groups'], descriptor: ExpiryDescriptor): string {
  if (descriptor.expired) {
    return descriptor.unit === 'minutes'
      ? copy.manageLinksExpiredMinutesAgo(descriptor.amount)
      : copy.manageLinksExpiredHoursAgo(descriptor.amount);
  }
  return descriptor.unit === 'minutes'
    ? copy.manageLinksExpiresInMinutes(descriptor.amount)
    : copy.manageLinksExpiresInHours(descriptor.amount);
}

/** Locale date-time string for a row's creation timestamp (AC-UI-1). */
export function formatCreatedAt(createdAt: number): string {
  return new Date(createdAt).toLocaleString();
}

/** Pure mapping from the expired boolean to the row's distinct style props (AC-UI-3). */
export function rowStyleFor(expired: boolean): { opacity?: number; textDecoration?: string } {
  return expired ? { opacity: 0.55, textDecoration: 'line-through' } : {};
}

/** Empty-state predicate (AC-UI-7). */
export function isEmptyLinksList(links: ReadonlyArray<unknown>): boolean {
  return links.length === 0;
}

/**
 * Which rows show the "could not be removed" message: a failed removal adds its nonce, a retry, a success or a dropped row
 * clears it. Returns the same set when nothing changes.
 */
export function nextDeleteFailures(current: ReadonlySet<string>, nonce: string, failed: boolean): ReadonlySet<string> {
  if (current.has(nonce) === failed) return current;
  const next = new Set(current);
  if (failed) next.add(nonce);
  else next.delete(nonce);
  return next;
}

export default function ManageInviteLinksModal({
  isOpen,
  onClose,
  groupId,
}: ManageInviteLinksModalProps) {
  const copy = useCopy();
  const { accountPubkey, removeInviteLink } = useMarmot();
  const scope = accountPubkey ? `${accountPubkey}:${groupId}` : null;
  const [loaded, setLoaded] = useState<{ scope: string; links: InviteLinkView[] }>();
  const links = loaded?.scope === scope ? loaded.links : [];
  const [now, setNow] = useState<number>(() => Date.now());
  const [confirmingNonce, setConfirmingNonce] = useState<string | null>(null);
  // Nonces whose deletion is running. The ref blocks a double click synchronously (state would only update
  // on the next render); the state disables the button.
  const deletingRef = useRef<Set<string>>(new Set());
  const [deletingNonces, setDeletingNonces] = useState<ReadonlySet<string>>(new Set());
  const [failedNonces, setFailedNonces] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let active = true;
    setConfirmingNonce(null);
    if (isOpen && accountPubkey && scope) {
      void loadInviteLinks(groupId, accountPubkey).then((rows) => {
        if (active) setLoaded({ scope, links: rows.map(toKeyFreeLinkView) });
      }).catch(console.warn);
    }
    return () => { active = false; };
  }, [isOpen, groupId, accountPubkey, scope]);

  // AC-UI-8: while the modal is open, re-derive `now` on a local interval so
  // a row flips to the expired treatment in place, without remounting.
  useEffect(() => {
    if (!isOpen) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [isOpen]);

  function dropRowLocally(nonce: string) {
    setLoaded((prev) => prev && prev.scope === scope ? { ...prev, links: prev.links.filter((l) => l.nonce !== nonce) } : prev);
    setFailedNonces((prev) => nextDeleteFailures(prev, nonce, false));
    setConfirmingNonce((current) => (current === nonce ? null : current));
    // The deleted link may have contributed an unread expiry badge. Re-derive
    // the inviteExpiries slice from the now-current persisted flags so the bell
    // updates immediately, instead of showing a stale expiry until the next
    // periodic sweep/derive cycle.
    void initInviteExpiries(Date.now());
  }

  async function handleConfirmDelete(nonce: string) {
    if (deletingRef.current.has(nonce)) return;
    deletingRef.current.add(nonce);
    setDeletingNonces(new Set(deletingRef.current));
    setFailedNonces((prev) => nextDeleteFailures(prev, nonce, false));
    try {
      // The record is removed locally first and the row drops at once (`onRemoved`); the link-key NIP-09
      // deletion (AC-KEY-5) is then published from the in-memory key without delaying the UI.
      // The session action also records the deletion tombstone and sends `link-deleted` to the other admins.
      await removeInviteLink({ nonce, onRemoved: () => dropRowLocally(nonce) });
    } catch (error) {
      // The removal itself failed (e.g. the session is no longer writable): the row stays so the admin can retry, and
      // the row says so. Name only in the log, never the chain.
      setFailedNonces((prev) => nextDeleteFailures(prev, nonce, true));
      console.error('[ManageInviteLinksModal] Failed to delete invite link:', error instanceof Error ? error.name : 'unknown');
    } finally {
      deletingRef.current.delete(nonce);
      setDeletingNonces(new Set(deletingRef.current));
    }
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} isCentered>
      <ModalOverlay />
      <ModalContent data-testid="manage-invite-links-modal">
        <ModalHeader>{copy.groups.manageLinksTitle}</ModalHeader>
        <LocalizedModalCloseButton />
        <ModalBody pb={6}>
          {isEmptyLinksList(links) ? (
            <Text fontSize="sm" color="textMuted" data-testid="manage-invite-links-empty">
              {copy.groups.manageLinksEmpty}
            </Text>
          ) : (
            <VStack spacing={3} align="stretch">
              {links.map((link) => {
                const expired = isExpired(link, now);
                // An expired-record stub is expired whatever its stored expiresAt (D-S8),
                // so clamp the displayed expiry to `now`: the text then reads
                // "expired", never "Expires in", agreeing with `isExpired`.
                const effectiveExpiresAt = resolveEffectiveExpiresAt(link);
                const descriptor = describeExpiry(now, expired ? Math.min(effectiveExpiresAt, now) : effectiveExpiresAt);
                const usageCount = link.usageCount ?? 0;
                return (
                  <HStack
                    key={link.nonce}
                    justify="space-between"
                    p={2}
                    bg="surfaceBg"
                    borderRadius="md"
                    data-testid={`invite-link-row-${link.nonce}`}
                    {...rowStyleFor(expired)}
                  >
                    <VStack align="start" spacing={0}>
                      <HStack spacing={2}>
                        <Text fontSize="sm" fontWeight="medium">
                          {link.label || copy.groups.manageLinksUntitled}
                        </Text>
                        {expired && (
                          <Text
                            fontSize="xs"
                            fontWeight="bold"
                            color="red.400"
                            data-testid={`invite-link-expired-marker-${link.nonce}`}
                          >
                            {copy.groups.manageLinksExpiredMarker}
                          </Text>
                        )}
                      </HStack>
                      <Text fontSize="xs" color="textMuted">
                        {copy.groups.manageLinksCreatedAt(formatCreatedAt(link.createdAt))}
                      </Text>
                      <Text fontSize="xs" color="textMuted">
                        {expiryDescriptorToCopy(copy.groups, descriptor)}
                      </Text>
                      <Text fontSize="xs" color="textMuted">
                        {copy.groups.manageLinksUsageCount(usageCount)}
                      </Text>
                      {failedNonces.has(link.nonce) && (
                        <Text fontSize="xs" color="red.400" role="alert" data-testid={`invite-link-delete-error-${link.nonce}`}>
                          {copy.groups.manageLinksRemoveFailed}
                        </Text>
                      )}
                    </VStack>
                    {confirmingNonce === link.nonce ? (
                      <HStack spacing={2}>
                        <Text fontSize="xs">{copy.groups.manageLinksRemoveConfirm}</Text>
                        <Button
                          size="md"
                          variant="ghost"
                          onClick={() => setConfirmingNonce(null)}
                          data-testid={`invite-link-delete-cancel-${link.nonce}`}
                        >
                          {copy.groups.cancel}
                        </Button>
                        <Button
                          size="md"
                          colorScheme="danger"
                          onClick={() => void handleConfirmDelete(link.nonce)}
                          isLoading={deletingNonces.has(link.nonce)}
                          isDisabled={deletingNonces.has(link.nonce)}
                          data-testid={`invite-link-delete-confirm-${link.nonce}`}
                        >
                          {copy.groups.manageLinksRemoveConfirmButton}
                        </Button>
                      </HStack>
                    ) : (
                      <IconButton
                        aria-label={copy.groups.manageLinksRemoveButtonLabel}
                        icon={<TrashIcon />}
                        size="sm"
                        variant="ghost"
                        colorScheme="danger"
                        onClick={() => setConfirmingNonce(link.nonce)}
                        data-testid={`invite-link-delete-${link.nonce}`}
                      />
                    )}
                  </HStack>
                );
              })}
            </VStack>
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </svg>
  );
}
