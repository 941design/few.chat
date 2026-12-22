import React, { useEffect, useRef, useState } from 'react';
import ThemeIcon from '@/src/components/ThemeIcon';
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
import { useCopy } from '@/src/context/LanguageContext';
import type { GroupActionResult } from '@/src/context/MarmotContext';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

export function computeSelectionState(
  entries: readonly { key: string; selectable: boolean }[],
  selected: readonly string[],
) {
  const eligible = new Set(entries.filter(e => e.selectable).map(e => e.key));
  return {
    hasSelectable: eligible.size > 0,
    targets: selected.filter(key => eligible.has(key)),
  };
}

type InviteFailure = { key: string } & Pick<GroupActionResult, 'error' | 'reason' | 'undelivered'>;

export async function submitInvites(
  targets: readonly string[],
  isEligible: (key: string) => boolean,
  invite: (key: string) => Promise<GroupActionResult>,
) {
  const failures: InviteFailure[] = [];
  // Membership and contact permissions can change between invitations.
  for (const key of targets) {
    try {
      if (!isEligible(key)) {
        failures.push({ key, error: 'unavailable' });
        continue;
      }
      const result = await invite(key);
      if (!result.ok) {
        const { error, reason, undelivered } = result;
        failures.push({ key, error, reason, undelivered });
      }
    } catch {
      failures.push({ key });
    }
  }
  const retry = failures.filter(f => !f.undelivered && f.error !== 'unavailable').map(f => f.key);
  return { failures, retry, sent: targets.length - failures.length };
}

export function getErrorMessage(
  { error, reason }: Pick<GroupActionResult, 'error' | 'reason'>,
  copy: {
    inviteErrorInvalidNpub: string;
    inviteErrorNoKeyPackage: string;
    inviteErrorOffline: string;
    inviteErrorTimeout: string;
    inviteErrorGeneric: string;
  },
): string {
  switch (error) {
    case 'no usable key package':
      if (reason === 'none-found') return copy.inviteErrorNoKeyPackage;
      if (reason === 'timed-out') return copy.inviteErrorTimeout;
      return copy.inviteErrorGeneric;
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

type InvitePickerProps = {
  kind: 'contact' | 'group';
  finalFocusRef?: React.RefObject<HTMLElement>;
  title: string;
  prompt: string;
  unavailable: string;
  guidance: React.ReactNode;
  candidates: {
    key: string;
    label: string;
    content: React.ReactNode;
    selectable: boolean;
    reason?: string | null;
  }[];
  isEligible: (key: string) => boolean;
  invite: (key: string) => Promise<GroupActionResult>;
  onClose: () => void;
};

// Mount a fresh picker per session. Keep it mounted while the candidate list
// shrinks so the last successful invitation still has a visible confirmation.
export default function InvitePicker(props: InvitePickerProps) {
  const { kind, title, prompt, unavailable, guidance, candidates, invite, onClose } = props;
  const copy = useCopy();
  const latest = useRef<InvitePickerProps | null>(props);
  useEffect(() => {
    latest.current = props;
    return () => { latest.current = null; };
  }, [props]);
  const [selected, setSelected] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [failures, setFailures] = useState<(InviteFailure & { label: string })[]>([]);
  const [sent, setSent] = useState(0);
  const success = sent > 0 && failures.length === 0;

  const { hasSelectable, targets } = computeSelectionState(candidates, selected);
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
        key => latest.current?.isEligible(key) ?? false,
        invite,
      );
      setFailures(result.failures.map(f => ({ ...f, label: candidates.find(c => c.key === f.key)!.label })));
      setSelected(result.retry);
      setSent(result.sent);
    } finally {
      setIsLoading(false);
    }
  }

  function handleClose() {
    if (!isLoading) onClose();
  }

  useEffect(() => {
    if (!success) return;
    const timer = setTimeout(onClose, 1500);
    return () => clearTimeout(timer);
  }, [success, onClose]);

  return (
    <Modal isOpen finalFocusRef={props.finalFocusRef} onClose={handleClose} isCentered size="lg">
      <ModalOverlay />
      <ModalContent data-testid={kind === 'contact' ? 'invite-member-modal-content' : 'invite-group-modal-content'}>
        <ModalHeader pe={12} overflowWrap="anywhere">{title}</ModalHeader>
        <LocalizedModalCloseButton isDisabled={isLoading} />
        <ModalBody>
          <VStack spacing={4} align="stretch">
            {failures.length > 0 && (
              <Alert status="error" borderRadius="md" data-testid="invite-error">
                <AlertIcon />
                <AlertDescription maxH="9rem" overflowY="auto" overflowWrap="anywhere">
                  {failures.map(failure => {
                    const { key, error, undelivered, label } = failure;
                    const message = undelivered ? copy.groups.inviteUndelivered
                      : error === 'unavailable' ? unavailable
                      : getErrorMessage(failure, copy.groups);
                    return <Text key={key}>{label} — {message}</Text>;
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
                  {prompt}
                </Text>
                <VStack
                  align="stretch"
                  spacing={2}
                  maxH="320px"
                  overflowY="auto"
                  data-testid={`invite-${kind}-list`}
                >
                  {candidates.map((entry) => {
                    const isSelected = targets.includes(entry.key);
                    const enabled = entry.selectable && !locked;
                    const reasonText = entry.reason;
                    return (
                      <Box
                        key={entry.key}
                        data-testid={`invite-${kind}-row-${entry.key}`}
                        as="button"
                        type="button"
                        disabled={!enabled}
                        textAlign="left"
                        aria-pressed={entry.selectable ? isSelected : undefined}
                        p={3}
                        borderWidth="1px"
                        borderRadius="lg"
                        borderColor={isSelected ? 'actionText' : 'borderSubtle'}
                        boxShadow={isSelected ? '0 0 0 2px var(--chakra-colors-actionText)' : undefined}
                        bg="surfaceBg"
                        transition="all 0.15s"
                        cursor={enabled ? 'pointer' : 'not-allowed'}
                        _hover={enabled ? { borderColor: 'actionText', bg: 'surfaceMutedBg' } : undefined}
                        onClick={() => toggle(entry.key)}
                      >
                        <Flex align="center" justify="space-between" gap={2}>
                          {entry.content}
                          {isSelected && <ThemeIcon name="tick" size={16} aria-hidden />}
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
            ) : !isLoading && !sent && !failures.length ? guidance : null}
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
