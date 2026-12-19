import { Button, ChakraProvider, Heading, Stack, Text } from '@chakra-ui/react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { isDeviceWipeLockHeld, waitForDeviceWipeLockRelease, wipeRecoveryView, type WipeRecoveryView } from '@/src/lib/deviceWipeLock';
import { suspendBackups } from '@/src/lib/backup/suspension';
import { installAccountChangedReload } from '@/src/lib/crossTabReceiver';
import { detectBrowserLanguage, getCopy } from '@/src/lib/i18n';
import {
  DEVICE_WIPE_KEY,
  DEVICE_WIPE_STARTED_EVENT,
  DeviceWipeAccountChangedError,
  getDeviceWipeLanguage,
  getPendingDeviceWipe,
  INVALID_DEVICE_WIPE,
  resumeDeviceWipe,
} from '@/src/lib/storage';
import type { LanguageCode } from '@/src/types';
import { revealPage } from '@/src/lib/pendingPaint';

// Chakra normally persists color mode on mount, including during recovery.
export const transientColorMode = {
  type: 'localStorage' as const,
  get: () => undefined,
  set: () => {},
};

export default function DeviceWipeGate({ children, preview }: { children: ReactNode; preview?: ReactNode }) {
  // Check storage after hydration, before any provider can create an identity or write account data.
  const [generation, setGeneration] = useState<string | null | undefined>(undefined);
  const activeWipeDialog = useRef<HTMLDialogElement>(null);
  const [dialogLanguage, setDialogLanguage] = useState<LanguageCode>('en');
  useEffect(() => {
    const uninstall = installAccountChangedReload(() => window.location.reload());
    const showProgress = () => {
      setDialogLanguage(getDeviceWipeLanguage() ?? detectBrowserLanguage());
      // The native modal covers portals and makes the rest of the document inert.
      // Keep the initiating providers mounted until their group cleanup releases its lease.
      const dialog = activeWipeDialog.current;
      if (dialog && !dialog.open) dialog.showModal();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== DEVICE_WIPE_KEY) return;
      if (event.oldValue === null || event.newValue === null) {
        showProgress();
        suspendBackups();
        window.location.reload();
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(DEVICE_WIPE_STARTED_EVENT, showProgress);
    const pending = getPendingDeviceWipe();
    // Recovery replaces the app, so no provider will reveal a held-back page.
    if (pending !== null) revealPage();
    setGeneration(pending);
    return () => {
      uninstall();
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(DEVICE_WIPE_STARTED_EVENT, showProgress);
    };
  }, []);

  // The static preview contains only public content and never mounts the session.
  if (generation === undefined) return <>{preview}</>;
  if (generation === null) return (
    <>
      {children}
      <dialog
        ref={activeWipeDialog}
        lang={dialogLanguage}
        aria-labelledby="device-wipe-progress-message"
        data-testid="wipe-in-progress"
        onCancel={event => event.preventDefault()}
        style={{ margin: 'auto', padding: '1.5rem', border: 0, borderRadius: '0.5rem', maxWidth: '90vw' }}
      >
        <p id="device-wipe-progress-message" role="status">{getCopy(dialogLanguage).advanced.dangerZone.wipeRecoveryProgress}</p>
      </dialog>
    </>
  );
  return <WipeRecovery generation={generation} />;
}

function WipeRecovery({ generation }: { generation: string }) {
  const language = getDeviceWipeLanguage() ?? detectBrowserLanguage();
  const copy = getCopy(language).advanced.dangerZone;
  const [status, setStatus] = useState<'pending' | 'retrying' | 'failed' | 'conflict'>('pending');
  const invalid = generation === INVALID_DEVICE_WIPE;
  // While a wipe holds the device-wipe lock it is running, not failed.
  const [view, setView] = useState<WipeRecoveryView>('none');
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (await isDeviceWipeLockHeld()) {
        if (cancelled) return;
        setView(wipeRecoveryView({ probed: true, lockHeld: true, markerPresent: true }));
        await waitForDeviceWipeLockRelease();
      }
      if (cancelled) return;
      // A finished wipe frees the lock before this tab's reload lands; re-read
      // the marker so success never flashes the recovery screen.
      const next = wipeRecoveryView({ probed: true, lockHeld: false, markerPresent: getPendingDeviceWipe() !== null });
      if (next === 'reload') { window.location.reload(); return; }
      setView(next);
    })();
    return () => { cancelled = true; };
  }, []);
  const retry = async () => {
    setStatus('retrying');
    try {
      await resumeDeviceWipe(generation);
      window.location.reload();
    } catch (error) {
      console.warn('[Settings] local wipe retry failed', error);
      setStatus(error instanceof DeviceWipeAccountChangedError ? 'conflict' : 'failed');
    }
  };

  const messages = {
    pending: copy.wipeRecoveryMessage,
    retrying: copy.wipeRecoveryProgress,
    failed: copy.wipeRecoveryError,
    conflict: copy.wipeRecoveryConflict,
  };
  if (view === 'none' || view === 'reload') return null;
  if (view === 'progress') return (
    <ChakraProvider colorModeManager={transientColorMode}>
      <Stack as="main" lang={language} maxW="lg" mx="auto" p={6} spacing={4} data-testid="wipe-in-progress-sibling">
        <Text role="status">{copy.wipeRecoveryProgress}</Text>
      </Stack>
    </ChakraProvider>
  );
  return (
    <ChakraProvider colorModeManager={transientColorMode}>
      <Stack as="main" lang={language} maxW="lg" mx="auto" p={6} spacing={4} data-testid="wipe-recovery">
        <Heading as="h1" size="lg">{copy.wipeRecoveryTitle}</Heading>
        <Text role="status">{invalid ? copy.wipeRecoveryCorrupt : messages[status]}</Text>
        {!invalid && status !== 'conflict' && (
          <Button
            alignSelf="start"
            onClick={retry}
            isLoading={status === 'retrying'}
            loadingText={copy.wipeRecoveryProgress}
            data-testid="wipe-recovery-retry"
          >
            {copy.wipeRecoveryRetry}
          </Button>
        )}
      </Stack>
    </ChakraProvider>
  );
}
