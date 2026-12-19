import React, { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertIcon, Box, Button, Spinner, Text, VStack } from '@chakra-ui/react';
import { canUseCameraQrScanner, normaliseScanPayload } from '@/src/lib/qr';
import { useCopy } from '@/src/context/LanguageContext';

/**
 * Classifies a camera-start failure (thrown by `qr-scanner`'s `scanner.start()`,
 * which itself surfaces `getUserMedia` rejections) into the two message
 * branches the catch block below chooses between (epic: mobile-qr-scanner,
 * story S2 gate-remediation). Extracted as a pure, exported function so the
 * branch selection is unit-testable without jsdom/renderHook (this repo has
 * neither — see `npubQrScannerOnScanOptional.test.ts`'s precedent), since
 * Playwright's `--use-fake-device-for-media-stream
 * --use-fake-ui-for-media-stream` flags mean this repo's e2e suite can never
 * exercise a real permission-denied or camera-unavailable rejection.
 *
 * Looks at both `name` and `message` (lowercased) — real `getUserMedia`
 * rejections are `DOMException`s whose `name` (e.g. `NotAllowedError`,
 * `PermissionDeniedError`) carries the signal, and browsers vary in whether
 * the `message` text also repeats it. A non-`Error` throw, or an `Error`
 * whose name/message carry neither signal (e.g. `NotFoundError`,
 * `OverconstrainedError`), classifies as `'unavailable'` — matching the
 * original inline `err.message.toLowerCase()`-only check byte-for-byte for
 * every shape that check could already distinguish.
 */
export function classifyCameraError(err: unknown): 'permission-denied' | 'unavailable' {
  if (!(err instanceof Error)) return 'unavailable';
  const haystack = `${err.name} ${err.message}`.toLowerCase();
  const denied =
    haystack.includes('denied') ||
    haystack.includes('permission') ||
    haystack.includes('notallowed') ||
    haystack.includes('not allowed');
  return denied ? 'permission-denied' : 'unavailable';
}

/**
 * Pure decision for "a Camera-not-found rejection / hasCamera() === false: was the
 * camera really missing, or is it blocked?" `qr-scanner` swallows every getUserMedia
 * rejection into the bare string "Camera not found." (and `QrScanner.hasCamera()` reports
 * false when device enumeration is empty), which `classifyCameraError` can only call
 * 'unavailable'. A missing camera is reported as a block only when the Permissions API
 * state is explicitly 'denied' (or, via `needsPermissionProbe`, a direct getUserMedia
 * probe reports not-allowed). 'prompt', 'granted' and an unknown state (API unsupported
 * or query threw: `undefined`) keep 'unavailable' here.
 */
export function resolveCameraFailure(
  base: 'permission-denied' | 'unavailable',
  permissionState: PermissionState | undefined,
): 'permission-denied' | 'unavailable' {
  return base === 'unavailable' && permissionState === 'denied' ? 'permission-denied' : base;
}

/** Whether a rejection is qr-scanner's "Camera not found." string/Error (permission-ambiguous). */
export function isCameraNotFound(err: unknown): boolean {
  const text = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
  return text.toLowerCase().includes('camera not found');
}

/**
 * True when the Permissions API did not settle the question (state undefined, 'prompt' or
 * 'granted' — it is unsupported on older Safari/Firefox and stays 'prompt' after a dismissed
 * prompt) and a direct getUserMedia probe is needed to learn the real rejection.
 */
export function needsPermissionProbe(
  base: 'permission-denied' | 'unavailable',
  permissionState: PermissionState | undefined,
): boolean {
  return base === 'unavailable' && permissionState !== 'denied';
}

/**
 * Side-effectful: resolves the verdict for a permission-ambiguous "camera not found".
 * Permissions API first; if it is inconclusive, probe getUserMedia once and classify its
 * real DOMException. A probe that succeeds (camera is usable) has its tracks stopped and
 * keeps 'unavailable'.
 */
async function diagnoseCameraNotFound(): Promise<'permission-denied' | 'unavailable'> {
  const state = await queryCameraPermission();
  if (!needsPermissionProbe('unavailable', state)) return resolveCameraFailure('unavailable', state);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    stream.getTracks().forEach((t) => t.stop());
    return 'unavailable';
  } catch (probeErr) {
    return classifyCameraError(probeErr);
  }
}

async function queryCameraPermission(): Promise<PermissionState | undefined> {
  try {
    const status = await navigator.permissions.query({ name: 'camera' as PermissionName });
    return status.state;
  } catch {
    // Unsupported in some browsers (e.g. Safari, older Firefox): unknown, not an error.
    return undefined;
  }
}

