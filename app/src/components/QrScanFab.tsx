import React, { useCallback, useState } from 'react';
import {
  Box,
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalOverlay,
  Text,
} from '@chakra-ui/react';
import dynamic from 'next/dynamic';
import { useCopy } from '@/src/context/LanguageContext';
import ScannerLoading from './ScannerLoading';
import ThemeIcon from '@/src/components/ThemeIcon';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

const QrScanBody = dynamic(() => import('./QrScanBody'), { ssr: false, loading: ScannerLoading });

/** All entry points must pass raw URLs through the same card and invite resolver. */
export default function QrScanFab({ placement = 'tab' }: { placement?: 'tab' | 'contacts' | 'groups' }) {
  const copy = useCopy();
  const [isOpen, setIsOpen] = useState(false);

  const handleOpen = useCallback(() => {
    setIsOpen(true);
  }, []);

  const handleClose = useCallback(() => {
    setIsOpen(false);
  }, []);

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
            _hover={{ color: 'actionText' }}
            _active={{ color: 'actionText' }}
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
            {isOpen && <QrScanBody onClose={handleClose} />}
          </ModalBody>
        </ModalContent>
      </Modal>
    </>
  );
}
