import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Button,
  FormControl,
  FormLabel,
  Input,
  VStack,
  Alert,
  AlertIcon,
  AlertDescription,
} from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { generateNonce } from '@/src/lib/marmot/inviteLinkGeneration';
import { updateInviteLinkLabel } from '@/src/lib/marmot/inviteLinkStorage';
import { LinkKeyPublishError } from '@/src/lib/marmot/linkAdmission/linkKey';
import { decideLinkCreation, isLinkCreationStillAllowed } from '@/src/lib/marmot/linkAdmission/creationDecision';
import QrCodeDisplay from '@/src/components/QrCodeDisplay';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

type GenerateInviteLinkModalProps = {
  isOpen: boolean;
  onClose: () => void;
  groupId: string;
  groupName: string;
  ownerPubkey?: string;
};

export default function GenerateInviteLinkModal({
  isOpen,
  onClose,
  groupId,
  groupName,
  ownerPubkey,
}: GenerateInviteLinkModalProps) {
  const copy = useCopy();
  const { npub } = useNostrIdentity();
  const { ready: sessionReady, createInviteLink } = useMarmot();
  const [label, setLabel] = useState('');
  // The finished link: set only after the link-key 10050 is acknowledged AND the record is stored (AC-KEY-2),
  // so no URL exists for a link that peers cannot reach.
  const [created, setCreated] = useState<{ nonce: string; url: string; ownerPubkey: string } | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [publishError, setPublishError] = useState(false);
  const [labelSaveError, setLabelSaveError] = useState(false);

  const nonce = useMemo(() => (isOpen ? generateNonce() : ''), [isOpen]);

  const ready = !!nonce && created?.nonce === nonce && created.ownerPubkey === ownerPubkey;
  const inviteUrl = ready ? created.url : '';

  // The link must be reachable and stored before either its URL or QR can be shared. The session action
  // (`createInviteLink`) owns the whole path: a fresh link keypair (AC-KEY-1), the link-key 10050 published over the
  // session's relays and acknowledged, the record (with the link private key and relay set) stored, the URL built, and
  // `link-created` sent to the other admins. The dialog never sees the key. The action changes identity whenever the
  // session object does; a re-run must not publish a second link-key event (AC-KEY-5: the first acknowledged 10050 is
  // never replaced), so the effect keys on the nonce only and reads the action through a ref.
  const ports = useRef({ createInviteLink });
  ports.current = { createInviteLink };
  // Cleared on unmount, not only when the dialog closes: a link nobody saw must not be stored after navigation.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // Binding for the insert: the write is refused (inside the per-nonce lock) once the dialog is no longer open on
  // this nonce, or its account or session is no longer the one that started the creation.
  const sessionBinding = useRef({ sessionReady, ownerPubkey });
  sessionBinding.current = { sessionReady, ownerPubkey };
  const startedNonce = useRef('');
  const currentNonce = useRef(nonce);
  currentNonce.current = nonce;

  useEffect(() => {
    const decision = decideLinkCreation({
      isOpen, nonce, startedNonce: startedNonce.current, npub, ownerPubkey, sessionReady,
    });
    if (decision.action === 'skip' || !npub || !ownerPubkey) return;
    startedNonce.current = nonce;
    setSaveError(false);
    setPublishError(false);
    void ports.current.createInviteLink({
      nonce, groupId, groupName, adminNpub: npub,
      isStillWanted: (candidate) => isLinkCreationStillAllowed(
        { ...sessionBinding.current, currentNonce: currentNonce.current, mounted: mounted.current },
        { nonce, candidateOwnerPubkey: candidate.ownerPubkey },
      ),
    })
      .then(({ url }) => { if (currentNonce.current === nonce) setCreated({ nonce, url, ownerPubkey }); })
      .catch((error) => {
        // Log the failure class only: the error chain must never carry link key material into a log.
        console.error('[GenerateInviteLinkModal] Failed to create invitation:', error instanceof Error ? error.name : 'unknown');
        if (currentNonce.current !== nonce) return;
        if (error instanceof LinkKeyPublishError) setPublishError(true);
        else setSaveError(true);
      });
  }, [isOpen, nonce, npub, ownerPubkey, groupId, groupName, sessionReady]);

  // Safe outside the session: a label write is local presentation state of an already-stored record and touches no link key
  // material or admission state, so it needs no lease-guarded session action.
  async function persistLabel() {
    if (ready && ownerPubkey) await updateInviteLinkLabel(nonce, label.trim() || undefined, ownerPubkey);
  }

  async function saveLabelAfterCopy() {
    setLabelSaveError(false);
    try { await persistLabel(); } catch {
      if (currentNonce.current === nonce) setLabelSaveError(true);
    }
  }

  async function handleClose() {
    try { await persistLabel(); } catch (error) {
      console.error('[GenerateInviteLinkModal] Failed to save label:', error instanceof Error ? error.name : 'unknown');
    }
    setLabel('');
    setLabelSaveError(false);
    onClose();
  }

  return (
    <Modal isOpen={isOpen} onClose={() => void handleClose()} isCentered>
      <ModalOverlay />
      <ModalContent data-testid="generate-invite-link-modal">
        <ModalHeader>{copy.groups.inviteLinkTitle}</ModalHeader>
        <LocalizedModalCloseButton />
        <ModalBody>
          <VStack spacing={4} align="stretch">
            {!npub && (
              <Alert status="warning" borderRadius="md">
                <AlertIcon />
                <AlertDescription>{copy.identity.notReady}</AlertDescription>
              </Alert>
            )}

            <FormControl>
              <FormLabel>{copy.groups.inviteLinkLabelField}</FormLabel>
              <Input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={copy.groups.inviteLinkLabelPlaceholder}
                data-testid="invite-link-label-input"
                bg="surfaceBg"
              />
              {labelSaveError && (
                <Alert status="error" borderRadius="md" mt={2}>
                  <AlertIcon />
                  <AlertDescription>{copy.groups.inviteLinkLabelSaveError}</AlertDescription>
                </Alert>
              )}
            </FormControl>

            {publishError && (
              <Alert status="error" borderRadius="md" data-testid="invite-link-publish-error">
                <AlertIcon />
                <AlertDescription>{copy.groups.inviteLinkPublishError}</AlertDescription>
              </Alert>
            )}

            {saveError && (
              <Alert status="error" borderRadius="md">
                <AlertIcon />
                <AlertDescription>{copy.groups.inviteLinkSaveError}</AlertDescription>
              </Alert>
            )}

            {inviteUrl && ready && (
              <QrCodeDisplay
                key={inviteUrl}
                value={inviteUrl}
                isLink
                qrErrorMessage={copy.groups.qrGenerationError}
                qrWidth={640}
                imageTestId="invite-link-qr-image"
                valueTestId="invite-link-url"
                copy={{
                  label: copy.groups.inviteLinkCopy,
                  copiedLabel: copy.groups.inviteLinkCopied,
                  errorLabel: copy.groups.inviteLinkCopyError,
                  testId: 'invite-link-copy-btn',
                  onCopy: () => void saveLabelAfterCopy(),
                }}
              />
            )}
          </VStack>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" onClick={() => void handleClose()}>
            {copy.groups.cancel}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
