import { Button, Stack, Text } from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';

// Shown in place of the page when the account bundle fails to download.
export default function ReloadSession() {
  const copy = useCopy();
  return (
    <Stack align="flex-start" spacing={4} py={6} data-testid="session-load-failed">
      <Text role="alert">{copy.layout.sessionLoadFailed}</Text>
      <Button onClick={() => window.location.reload()}>{copy.updateBanner.reload}</Button>
    </Stack>
  );
}
