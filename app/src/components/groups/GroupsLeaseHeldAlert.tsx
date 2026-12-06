/**
 * GroupsLeaseHeldAlert — the one notice shown wherever groups are unavailable
 * because another tab or window of the same account holds the group-client lock.
 * Copy only: it names the cause and the way out; the waiting tab takes over by
 * itself once the holder closes, so there is deliberately no takeover button.
 */
import { Alert, AlertDescription, AlertIcon, type AlertProps } from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';

export default function GroupsLeaseHeldAlert(props: Omit<AlertProps, 'status' | 'children'>) {
  const copy = useCopy();
  return (
    <Alert status="info" data-testid="groups-lease-held" {...props}>
      <AlertIcon />
      <AlertDescription>{copy.groups.leaseHeldElsewhere}</AlertDescription>
    </Alert>
  );
}
