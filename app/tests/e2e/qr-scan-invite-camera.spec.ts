/**
 * E2E: the in-app scanner (QrScanFab -> NpubQrScanner, qr-scanner 1.4.2) opens a
 * REAL group-invitation QR fed through a fake camera.
 *
 * Bug: app-scanner-fails-open-group-invitation. On a phone the in-app scanner did
 * not read the dense invite QR (a link key makes the URL ~230 chars) that the
 * phone's own camera app opened. qr-scanner's default scan region is the centre
 * 2/3 of the frame's shorter side downscaled to 400 px, so a dense code that
 * fills the frame is clipped and has too few pixels per module.
 *
 * The test generates the invite URL with the app's own `buildInviteUrl` (with a
 * link key, so the QR has production density), renders it exactly as the
 * PRE-FIX generator did (ECC M) into a 1280x720 y4m video, and launches chromium
 * with `--use-file-for-fake-video-capture` so `getUserMedia` plays that video.
 * Two occupancies: ~90% of the frame height (the user's close-up) and ~35%.
 *
 * Non-relay bucket on purpose: the filename avoids the `groups-*` / `dm-*` globs
 * (see playwright.config.ts), so it runs on `next dev` alone.
 * Run: PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/playwright-few node scripts/run-e2e.mjs qr-scan-invite-camera
 */
import { test, expect, chromium, type Page } from '@playwright/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { buildInviteUrl } from '../../src/lib/marmot/inviteLinkGeneration';

const FRAME_W = 1280;
const FRAME_H = 720;
const FRAME_COUNT = 8;
const QUIET_ZONE_MODULES = 2; // the app's own raster margin

function npubOf(): string {
  return nip19.npubEncode(getPublicKey(generateSecretKey()));
}

/** Production-shaped invite URL: nonce, admin npub, group name and a link key. */
function realInviteUrl(): { url: string; nonce: string } {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const url = buildInviteUrl({
    nonce,
    adminNpub: npubOf(),
    groupName: 'Mushroom Lovers',
    linkKeyNpub: npubOf(),
  });
  return { url, nonce };
}

/**
 * Writes a y4m (YUV4MPEG2, 4:2:0) video of `FRAME_COUNT` identical frames: a mid-grey
 * frame with the QR (quiet zone included) centred and sized to `occupancy` of the
 * frame height. Rendered by nearest-neighbour sampling, i.e. what a sharp camera
 * sees of an on-screen code.
 */
async function writeQrY4m(path: string, text: string, occupancy: number): Promise<number> {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const total = n + 2 * QUIET_ZONE_MODULES;
  const side = Math.round(FRAME_H * occupancy);
  const x0 = Math.floor((FRAME_W - side) / 2);
  const y0 = Math.floor((FRAME_H - side) / 2);

  const luma = new Uint8Array(FRAME_W * FRAME_H).fill(128);
  for (let y = 0; y < side; y++) {
    const my = Math.floor((y * total) / side) - QUIET_ZONE_MODULES;
    for (let x = 0; x < side; x++) {
      const mx = Math.floor((x * total) / side) - QUIET_ZONE_MODULES;
      const dark = mx >= 0 && my >= 0 && mx < n && my < n && qr.modules.get(my, mx);
      luma[(y0 + y) * FRAME_W + (x0 + x)] = dark ? 0 : 255;
    }
  }
  const chroma = new Uint8Array((FRAME_W / 2) * (FRAME_H / 2)).fill(128);
  const header = Buffer.from(`YUV4MPEG2 W${FRAME_W} H${FRAME_H} F30:1 Ip A1:1 C420jpeg\n`);
  const frameTag = Buffer.from('FRAME\n');
  const frame = Buffer.concat([frameTag, luma, chroma, chroma]);
  writeFileSync(path, Buffer.concat([header, ...Array.from({ length: FRAME_COUNT }, () => frame)]));
  return n;
}

test.describe('In-app scanner opens a real group invitation QR from a camera feed', () => {
  let workDir: string;

  test.beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'few-qr-scan-'));
  });
  test.afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  for (const occupancy of [0.9, 0.35]) {
    test(`QR filling ${Math.round(occupancy * 100)}% of the frame height navigates to the invitation`, async ({}, testInfo) => {
      test.setTimeout(60_000);
      const { url, nonce } = realInviteUrl();
      const y4m = join(workDir, `invite-${Math.round(occupancy * 100)}.y4m`);
      const modules = await writeQrY4m(y4m, url, occupancy);
      console.log(`[qr-scan] url length=${url.length}, QR modules=${modules}, occupancy=${occupancy}`);

      const baseURL = testInfo.project.use.baseURL ?? process.env.BASE_URL ?? 'http://localhost:3000';
      const browser = await chromium.launch({
        args: [
          '--use-fake-ui-for-media-stream',
          '--use-fake-device-for-media-stream',
          `--use-file-for-fake-video-capture=${y4m}`,
        ],
      });
      let page: Page | undefined;
      try {
        const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
        page = await context.newPage();
        await page.goto('/');
        await page.getByTestId('qr-scan-fab').click();
        await expect(page.getByTestId('qr-scan-fab-modal')).toBeVisible();

        // A camera-start failure is not a decode failure: the error alert must be absent.
        await expect(page.getByTestId('npub-qr-video')).toBeVisible();
        await expect(page.getByTestId('npub-qr-starting-overlay')).toHaveCount(0, { timeout: 15_000 });
        await expect(page.getByTestId('npub-qr-scan-error')).toHaveCount(0);

        // The scan succeeded when the app routes to the invitation (resolveScanDestination
        // -> router.push('/groups?join=...&admin=...&name=...&key=...')).
        await page.waitForURL(
          (u) => u.pathname.replace(/\/$/, '') === '/groups' && u.searchParams.get('join') === nonce,
          { timeout: 20_000 },
        );
        expect(new URL(page.url()).searchParams.get('name')).toBe('Mushroom Lovers');
        await expect(page.getByTestId('qr-scan-fab-modal')).toBeHidden();
      } catch (err) {
        console.log(`[qr-scan] FAILED for invite URL: ${url}`);
        if (page) {
          await testInfo.attach('scanner-page', { body: await page.screenshot(), contentType: 'image/png' }).catch(() => {});
        }
        throw err;
      } finally {
        await browser.close();
      }
    });
  }
});
