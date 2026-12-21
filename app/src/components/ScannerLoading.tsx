import { Alert, AlertDescription, AlertIcon, Button, Text } from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';

export default function ScannerLoading({ error, retry }: { error?: Error | null; retry?: () => void }) {
  const { scanner } = useCopy();
  return error ? (
    <Alert status="error" flexDirection="column" py={12}>
      <AlertIcon />
      <AlertDescription>{scanner.loadFailed}</AlertDescription>
      <Button onClick={retry}>{scanner.retry}</Button>
    </Alert>
  ) : (
    <Text role="status" p={12}>{scanner.startingCamera}</Text>
  );
}
