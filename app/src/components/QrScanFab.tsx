import React, { useCallback, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertIcon,
  Box,
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalOverlay,
  Text,
} from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useCopy } from '@/src/context/LanguageContext';
import ThemeIcon from '@/src/components/ThemeIcon';
import NpubQrScanner from '@/src/components/groups/NpubQrScanner';
import { resolveScanDestination } from '@/src/lib/qr';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

/** All entry points must pass raw URLs through the same card and invite resolver. */
export default function QrScanFab({ placement = 'tab' }: { placement?: 'tab' | 'contacts' | 'groups' }) {
  const copy = useCopy();
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);
  const [rejected, setRejected] = useState(false);

  const handleOpen = useCallback(() => {
    setRejected(false);
    setIsOpen(true);
  }, []);

  const handleClose = useCallback(() => {
    setIsOpen(false);
    setRejected(false);
  }, []);

  const handleRawScan = useCallback(
    (raw: string): boolean => {
      const destination = resolveScanDestination(raw);
      if (destination) {
        setRejected(false);
        setIsOpen(false);
        // Scanning a card link while already sitting on /add must re-run
        // add.tsx's deep-link effect (gated on `settledRef`, deps excl. the
        // hash) from a clean mount, or the modal closes with nothing else
        // happening (gate-remediation Finding 1). A bare hash change never
        // does that: a same-document hash navigation doesn't remount the
        // page, and the effect's deps deliberately exclude the hash, so it
        // never re-runs on its own. The /groups same-page case does NOT
        // need this: pages/groups.tsx reads `router.query.join/.admin/.name`
        // inline in render (no settled ref), so a query-changing
        // `router.push` while already on /groups re-renders and picks up
        // the new invite normally.
        //
        // Gate-remediation Finding B (epic mobile-qr-scanner): whether
        // `assign(destination)` alone triggers a real document reload
        // depends entirely on whether `destination`'s path is BYTE-IDENTICAL
        // to the live `window.location.pathname` — the browser treats any
        // difference (including a bare trailing slash, e.g. live `/add/`
        // vs. destination `/add#c=...`) as a genuine cross-document
        // navigation, and only an exact match as a same-document,
        // never-reloading hash change. Today `destination` has no trailing
        // slash while `trailingSlash: true` normalizes the live URL to
        // `/add/`, so `assign()` alone happens to force a real navigation —
        // but that's incidental to the current string shapes, not to *why*
        // this branch exists, and it would silently break (dead-end again)
        // if `destination` is ever canonicalized to `/add/#c=...`. Compare
        // the live pathname (captured before navigating) against the
        // destination's parsed pathname and force `reload()` ourselves only
        // in the exact-match case. Calling `reload()` unconditionally is
        // NOT safe: verified empirically that when the paths genuinely
        // differ, `assign()` already kicks off an async cross-document
        // navigation, and an immediate `reload()` races it and reloads the
        // OLD document instead — silently cancelling the intended
        // navigation to the new invite.
        if (router.pathname === '/add' && destination.startsWith('/add')) {
          const currentPath = window.location.pathname;
          const destinationPath = new URL(destination, window.location.href).pathname;
          window.location.assign(destination);
          if (destinationPath === currentPath) {
            window.location.reload();
          }
        } else {
          void router.push(destination);
        }
        return true;
      }
      setRejected(true);
      return false;
    },
    [router],
  );

  return (
    <>
      {placement !== 'tab' ? (
        <Button
          display="var(--inline-scan-display, inline-flex)"
          variant="outline"
          colorScheme="brand"
          leftIcon={<ThemeIcon name="scan" size={18} aria-hidden />}
          onClick={handleOpen}
        >
          {placement === 'groups' ? copy.scanner.scanInvitationLink : copy.scanner.scanContactCard}
        </Button>
      ) : (
        <Box as="li" flex="1">
          <Box
            as="button"
            type="button"
            onClick={handleOpen}
            aria-label={copy.scanner.fabAriaLabel}
            data-testid="qr-scan-fab"
            display="flex"
            flexDirection="column"
            alignItems="center"
            justifyContent="center"
            gap={0.5}
            py="var(--tab-padding, 0.5rem)"
            minH="44px"
            w="100%"
            bg="transparent"
            color="textMuted"
            _hover={{ color: 'brand.500' }}
            _active={{ color: 'brand.500' }}
          >
            <ThemeIcon name="scan" size={22} aria-hidden />
            <Text fontSize="2xs">{copy.scanner.tabLabel}</Text>
          </Box>
        </Box>
      )}

      <Modal isOpen={isOpen} onClose={handleClose} isCentered>
        <ModalOverlay />
        {/* No visible header or hint text: a live camera viewfinder is a
            self-explanatory "scan" affordance (project UI rule — keep info
            texts to a minimum). `aria-label` keeps the dialog an accessible
            name for screen readers without rendering a heading. */}
        <ModalContent
          data-testid="qr-scan-fab-modal"
          aria-label={copy.scanner.title}
          maxW="55vw"
          my={0}
          overflow="hidden"
        >
          <LocalizedModalCloseButton
            zIndex={2}
            color="white"
            bg="blackAlpha.700"
            _hover={{ bg: 'blackAlpha.900' }}
          />
          <ModalBody p={0}>
            {rejected && (
              <Alert status="warning" position="absolute" bottom={0} zIndex={1} data-testid="qr-scan-unrecognised">
                <AlertIcon />
                <AlertDescription>{copy.scanner.unrecognisedLink}</AlertDescription>
              </Alert>
            )}
            <NpubQrScanner
              height="55dvh"
              invalidPayloadMessage={copy.scanner.unrecognisedLink}
              permissionDeniedMessage={copy.scanner.permissionDenied}
              unavailableMessage={copy.scanner.unavailable}
              startingMessage={copy.scanner.startingCamera}
              onRawScan={handleRawScan}
            />
          </ModalBody>
        </ModalContent>
      </Modal>
    </>
  );
}
