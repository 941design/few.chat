import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Modal,
  ModalOverlay,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  ModalCloseButton,
  Box,
  Button,
  FormControl,
  FormLabel,
  Image,
  Input,
  Spinner,
  VStack,
  Text,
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
import { generateQrDataUrl } from '@/src/lib/qr';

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
  // Transient label shown on the Copy button itself after a copy attempt —
  // replaces the former floating toast. Auto-reverts to 'idle' after 2s.
  const [copyFeedback, setCopyFeedback] = useState<'idle' | 'copied' | 'error'>('idle');
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [loadingQr, setLoadingQr] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);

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

  // Render the invite link as a QR so it can be handed over in person by
  // scanning, without routing it through a messenger — the same affordance the
  // contact card gets in NpubQrModal. The URL stays visible below the QR: it
  // is what the Copy button puts on the clipboard, and it is the only usable
  // form of the link when QR generation fails.
  useEffect(() => {
    if (!isOpen || !inviteUrl || !ready) {
      setQrDataUrl(null);
      setLoadingQr(false);
      setQrError(null);
      return;
    }

    let cancelled = false;

    async function generate() {
      setLoadingQr(true);
      setQrError(null);

      try {
        const dataUrl = await generateQrDataUrl(inviteUrl, 'L', 640);
        if (!cancelled) setQrDataUrl(dataUrl);
      } catch (err) {
        if (!cancelled) {
          setQrError(copy.groups.qrGenerationError);
          console.error('[GenerateInviteLinkModal] QR generation failed:', err);
        }
      } finally {
        if (!cancelled) setLoadingQr(false);
      }
    }

    void generate();

    return () => {
      cancelled = true;
    };
  }, [isOpen, inviteUrl, ready, copy.groups.qrGenerationError]);

  // Safe outside the session: a label write is local presentation state of an already-stored record and touches no link key
  // material or admission state, so it needs no lease-guarded session action.
  async function persistLabel() {
    if (ready && ownerPubkey) await updateInviteLinkLabel(nonce, label.trim() || undefined, ownerPubkey);
  }

  // Revert the button's transient copied/error label back to its resting state
  // a couple seconds after a copy attempt.
  useEffect(() => {
    if (copyFeedback === 'idle') return;
    const timer = setTimeout(() => setCopyFeedback('idle'), 2000);
    return () => clearTimeout(timer);
  }, [copyFeedback]);

  async function handleCopy() {
    try {
      await persistLabel();
      await navigator.clipboard.writeText(inviteUrl);
      setCopyFeedback('copied');
    } catch {
      setCopyFeedback('error');
    }
  }

  async function handleClose() {
    try { await persistLabel(); } catch (error) {
      console.error('[GenerateInviteLinkModal] Failed to save label:', error instanceof Error ? error.name : 'unknown');
    }
    setLabel('');
    setCopyFeedback('idle');
    onClose();
  }

  return (
    <Modal isOpen={isOpen} onClose={() => void handleClose()} isCentered>
      <ModalOverlay />
      <ModalContent data-testid="generate-invite-link-modal">
        <ModalHeader>{copy.groups.inviteLinkTitle}</ModalHeader>
        <ModalCloseButton />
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
            </FormControl>

            {qrError && (
              <Alert status="error" borderRadius="md">
                <AlertIcon />
                <AlertDescription>{qrError}</AlertDescription>
              </Alert>
            )}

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
              <Box
                minH="240px"
                borderRadius="lg"
                borderWidth="1px"
                borderColor="borderSubtle"
                bg="surfaceMutedBg"
                display="flex"
                alignItems="center"
                justifyContent="center"
                p={4}
              >
                {loadingQr && <Spinner />}
                {!loadingQr && qrDataUrl && (
                  <Image
                    src={qrDataUrl}
                    alt={inviteUrl}
                    maxW="300px"
                    w="100%"
                    h="auto"
                    sx={{ imageRendering: 'pixelated' }}
                    data-testid="invite-link-qr-image"
                  />
                )}
              </Box>
            )}

            {ready && <Text
              fontSize="xs"
              wordBreak="break-all"
              p={2}
              bg="surfaceBg"
              borderRadius="md"
              data-testid="invite-link-url"
            >
              {inviteUrl}
            </Text>}
          </VStack>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="ghost"
            mr={3}
            onClick={() => void handleClose()}
          >
            {copy.groups.cancel}
          </Button>
          <Button
            onClick={() => void handleCopy()}
            isDisabled={!ready || !inviteUrl}
            data-testid="invite-link-copy-btn"
          >
            {copyFeedback === 'copied'
              ? copy.groups.inviteLinkCopied
              : copyFeedback === 'error'
                ? copy.groups.inviteLinkCopyError
                : copy.groups.inviteLinkCopy}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
