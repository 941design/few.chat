import React from 'react';
import { Box, Button, Heading, Text } from '@chakra-ui/react';
import { retryRelayBackup, useRelayBackupStatus } from '@/src/context/BackupContext';
import { useCopy, useLanguage } from '@/src/context/LanguageContext';

export default function RelayBackupStatus({ pubkeyHex }: { pubkeyHex: string }) {
  const { phase, lastAcceptedAt } = useRelayBackupStatus(pubkeyHex);
  const copy = useCopy().identity.relayBackup;
  const { language } = useLanguage();
  const confirmed = lastAcceptedAt === null ? null : new Date(lastAcceptedAt);

  return (
    <Box>
      <Heading as="h3" size="sm" mb={1}>{copy.heading}</Heading>
      <Box role="status" aria-atomic="true" data-testid="relay-backup-status" data-phase={phase}>
        <Text fontSize="sm">{copy[phase]}</Text>
        <Text fontSize="sm" color="textMuted" mt={1}>
          {confirmed ? (
            <>
              {copy.lastConfirmed}{' '}
              <time dateTime={confirmed.toISOString()} data-testid="relay-backup-last-accepted">
                {new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(confirmed)}
              </time>
            </>
          ) : copy.noConfirmation}
        </Text>
      </Box>
      {phase === 'exhausted' && (
        <Button size="sm" variant="outline" mt={2} onClick={() => retryRelayBackup(pubkeyHex)} data-testid="relay-backup-retry">
          {copy.retry}
        </Button>
      )}
    </Box>
  );
}
