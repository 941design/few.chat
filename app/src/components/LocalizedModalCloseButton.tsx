import { ModalCloseButton } from '@chakra-ui/react';
import type { ComponentProps } from 'react';
import { useCopy } from '@/src/context/LanguageContext';

/**
 * The only place Chakra's raw `ModalCloseButton` may be used. Chakra's default accessible name is the English
 * "Close"; this wrapper supplies the translated label. Guarded by tests/unit/modalCloseButton.sourceScan.test.ts.
 */
export function LocalizedModalCloseButton(props: Omit<ComponentProps<typeof ModalCloseButton>, 'aria-label' | 'ref'>) {
  const copy = useCopy();
  return <ModalCloseButton {...props} aria-label={copy.layout.closeDialogLabel} />;
}