/**
 * Scan region handed to qr-scanner (`calculateScanRegion`): the full centred square of the
 * video's shorter side, downscaled to ~800 px. qr-scanner's default is the centre 2/3 downscaled
 * to 400 px, which clips a dense invitation code held close to the camera and leaves it too few
 * pixels per module. Pure so it is unit-testable; the downscale never exceeds the square (no
 * upscaling) and is always a positive integer.
 */
export const SCAN_DOWNSCALE_TARGET = 800;
export function computeScanRegion(videoWidth: number, videoHeight: number): {
  x: number;
  y: number;
  width: number;
  height: number;
  downScaledWidth: number;
  downScaledHeight: number;
} {
  const side = Math.max(1, Math.floor(Math.min(videoWidth, videoHeight)) || 1);
  const down = Math.min(SCAN_DOWNSCALE_TARGET, side);
  return {
    x: Math.round((videoWidth - side) / 2),
    y: Math.round((videoHeight - side) / 2),
    width: side,
    height: side,
    downScaledWidth: down,
    downScaledHeight: down,
  };
}

// Browser support for camera zoom varies, even when getCapabilities is present.
// Keep decoding the full source frame when only the preview can be magnified.
async function setCameraZoom(track: MediaStreamTrack, target: number): Promise<number> {
  try {
    const capabilities = track.getCapabilities?.() as MediaTrackCapabilities & { zoom?: DoubleRange };
    const range = capabilities?.zoom;
    if (range) {
      const zoom = Math.min(range.max ?? target, Math.max(range.min ?? 1, target));
      const constraint = { zoom } as MediaTrackConstraintSet & { zoom: number };
      await track.applyConstraints({ advanced: [constraint] });
    }
  } catch {
    // A denied or unsupported zoom constraint must not interrupt scanning.
  }
  return track.getSettings?.().zoom || 1;
}

type NpubQrScannerProps = {
  height?: string;
  invalidPayloadMessage: string;
  permissionDeniedMessage: string;
  unavailableMessage: string;
  /** Optional helper line under the viewfinder; omitted when the action is
   *  self-explanatory (see the QrScanFab overlay). */
  hint?: string;
  /**
   * Called with the validated, normalised scan payload — a bare npub OR (epic:
   * contact-card-exchange, story S4) a contact-card onboarding link / raw card
   * payload. `normaliseScanPayload` (qr.ts) is what accepts the wider set of
   * shapes; this callback still just carries a plain string, so callers parse it
   * (via `parseContactCard`) when they need the decoded pubkey/profile.
   *
   * Optional (epic: mobile-qr-scanner, story S2 gate-remediation): a caller
   * that supplies `onRawScan` never reaches this callback (see below), so it
   * has nothing to pass. Making it required forced `QrScanFab` to pass a
   * `() => {}` placeholder, and an inline arrow is a fresh function identity
   * on every render — since this prop sits in the camera-lifecycle effect's
   * dependency array below, that placeholder tore down and restarted the
   * live camera on every unrelated parent re-render. Omitting it is now the
   * stable choice; when omitted the effect dependency is `undefined`, which
   * is referentially stable across renders.
   */
  onScan?: (value: string) => void;
  /**
   * Additive, optional escape hatch (epic: mobile-qr-scanner, story S2).
   * When provided, the decode callback bypasses `normaliseScanPayload` /
   * `onScan` entirely and hands the raw decoded string straight to this
   * callback instead — `normaliseScanPayload` only recognises card/npub
   * shapes, so a caller that needs to classify a wider set of payloads
   * (e.g. also routing group-invite URLs) supplies its own classifier
   * here. Return `true` to stop the scanner (mirrors the existing
   * successful-match behavior); return `false` to keep scanning without
   * surfacing an error (mirrors the existing invalid-payload behavior,
   * minus the built-in error message — the caller owns that UI instead).
   *
   * This component renders only inside `NpubQrModal`'s `mode='scan'`
   * branch — the one production `NpubQrModal` usage (`ShareContactCard`)
   * passes `mode="display"` and never mounts the scanner at all, so
   * `QrScanFab` (S2) is currently the sole live caller, and it supplies
   * `onRawScan`. Omitting `onRawScan` preserves the legacy `onScan` /
   * `normaliseScanPayload` path below for any future scan-mode caller
   * that wants the built-in card/npub classification instead of its own.
   */
  onRawScan?: (raw: string) => boolean;
  /**
   * Additive, optional override for the "starting camera" overlay text
   * (epic: mobile-qr-scanner, story S2). Defaults to
   * `copy.groups.qrStartingCamera` when omitted, so existing callers that
   * don't pass this prop see byte-for-byte identical copy.
   */
  startingMessage?: string;
};

