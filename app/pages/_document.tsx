import { readFileSync } from "node:fs";
import { Html, Head, Main, NextScript } from "next/document";
import { pendingPaintCss, pendingPaintScript } from "@/src/lib/pendingPaint";
import { DEFAULT_THEME_NAME } from "@/src/lib/theme";
import { STORAGE_KEYS } from "@/src/types";

// Inline font declarations in the static export. Browsers fetch only matching subsets.
const fontCss = readFileSync("styles/fonts.css", "utf8");

// The Mac gateway selects its port after the VM app starts. Read it per document
// so both peers advertise the same reachable inbox address in their signed relay lists.
function simulatorRelay(): string | undefined {
  if (process.env.NODE_ENV !== "development" || process.env.NEXT_PUBLIC_LAN_RELAY_PROXY !== "1") return;
  try {
    const [origin] = readFileSync("../.lan-session", "utf8").split(/\r?\n/);
    const url = new URL(origin);
    if (url.protocol === "https:" && url.origin === origin) return `wss://${url.host}/simulator-relay`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export default function Document() {
  const relay = simulatorRelay();
  return (
    <Html lang="en">
      <Head>
        {relay && <meta name="simulator-relay" content={relay} />}
        <link rel="icon" href="/favicon.ico" sizes="any" />
        <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
        <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
        <link rel="icon" type="image/png" sizes="48x48" href="/favicon-48x48.png" />
        <link rel="icon" type="image/png" sizes="192x192" href="/favicon-192x192.png" />
        <link rel="icon" type="image/png" sizes="512x512" href="/favicon-512x512.png" />
        <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
        <link rel="preload" href="/fonts/inter-latin-wght-normal.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <link rel="preload" href="/fonts/cormorant-garamond-latin-wght-normal.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
        <style dangerouslySetInnerHTML={{ __html: fontCss + pendingPaintCss }} />
        {/* Runs before first paint. See src/lib/pendingPaint.ts. */}
        <script dangerouslySetInnerHTML={{ __html: pendingPaintScript(STORAGE_KEYS.settings, DEFAULT_THEME_NAME) }} />
      </Head>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
