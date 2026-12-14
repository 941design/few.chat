import React, { useState } from 'react';
import {
  Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalOverlay, Text, useToast,
} from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { deleteStepAfter, type DeleteStep } from './deprecatedGroupView';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

/**
 * Local-only delete of a deprecated group (AC-VIEW-4): a danger-outline trigger and a confirmation. Only rendered
 * for the lease-holding tab (AC-VIEW-7, see `deprecatedGroupView`); the session refuses it without the lease too.
 */
export default function DeleteDeprecatedGroupButton({ groupId }: { groupId: string }) {
  const copy = useCopy();
  const toast = useToast();
  const router = useRouter();
  const { deleteDeprecatedGroup } = useMarmot();
  const [step, setStep] = useState<DeleteStep>('idle');
  const isOpen = step !== 'idle';
  const isLoading = step === 'deleting';
  const onOpen = () => setStep((current) => deleteStepAfter(current, 'open'));
  const onClose = () => setStep((current) => deleteStepAfter(current, 'cancel'));

  async function handleDelete() {
    // Only an open confirmation starts a delete.
    if (deleteStepAfter(step, 'confirm') !== 'deleting') return;
    setStep('deleting');
    try {
      const result = await deleteDeprecatedGroup(groupId);
      if (result === 'deleted') {
        onClose();
        await router.push('/groups');
      } else {
        toast({ title: copy.groups.deprecatedDeleteFailed, status: 'error', duration: 4000, isClosable: true });
      }
    } finally {
      setStep((current) => deleteStepAfter(current, 'done'));
    }
  }

  return (
    <>
      <Button colorScheme="danger" variant="outline" size="sm" onClick={onOpen} data-testid="delete-deprecated-group-btn">
        {copy.groups.deprecatedDelete}
      </Button>
      <Modal isOpen={isOpen} onClose={onClose} isCentered>
        <ModalOverlay />
        <ModalContent data-testid="delete-deprecated-group-modal">
          <ModalHeader>{copy.groups.deprecatedDelete}</ModalHeader>
          <LocalizedModalCloseButton />
          <ModalBody>
            <Text>{copy.groups.deprecatedDeleteBody}</Text>
          </ModalBody>
          <ModalFooter>
            <Button variant="ghost" mr={3} onClick={onClose} isDisabled={isLoading}>{copy.groups.cancel}</Button>
            <Button colorScheme="danger" onClick={() => void handleDelete()} isLoading={isLoading} data-testid="delete-deprecated-group-confirm-btn">
              {copy.groups.deprecatedDeleteConfirm}
            </Button>
          </ModalFooter>
        </ModalContent>
      </Modal>
    </>
  );
}
