import { ChakraProvider } from '@chakra-ui/react';
import type { AppProps } from 'next/app';
import Head from 'next/head';
import DeviceWipeGate, { transientColorMode } from '@/src/components/DeviceWipeGate';
import Layout from '@/src/components/Layout';
import StorageWarning from '@/src/components/StorageWarning';
import { LanguageProvider, useCopy } from '@/src/context/LanguageContext';
import { useEffect, useState } from 'react';
import type { NavigationState } from '@/src/components/AccountSession';
import { AppThemeProvider, useAppTheme } from '@/src/hooks/useMoodTheme';
import { useUpdateChecker } from '@/src/hooks/useUpdateChecker';
import UpdateBanner from '@/src/components/UpdateBanner';
import dynamic from 'next/dynamic';
// Dev-only e2e hook (window.__fewPublishDm); inert in production builds.
import '@/src/lib/dmPublishTestBridge';

function ReloadSession() {
  const copy = useCopy();
  return <button onClick={() => window.location.reload()}>{copy.updateBanner.reload}</button>;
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

// Full homepage loads yield the first paint to public content. Background
// tabs may never receive animation frames. Start immediately on visibility changes.
function useSessionStart(home: boolean) {
  const [started, setStarted] = useState(!home);
  useEffect(() => {
    if (started) return;
    if (!home || document.hidden) {
      setStarted(true);
      return;
    }
    const start = () => setStarted(true);
    const timeout = window.setTimeout(start, 250);
    document.addEventListener('visibilitychange', start);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(start);
    });
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', start);
      clearTimeout(timeout);
    };
  }, [home, started]);
  return started || !home;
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
