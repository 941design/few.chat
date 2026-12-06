// Bug: app-scanner-fails-open-group-invitation. Pure helpers extracted from NpubQrScanner.tsx
// (no jsdom in this repo, so the component is never rendered).
import { describe, expect, it } from 'vitest';
import {
  computeScanRegion,
  isCameraNotFound,
  needsPermissionProbe,
  resolveCameraFailure,
  SCAN_DOWNSCALE_TARGET,
} from '@/src/components/groups/NpubQrScanner';

describe('computeScanRegion — full centred min-dimension square, downscaled to ~800', () => {
  const sizes: Array<[number, number]> = [[1280, 720], [720, 1280], [640, 480], [1920, 1080], [300, 300], [320, 240]];

  it.each(sizes)('covers the whole shorter side, centred, inside the frame (%ix%i)', (w, h) => {
    const r = computeScanRegion(w, h);
    expect(r.width).toBe(Math.min(w, h));
    expect(r.height).toBe(Math.min(w, h));
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.x + r.width).toBeLessThanOrEqual(w);
    expect(r.y + r.height).toBeLessThanOrEqual(h);
    // centred: equal margin on both sides (±1 px rounding)
    expect(Math.abs(r.x - (w - r.width - r.x))).toBeLessThanOrEqual(1);
    expect(Math.abs(r.y - (h - r.height - r.y))).toBeLessThanOrEqual(1);
  });

  it.each(sizes)('downscales to ~800 but never above the square (%ix%i)', (w, h) => {
    const r = computeScanRegion(w, h);
    expect(r.downScaledWidth).toBe(Math.min(SCAN_DOWNSCALE_TARGET, Math.min(w, h)));
    expect(r.downScaledHeight).toBe(r.downScaledWidth);
  });

  it('is larger than qr-scanner defaults (2/3 of the side at 400 px) for a 720p frame', () => {
    const r = computeScanRegion(1280, 720);
    expect(r.width).toBeGreaterThan(Math.round((720 * 2) / 3));
    expect(r.downScaledWidth).toBeGreaterThan(400);
  });

  it('degrades to a valid 1px region for a not-yet-ready video (0x0)', () => {
    const r = computeScanRegion(0, 0);
    expect(r.x + 0).toBe(0);
    expect(r.y + 0).toBe(0);
    expect(r.width).toBeGreaterThanOrEqual(1);
    expect(r.height).toBeGreaterThanOrEqual(1);
    expect(r.downScaledWidth).toBeGreaterThanOrEqual(1);
  });
});

describe('isCameraNotFound — qr-scanner rejects with the string "Camera not found."', () => {
  it('matches the bare string and an Error carrying it', () => {
    expect(isCameraNotFound('Camera not found.')).toBe(true);
    expect(isCameraNotFound(new Error('Camera not found.'))).toBe(true);
  });
  it('does not match other failures', () => {
    expect(isCameraNotFound(new Error('Permission denied'))).toBe(false);
    expect(isCameraNotFound(undefined)).toBe(false);
    expect(isCameraNotFound(42)).toBe(false);
  });
});

describe('resolveCameraFailure — only an explicit denied permission upgrades unavailable', () => {
  it('upgrades unavailable to permission-denied when the camera permission is denied', () => {
    expect(resolveCameraFailure('unavailable', 'denied')).toBe('permission-denied');
  });
  it.each(['prompt', 'granted', undefined] as const)(
    'keeps unavailable for permission state %s (a genuinely missing camera is not a block)',
    (state) => {
      expect(resolveCameraFailure('unavailable', state)).toBe('unavailable');
    },
  );
  it.each(['denied', 'prompt', 'granted', undefined] as const)(
    'never downgrades permission-denied (state %s)',
    (state) => {
      expect(resolveCameraFailure('permission-denied', state)).toBe('permission-denied');
    },
  );
});

describe('needsPermissionProbe — probe getUserMedia unless the Permissions API already said denied', () => {
  it.each(['prompt', 'granted', undefined] as const)('probes for unavailable with state %s', (state) => {
    expect(needsPermissionProbe('unavailable', state)).toBe(true);
  });
  it('does not probe when denied, or when already permission-denied', () => {
    expect(needsPermissionProbe('unavailable', 'denied')).toBe(false);
    expect(needsPermissionProbe('permission-denied', undefined)).toBe(false);
  });
});
