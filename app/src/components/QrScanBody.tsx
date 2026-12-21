import { useCallback, useState } from 'react';
import { Alert, AlertDescription, AlertIcon } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useCopy } from '@/src/context/LanguageContext';
import NpubQrScanner from '@/src/components/groups/NpubQrScanner';
import { resolveScanDestination } from '@/src/lib/qr';

export default function QrScanBody({ onClose }: { onClose: () => void }) {
  const copy = useCopy();
  const router = useRouter();
  const [rejected, setRejected] = useState(false);

  const handleRawScan = useCallback(
    (raw: string): boolean => {
      const destination = resolveScanDestination(raw);
      if (destination) {
        setRejected(false);
        onClose();
        // Scanning a card link while already sitting on /add must re-run
        // add.tsx's deep-link effect (gated on `settledRef`, deps excl. the
        // hash) from a clean mount, or the modal closes with nothing else
        // happening (gate-remediation Finding 1). A bare hash change never
        // does that: a same-document hash navigation doesn't remount the
        // page, and the effect's deps deliberately exclude the hash, so it
        // never re-runs on its own. The /groups same-page case does NOT
        // need this: pages/groups.tsx reads `router.query.join/.admin/.name`
        // inline in render (no settled ref), so a query-changing
        // `router.push` while already on /groups re-renders and picks up
        // the new invite normally.
        //
        // Gate-remediation Finding B (epic mobile-qr-scanner): whether
        // `assign(destination)` alone triggers a real document reload
        // depends entirely on whether `destination`'s path is BYTE-IDENTICAL
        // to the live `window.location.pathname` — the browser treats any
        // difference (including a bare trailing slash, e.g. live `/add/`
        // vs. destination `/add#c=...`) as a genuine cross-document
        // navigation, and only an exact match as a same-document,
        // never-reloading hash change. Today `destination` has no trailing
        // slash while `trailingSlash: true` normalizes the live URL to
        // `/add/`, so `assign()` alone happens to force a real navigation —
        // but that's incidental to the current string shapes, not to *why*
        // this branch exists, and it would silently break (dead-end again)
        // if `destination` is ever canonicalized to `/add/#c=...`. Compare
        // the live pathname (captured before navigating) against the
        // destination's parsed pathname and force `reload()` ourselves only
        // in the exact-match case. Calling `reload()` unconditionally is
        // NOT safe: verified empirically that when the paths genuinely
        // differ, `assign()` already kicks off an async cross-document
        // navigation, and an immediate `reload()` races it and reloads the
        // OLD document instead — silently cancelling the intended
        // navigation to the new invite.
        if (router.pathname === '/add' && destination.startsWith('/add')) {
          const currentPath = window.location.pathname;
          const destinationPath = new URL(destination, window.location.href).pathname;
          window.location.assign(destination);
          if (destinationPath === currentPath) {
            window.location.reload();
          }
        } else {
          void router.push(destination);
        }
        return true;
      }
      setRejected(true);
      return false;
    },
    [router, onClose],
  );

  return (
    <>
      {rejected && (
        <Alert status="warning" position="absolute" bottom={0} zIndex={1} data-testid="qr-scan-unrecognised">
          <AlertIcon />
          <AlertDescription>{copy.scanner.unrecognisedLink}</AlertDescription>
        </Alert>
      )}
      <NpubQrScanner
        height="55dvh"
        invalidPayloadMessage={copy.scanner.unrecognisedLink}
        permissionDeniedMessage={copy.scanner.permissionDenied}
        unavailableMessage={copy.scanner.unavailable}
        startingMessage={copy.scanner.startingCamera}
        onRawScan={handleRawScan}
      />
    </>
  );
}