export default function NpubQrScanner({
  height,
  invalidPayloadMessage,
  permissionDeniedMessage,
  unavailableMessage,
  hint,
  onScan,
  onRawScan,
  startingMessage,
}: NpubQrScannerProps) {
  const copy = useCopy();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scannerRef = useRef<{
    stop: () => void;
    destroy: () => void;
  } | null>(null);
  const handledRef = useRef(false);
  const [track, setTrack] = useState<MediaStreamTrack>();
  const [zoom, setZoom] = useState(2);
  const [cameraZoom, setCameraZoomLevel] = useState(1);
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!track) return;
    let active = true;
    void setCameraZoom(track, zoom).then(actual => {
      if (active) setCameraZoomLevel(actual);
    });
    return () => { active = false; };
  }, [track, zoom]);

  useEffect(() => {
    if (!canUseCameraQrScanner()) {
      setStarting(false);
      setError(unavailableMessage);
      return;
    }

    let mounted = true;

    async function startScanner() {
      try {
        const { default: QrScanner } = await import('qr-scanner');
        const video = videoRef.current;

        if (!video || !mounted) return;

        const hasCamera = await QrScanner.hasCamera();
        if (!hasCamera) {
          const verdict = await diagnoseCameraNotFound();
          setError(verdict === 'permission-denied' ? permissionDeniedMessage : unavailableMessage);
          setStarting(false);
          return;
        }

        const scanner = new QrScanner(
          video,
          (result: { data: string }) => {
            if (handledRef.current) return;

            if (onRawScan) {
              const handled = onRawScan(result.data);
              if (handled) {
                handledRef.current = true;
                scanner.stop();
              }
              return;
            }

            const scannedValue = normaliseScanPayload(result.data);
            if (!scannedValue) {
              setError(invalidPayloadMessage);
              return;
            }

            handledRef.current = true;
            scanner.stop();
            onScan?.(scannedValue);
          },
          {
            onDecodeError: () => {},
            preferredCamera: 'environment',
            highlightScanRegion: true,
            calculateScanRegion: (v: HTMLVideoElement) => computeScanRegion(v.videoWidth, v.videoHeight),
            returnDetailedScanResult: true,
            maxScansPerSecond: 8,
          }
        );

        scannerRef.current = scanner;
        await scanner.start();

        if (!mounted) {
          scanner.stop();
          scanner.destroy();
          return;
        }

        setStarting(false);
      } catch (err) {
        const base = classifyCameraError(err);
        // qr-scanner reports some denied permissions as the string "Camera not found.".
        const classification = isCameraNotFound(err)
          ? await diagnoseCameraNotFound()
          : base;
        setError(classification === 'permission-denied' ? permissionDeniedMessage : unavailableMessage);
        setStarting(false);
      }
    }

    void startScanner();

    return () => {
      mounted = false;
      handledRef.current = false;
      if (scannerRef.current) {
        scannerRef.current.stop();
        scannerRef.current.destroy();
        scannerRef.current = null;
      }
    };
  }, [invalidPayloadMessage, onScan, onRawScan, permissionDeniedMessage, unavailableMessage]);

  return (
    <VStack h={height} spacing={4} align="stretch">
      {error && (
        <Alert status="warning" borderRadius="md" pr={height ? 14 : undefined} data-testid="npub-qr-scan-error">
          <AlertIcon />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <Box
        data-testid="qr-viewfinder"
        position="relative"
        borderRadius="lg"
        overflow="hidden"
        bg="black"
        flex={height ? '1' : undefined}
        minH={height ? 0 : '280px'}
        display="flex"
        alignItems="center"
        justifyContent="center"
      >
        <Box
          as="video"
          ref={videoRef}
          muted
          playsInline
          w="100%"
          h="100%"
          objectFit="cover"
          onPlaying={(event: React.SyntheticEvent<HTMLVideoElement>) => {
            const stream = event.currentTarget.srcObject;
            if (stream instanceof MediaStream) setTrack(stream.getVideoTracks()[0]);
          }}
          style={{ scale: String(Math.max(1, zoom / cameraZoom)) }}
          data-testid="npub-qr-video"
        />
        {!starting && !error && (
          <Button
            position="absolute"
            top={2}
            left={2}
            size="sm"
            borderRadius="full"
            bg="blackAlpha.700"
            color="white"
            _hover={{ bg: 'blackAlpha.900' }}
            aria-label={copy.scanner.doubleZoom}
            aria-pressed={zoom === 2}
            onClick={() => setZoom(current => current === 2 ? 1 : 2)}
          >
            {zoom}×
          </Button>
        )}
        {starting && (
          <VStack
            data-testid="npub-qr-starting-overlay"
            spacing={3}
            position="absolute"
            inset={0}
            bg="rgba(0, 0, 0, 0.55)"
            color="white"
            justify="center"
          >
            <Spinner />
            <Text fontSize="sm">{startingMessage ?? copy.groups.qrStartingCamera}</Text>
          </VStack>
        )}
      </Box>

      {hint && (
        <Text fontSize="sm" color="textMuted">
          {hint}
        </Text>
      )}
    </VStack>
  );
}
