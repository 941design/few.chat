import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { normaliseNpubPayload, normaliseScanPayload, canUseCameraQrScanner } from '@/src/lib/qr';
import { generateQrDataUrl } from '@/src/lib/generateQrDataUrl';
import { pubkeyToNpub } from '@/src/lib/nostrKeys';

const toDataURL = vi.hoisted(() => vi.fn());
vi.mock('qrcode', () => ({ default: { toDataURL } }));

const samplePubkey = 'f'.repeat(64);
const sampleNpub = pubkeyToNpub(samplePubkey);

describe('normaliseNpubPayload', () => {
  it('accepts a plain npub', () => {
    expect(normaliseNpubPayload(sampleNpub)).toBe(sampleNpub);
  });

  it('accepts a nostr: npub payload', () => {
    expect(normaliseNpubPayload(`nostr:${sampleNpub}`)).toBe(sampleNpub);
  });

  it('trims whitespace', () => {
    expect(normaliseNpubPayload(`  ${sampleNpub}  `)).toBe(sampleNpub);
  });

  it('rejects non-npub payloads', () => {
    expect(normaliseNpubPayload('hello world')).toBeNull();
    expect(normaliseNpubPayload('nsec1foo')).toBeNull();
    expect(normaliseNpubPayload('')).toBeNull();
  });
});

/**
 * The shared generation seam behind both QR surfaces: NpubQrModal (npub /
 * contact card) and GenerateInviteLinkModal (group invite link). The DOM
 * output of either is not asserted here — this repo's vitest environment has
 * no renderer — but the encoding contract both depend on is.
 */
describe('generateQrDataUrl', () => {
  const inviteUrl = 'https://few.chat/groups/?join=abc&admin=npub1foo&name=Team';

  beforeEach(() => {
    toDataURL.mockReset();
    toDataURL.mockResolvedValue('data:image/png;base64,QR');
  });

  it('returns the encoded image using the default correction level and raster options', async () => {
    await expect(generateQrDataUrl(inviteUrl)).resolves.toBe('data:image/png;base64,QR');
    expect(toDataURL).toHaveBeenCalledWith(inviteUrl, { errorCorrectionLevel: 'M', margin: 2, width: 320 });
  });

  it('honours an explicit raster width (invite QR renders larger than the default)', async () => {
    await generateQrDataUrl(inviteUrl, 'L', 640);
    expect(toDataURL).toHaveBeenCalledWith(inviteUrl, { errorCorrectionLevel: 'L', margin: 2, width: 640 });
  });

  it('honours an explicit ECC-L for long payloads (contact card share URLs)', async () => {
    await generateQrDataUrl('https://few.chat/add#c=longpayload', 'L');
    expect(toDataURL).toHaveBeenCalledWith(
      'https://few.chat/add#c=longpayload',
      expect.objectContaining({ errorCorrectionLevel: 'L' }),
    );
  });

  it('propagates encoder failures so callers can surface qrGenerationError', async () => {
    toDataURL.mockRejectedValue(new Error('boom'));
    await expect(generateQrDataUrl(inviteUrl)).rejects.toThrow('boom');
  });
});

describe('normaliseScanPayload', () => {
  it('returns the trimmed npub when the scan value is padded', () => {
    expect(normaliseScanPayload(`   ${sampleNpub}   `)).toBe(sampleNpub);
  });

  it('trims a padded nostr:-prefixed npub down to the bare npub', () => {
    expect(normaliseScanPayload(`  nostr:${sampleNpub}  `)).toBe(sampleNpub);
  });
});

describe.each([
  ['normaliseNpubPayload', normaliseNpubPayload],
  ['normaliseScanPayload', normaliseScanPayload],
] as const)('%s', (_name, normalise) => {
  it('ignores whitespace between the nostr: prefix and the npub', () => {
    for (const whitespace of [' ', '  ', '\t', '\n', ' \t ', '\r\n  ']) {
      expect(normalise(`nostr:${whitespace}${sampleNpub}`)).toBe(sampleNpub);
    }
  });
});

describe('canUseCameraQrScanner', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setGlobals(win: unknown, nav: unknown) {
    vi.stubGlobal('window', win);
    vi.stubGlobal('navigator', nav);
  }

  it('is false when window is absent (SSR/prerender)', () => {
    setGlobals(undefined, { mediaDevices: { getUserMedia: () => {} } });
    expect(canUseCameraQrScanner()).toBe(false);
  });

  it('is false in an insecure context even with a camera API', () => {
    setGlobals({ isSecureContext: false }, { mediaDevices: { getUserMedia: () => {} } });
    expect(canUseCameraQrScanner()).toBe(false);
  });

  it('is false in a secure context with no getUserMedia', () => {
    setGlobals({ isSecureContext: true }, { mediaDevices: {} });
    expect(canUseCameraQrScanner()).toBe(false);
  });

  it('is false (not a throw) in a secure context whose navigator has no mediaDevices at all', () => {
    setGlobals({ isSecureContext: true }, {});
    expect(canUseCameraQrScanner()).toBe(false);
  });

  it('is false (not a throw) when navigator is absent while window is present', () => {
    setGlobals({ isSecureContext: true }, undefined);
    expect(canUseCameraQrScanner()).toBe(false);
  });

  it('is true in a secure context with a getUserMedia-capable camera API', () => {
    setGlobals({ isSecureContext: true }, { mediaDevices: { getUserMedia: () => {} } });
    expect(canUseCameraQrScanner()).toBe(true);
  });
});
