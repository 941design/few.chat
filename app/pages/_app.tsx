import { ChakraProvider } from '@chakra-ui/react';
import type { AppProps } from 'next/app';
import Head from 'next/head';
import DeviceWipeGate from '@/src/components/DeviceWipeGate';
import Layout from '@/src/components/Layout';
import { LanguageProvider, useCopy } from '@/src/context/LanguageContext';
import { useState } from 'react';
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

// Load messaging as soon as the wipe check clears, in parallel with displaying
// the homepage. Keep the provider tree mounted even when the route changes.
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

function AppShell({ Component, pageProps, router }: AppProps) {
  const [navigation, setNavigation] = useState<NavigationState | null>(null);
  const home = router.pathname === '/';
  const { activeTheme } = useAppTheme();
  const { updateAvailable } = useUpdateChecker();

  return (
    <ChakraProvider theme={activeTheme}>
      <LanguageProvider>
        <UpdateBanner updateAvailable={updateAvailable} />
        <Layout navigation={navigation}>
          {home && <Component {...pageProps} />}
          <AccountSession onNavigation={setNavigation}>
            {!home && <Component {...pageProps} />}
          </AccountSession>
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
      <DeviceWipeGate>
        <AppThemeProvider>
          <AppShell {...props} />
        </AppThemeProvider>
      </DeviceWipeGate>
    </>
  );
}
