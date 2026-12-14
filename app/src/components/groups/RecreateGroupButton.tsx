import React, { useState } from 'react';
import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalOverlay, Text, useToast } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { recreateStepAfter, runRecreate, type DeprecatedGroupViewModel, type RecreateOffer, type RecreateStep } from './deprecatedGroupView';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

/**
 * "Recreate group" / "Recreate anyway" for an eligible recreator of a deprecated group (AC-REC-1). Only rendered for
 * the lease-holding tab (see `deprecatedGroupView`); the session refuses a non-eligible or live source as well.
 * Nothing is sent but the invitations of the pre-selected members (normal pending invitations).
 */
export default function RecreateGroupButton({ groupId, offer, body }: { groupId: string; offer: RecreateOffer; body: DeprecatedGroupViewModel['anywayBody'] }) {
  const copy = useCopy();
  const toast = useToast();
  const router = useRouter();
  const { recreateGroup } = useMarmot();
  const [step, setStep] = useState<RecreateStep>('idle');

  async function run() {
    try {
      const result = await runRecreate(recreateGroup, groupId, offer);
      if (result.kind === 'done') {
        toast({ title: copy.groups.recreated(result.invited, result.waiting, result.undelivered), status: 'success', duration: 5000, isClosable: true });
        await router.push(`/groups?id=${encodeURIComponent(result.groupId)}`);
      } else {
        toast({ title: copy.groups.recreateFailed, status: 'error', duration: 4000, isClosable: true });
      }
    } finally {
      setStep((current) => recreateStepAfter(current, offer, 'done'));
    }
  }

  // The state machine decides whether a click starts the recreation or opens the confirmation of "Recreate anyway".
  function advance(event: 'click' | 'cancel' | 'confirm') {
    const next = recreateStepAfter(step, offer, event);
    if (next === step) return;
    setStep(next);
    if (next === 'running') void run();
  }

  return (
    <>
    <Button
      size="sm"
      colorScheme={offer === 'recreate' ? 'brand' : undefined}
      variant={offer === 'recreate' ? 'solid' : 'outline'}
      onClick={() => advance('click')}
      isLoading={step === 'running'}
      data-testid={offer === 'recreate' ? 'recreate-group-btn' : 'recreate-anyway-btn'}
    >
      {offer === 'recreate' ? copy.groups.recreate : copy.groups.recreateAnyway}
    </Button>
    <Modal isOpen={step === 'confirming'} onClose={() => advance('cancel')} isCentered>
      <ModalOverlay />
      <ModalContent data-testid="recreate-anyway-modal">
        <ModalHeader>{copy.groups.recreateAnyway}</ModalHeader>
        <LocalizedModalCloseButton />
        <ModalBody><Text>{body === 'earlier-stays' ? copy.groups.recreateAnywayBody : copy.groups.recreateAnywayBodyNeutral}</Text></ModalBody>
        <ModalFooter>
          <Button variant="ghost" mr={3} onClick={() => advance('cancel')}>{copy.groups.cancel}</Button>
          <Button colorScheme="brand" onClick={() => advance('confirm')} data-testid="recreate-anyway-confirm-btn">{copy.groups.recreateAnywayConfirm}</Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
    </>
  );
}
