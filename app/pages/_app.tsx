import { Button, ChakraProvider, Stack, Text } from '@chakra-ui/react';
import type { AppProps } from 'next/app';
import Head from 'next/head';
import Router from 'next/router';
import DeviceWipeGate, { transientColorMode } from '@/src/components/DeviceWipeGate';
import Layout from '@/src/components/Layout';
import StorageWarning from '@/src/components/StorageWarning';
import { LanguageProvider, useCopy, useLanguage } from '@/src/context/LanguageContext';
import { useEffect, useState } from 'react';
import { STORAGE_KEYS } from '@/src/types';
import { revealPage } from '@/src/lib/pendingPaint';
import type { NavigationState } from '@/src/components/AccountSession';
import { AppThemeProvider, useAppTheme } from '@/src/hooks/useMoodTheme';
import { useUpdateChecker } from '@/src/hooks/useUpdateChecker';
import UpdateBanner from '@/src/components/UpdateBanner';
import dynamic from 'next/dynamic';
// Dev-only e2e hook (window.__fewPublishDm); inert in production builds.
import '@/src/lib/dmPublishTestBridge';

// Shown in place of the page when the account bundle fails to download.
function ReloadSession() {
  const copy = useCopy();
  return (
    <Stack align="flex-start" spacing={4} py={6} data-testid="session-load-failed">
      <Text role="alert">{copy.layout.sessionLoadFailed}</Text>
      <Button onClick={() => window.location.reload()}>{copy.updateBanner.reload}</Button>
    </Stack>
  );
}

// Keep the provider tree mounted when the route changes.
const AccountSession = dynamic(() => import('@/src/components/AccountSession'), {
  ssr: false,
  loading: ({ error }) => error ? <ReloadSession /> : null,
});

declare global {
  interface Window {
    __BUILD_VERSION?: string;
  }
}

// Expose baked-in build version on window for e2e test introspection.
if (typeof window !== 'undefined') {
  window.__BUILD_VERSION = process.env.NEXT_PUBLIC_BUILD_VERSION;
}

// A fresh homepage has no inbox to resume. Let its fonts, artwork and
// navigation paint before the first account setup competes for bandwidth.
// Activation, visibility changes, or route navigation end this short grace period.
const FIRST_VISIT_GRACE_MS = 500;

function hasStoredAccount() {
  try {
    return localStorage.getItem(STORAGE_KEYS.nostrIdentity) !== null ||
      localStorage.getItem(STORAGE_KEYS.signerMode) !== null;
  } catch {
    // Let the normal account initialization handle unavailable storage.
    return true;
  }
}

function useSessionStart(home: boolean) {
  // SessionLoader only mounts after DeviceWipeGate clears.
  const [started, setStarted] = useState(() => !home || document.hidden || hasStoredAccount());
  useEffect(() => {
    if (started) return;
    if (!home || document.hidden) {
      setStarted(true);
      return;
    }
    const start = () => setStarted(true);
    const timeout = window.setTimeout(start, FIRST_VISIT_GRACE_MS);
    document.addEventListener('visibilitychange', start);
    document.addEventListener('pointerdown', start, true);
    document.addEventListener('keydown', start, true);
    document.addEventListener('click', start, true);
    Router.events.on('routeChangeStart', start);
    return () => {
      document.removeEventListener('visibilitychange', start);
      document.removeEventListener('pointerdown', start, true);
      document.removeEventListener('keydown', start, true);
      document.removeEventListener('click', start, true);
      Router.events.off('routeChangeStart', start);
      clearTimeout(timeout);
    };
  }, [home, started]);
  return started || !home;
}

// Show a page that was held back for a saved theme or language once both apply.
function RevealWhenSettled() {
  const { hydrated: languageReady } = useLanguage();
  const { hydrated: themeReady } = useAppTheme();
  useEffect(() => {
    if (languageReady && themeReady) revealPage();
  }, [languageReady, themeReady]);
  return null;
}

// Scheduling the account import should not re-render the public layout.
function SessionLoader({ home, ...props }: React.ComponentProps<typeof AccountSession> & { home: boolean }) {
  const started = useSessionStart(home);
  return started ? <AccountSession {...props} /> : null;
}

function AppShell({ Component, pageProps, router, preview = false }: AppProps & { preview?: boolean }) {
  const [navigation, setNavigation] = useState<NavigationState | null>(null);
  const home = router.pathname === '/';
  const { activeTheme } = useAppTheme();
  const { updateAvailable } = useUpdateChecker();

  return (
    <ChakraProvider theme={activeTheme} colorModeManager={preview ? transientColorMode : undefined}>
      <LanguageProvider preview={preview}>
        <RevealWhenSettled />
        <UpdateBanner updateAvailable={updateAvailable} />
        <Layout navigation={navigation}>
          {!preview && <StorageWarning />}
          {home && <Component {...pageProps} />}
          {!preview && (
            <SessionLoader home={home} onNavigation={setNavigation}>
              {!home && <Component {...pageProps} />}
            </SessionLoader>
          )}
        </Layout>
      </LanguageProvider>
    </ChakraProvider>
  );
}

export default function App(props: AppProps) {
  const indexable = props.router.pathname === '/' || props.router.pathname === '/info';
  return (
    <>
      <Head><meta name="robots" content={indexable ? 'index, follow' : 'noindex, nofollow'} /></Head>
      <DeviceWipeGate preview={props.router.pathname === '/' ? (
        <AppThemeProvider preview>
          <AppShell {...props} preview />
        </AppThemeProvider>
      ) : null}>
        <AppThemeProvider>
          <AppShell {...props} />
        </AppThemeProvider>
      </DeviceWipeGate>
    </>
  );
}
