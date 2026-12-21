import { useEffect, useState } from 'react';
import { Alert, AlertDescription, AlertIcon, Button, type AlertProps } from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';

export default function GroupsLeaseHeldAlert(props: Omit<AlertProps, 'status' | 'children'>) {
  const { groups } = useCopy();
  const { requestGroupTransfer } = useMarmot();
  const [state, setState] = useState<'idle' | 'waiting' | 'timeout'>('idle');
  useEffect(() => {
    if (state !== 'waiting') return;
    const timeout = setTimeout(() => setState('timeout'), 10_000);
    return () => clearTimeout(timeout);
  }, [state]);
  return (
    <Alert status="info" data-testid="groups-lease-held" {...props}>
      <AlertIcon />
      <AlertDescription>
        {!requestGroupTransfer ? groups.leaseHeldElsewhere :
          state === 'timeout' ? groups.transferTimeout : groups.otherTab}
        {requestGroupTransfer && (
          <Button size="sm" ml={2} data-testid="groups-claim" isLoading={state === 'waiting'}
            onClick={() => { requestGroupTransfer(); setState('waiting'); }}>
            {groups.transferHere}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
