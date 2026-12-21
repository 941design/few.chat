/** Error-correction levels this app encodes at. */
export type QrErrorCorrectionLevel = 'L' | 'M';

/**
 * Generate QR images without importing scanner or link validation code.
 *
 * Both display surfaces that render a QR — `NpubQrModal` (npub / contact card)
 * and `GenerateInviteLinkModal` (group invite link) — encode through this one
 * function, so the raster options (margin, width) and the dynamic `qrcode`
 * import stay defined once. It is deliberately a plain async function rather
 * than a hook: this repo's vitest environment has no DOM renderer, so a hook
 * could not be unit-tested, whereas this can (see `qr.test.ts`).
 *
 * `qrcode` is imported dynamically to keep it out of the initial bundle — it is
 * only needed once a user actually opens a QR surface.
 *
 * Longer payloads (contact cards) encode at ECC-L to keep the module count —
 * and therefore the printed density — manageable; short payloads (a bare npub,
 * an invite URL) use the more forgiving ECC-M default.
 */
export async function generateQrDataUrl(
  value: string,
  errorCorrectionLevel: QrErrorCorrectionLevel = 'M',
  width = 320,
): Promise<string> {
  const { default: QRCode } = await import('qrcode');
  return QRCode.toDataURL(value, {
    errorCorrectionLevel,
    margin: 2,
    width,
  });
}
