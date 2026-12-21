import React, { useEffect, useRef, useState } from 'react';
import {
  Alert, AlertDescription, AlertIcon, Box, Code, HStack, Icon, IconButton, Image, Spinner, Text, VisuallyHidden,
} from '@chakra-ui/react';
import { generateQrDataUrl } from '@/src/lib/generateQrDataUrl';

type QrCodeDisplayProps = {
  value: string;
  isLink?: boolean;
  qrErrorMessage: string;
  qrWidth?: number;
  imageTestId: string;
  valueTestId: string;
  copy?: {
    label: string;
    copiedLabel?: string;
    errorLabel?: string;
    testId: string;
    onCopy?: () => void;
  };
};

export default function QrCodeDisplay({
  value, isLink = false, qrErrorMessage, qrWidth, imageTestId, valueTestId, copy,
}: QrCodeDisplayProps) {
  const [image, setImage] = useState<{ url: string } | 'error' | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const valueRef = useRef<HTMLElement>(null);

  useEffect(() => {
    let active = true;
    void generateQrDataUrl(value, isLink ? 'L' : 'M', qrWidth).then(
      (url) => { if (active) setImage({ url }); },
      () => { if (active) setImage('error'); },
    );
    return () => { active = false; };
  }, [value, isLink, qrWidth]);

  useEffect(() => {
    if (copyStatus === 'idle') return;
    const timer = setTimeout(() => setCopyStatus('idle'), 2000);
    return () => clearTimeout(timer);
  }, [copyStatus]);

  async function copyValue() {
    try {
      // Start the clipboard operation in the click, before any storage wait.
      copy?.onCopy?.();
      await navigator.clipboard.writeText(value);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('error');
      const displayedValue = valueRef.current;
      const selection = window.getSelection();
      if (displayedValue && selection) {
        const range = document.createRange();
        range.selectNodeContents(displayedValue);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
  }

  const feedback = copyStatus === 'copied' ? copy?.copiedLabel : copyStatus === 'error' ? copy?.errorLabel : undefined;

  return (
    <>
      {image === 'error' && (
        <Alert status="error" borderRadius="md">
          <AlertIcon />
          <AlertDescription>{qrErrorMessage}</AlertDescription>
        </Alert>
      )}
      {image !== 'error' && (
        <Box
          minH="280px"
          borderRadius="lg"
          borderWidth="1px"
          borderColor="borderSubtle"
          bg="surfaceMutedBg"
          display="flex"
          alignItems="center"
          justifyContent="center"
          p={4}
        >
          {image ? (
            <Image
              src={image.url}
              alt={value}
              maxW="280px"
              w="100%"
              h="auto"
              sx={{ imageRendering: 'pixelated' }}
              data-testid={imageTestId}
            />
          ) : <Spinner />}
        </Box>
      )}
      <HStack spacing={2}>
        <Code
          ref={valueRef}
          flex={1}
          minW={0}
          fontSize="xs"
          whiteSpace={isLink ? 'nowrap' : 'pre-wrap'}
          wordBreak={isLink ? undefined : 'break-all'}
          overflow={isLink ? 'hidden' : undefined}
          textOverflow={isLink ? 'ellipsis' : undefined}
          userSelect={isLink ? 'all' : undefined}
          p={3}
          borderRadius="md"
          bg="surfaceMutedBg"
          title={isLink ? value : undefined}
          data-testid={valueTestId}
        >
          {value}
        </Code>
        {copy && (
          <IconButton
            flexShrink={0}
            variant="outline"
            aria-label={feedback ?? copy.label}
            title={feedback ?? copy.label}
            icon={(
              <Icon boxSize={5} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
                strokeLinecap="round" strokeLinejoin="round" aria-hidden
              >
                {copyStatus === 'copied' ? <path d="m5 12 4 4L19 6" /> : (
                  <>
                    <rect x="8" y="8" width="13" height="13" rx="2" />
                    <path d="M16 4H5a2 2 0 0 0-2 2v10" />
                  </>
                )}
              </Icon>
            )}
            onClick={() => void copyValue()}
            data-testid={copy.testId}
          />
        )}
        {copy && <VisuallyHidden role="status">{copyStatus === 'copied' ? feedback : ''}</VisuallyHidden>}
      </HStack>
      {copyStatus === 'error' && feedback && (
        <Text role="alert" fontSize="sm" color="textMuted">{feedback}</Text>
      )}
    </>
  );
}
