import React from 'react';
import { Modal, ModalBody, ModalContent, ModalHeader, ModalOverlay, Text, VStack } from '@chakra-ui/react';
import dynamic from 'next/dynamic';
import ScannerLoading from '@/src/components/ScannerLoading';
import QrCodeDisplay from '@/src/components/QrCodeDisplay';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

const NpubQrScanner = dynamic(() => import('./NpubQrScanner'), { ssr: false, loading: ScannerLoading });

/**
 * S5 (epic: contact-pairing-code, AC-UI-1) — the validity-hint render gate.
 * Exported as a pure predicate (mirrors this repo's "prop-derivation logic"
 * test convention for components the vitest environment cannot render — see
 * `memberListAdminUi.test.ts`'s doc comment) so the gating condition itself
 * is unit-tested directly, even though the DOM output is not. `shareUrl` is
 * the sole gate (matches the `shareUrl && copyButtonLabel` Copy-button gate
 * already used below): a bare-npub or group-invite display never has a
 * `shareUrl`, so this hint only ever appears on an actual pairing share card.
 */
export function shouldShowValidityHint(shareUrl: string | undefined, validityHint: string | undefined): boolean {
  return Boolean(shareUrl && validityHint);
}

type NpubQrModalProps = {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  mode: 'display' | 'scan';
  npub?: string;
  /**
   * Widened display-seam contract (epic: contact-card-exchange, story S6):
   * a pre-built, ready-to-share value (currently the full onboarding URL,
   * `https://few.chat/add#c=<payload>`, produced by the caller via
   * `encodeCard`/`buildShareUrl` — see `@/src/lib/shareCard`). When present
   * it takes priority over `npub` for BOTH the QR payload (encoded at ECC-L
   * instead of the bare-npub ECC-M) and the displayed/copyable text, and a
   * translated Copy control renders beside the abbreviated display. This component never
   * builds or parses that value itself — it only ever receives the
   * finished string, per the story's hard boundary (no signer/codec inside
   * NpubQrModal). When omitted, display mode falls back to the original
   * bare-npub-at-ECC-M behaviour unchanged, so this stays a generic value
   * renderer rather than card-specific.
   */
  shareUrl?: string;
  /** Translated label for the Copy button shown under a `shareUrl`-encoded QR. */
  copyButtonLabel?: string;
  /** Translated label shown briefly after a successful copy. */
  copiedButtonLabel?: string;
  copyErrorLabel?: string;
  /**
   * Translated copy communicating the shared code's limited validity window
   * (epic: contact-pairing-code, story S5, AC-UI-1 — e.g. "This code works
   * for about 30 minutes."). Rendered under the QR/value block only when a
   * `shareUrl`-encoded card is shown, so it never appears on the generic
   * bare-npub or group-invite uses of this modal. This component only ever
   * renders the translated string it is given — it never owns i18n or
   * derives the window itself (mirrors the `shareUrl` seam's "generic value
   * renderer" contract above).
   */
  validityHint?: string;
  qrErrorMessage: string;
  invalidPayloadMessage?: string;
  permissionDeniedMessage?: string;
  unavailableMessage?: string;
  scannerHint?: string;
  /**
   * Widened scan-seam contract (epic: contact-card-exchange, story S4): carries
   * the validated, normalised scan payload from `NpubQrScanner` — a bare npub OR
   * a contact-card onboarding link / raw card payload. Callers parse it (via
   * `parseContactCard`) when they need the decoded pubkey/profile; this modal
   * never parses card bytes itself.
   */
  onScan?: (value: string) => void;
};

export default function NpubQrModal({
  isOpen,
  onClose,
  title,
  mode,
  npub,
  shareUrl,
  copyButtonLabel,
  copiedButtonLabel,
  copyErrorLabel,
  validityHint,
  qrErrorMessage,
  invalidPayloadMessage,
  permissionDeniedMessage,
  unavailableMessage,
  scannerHint,
  onScan,
}: NpubQrModalProps) {
  const displayValue = shareUrl ?? npub;

  return (
    <Modal isOpen={isOpen} onClose={onClose} isCentered size="md">
      <ModalOverlay />
      <ModalContent data-testid={`npub-qr-modal-${mode}`}>
        <ModalHeader>{title}</ModalHeader>
        <LocalizedModalCloseButton />
        <ModalBody pb={6}>
          {mode === 'display' ? (
            <VStack spacing={4} align="stretch">
              {displayValue && (
                <QrCodeDisplay
                  key={displayValue}
                  value={displayValue}
                  isLink={Boolean(shareUrl)}
                  qrErrorMessage={qrErrorMessage}
                  imageTestId="npub-qr-image"
                  valueTestId="npub-qr-modal-value"
                  copy={shareUrl && copyButtonLabel ? {
                    label: copyButtonLabel,
                    copiedLabel: copiedButtonLabel,
                    errorLabel: copyErrorLabel,
                    testId: 'npub-qr-modal-copy-btn',
                  } : undefined}
                />
              )}
              {shouldShowValidityHint(shareUrl, validityHint) && (
                <Text fontSize="xs" color="textMuted" data-testid="npub-qr-modal-validity-hint">
                  {validityHint}
                </Text>
              )}
            </VStack>
          ) : isOpen && (
            <NpubQrScanner
              invalidPayloadMessage={invalidPayloadMessage ?? qrErrorMessage}
              permissionDeniedMessage={permissionDeniedMessage ?? qrErrorMessage}
              unavailableMessage={unavailableMessage ?? qrErrorMessage}
              hint={scannerHint ?? ''}
              onScan={(value) => {
                if (onScan) onScan(value);
              }}
            />
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
