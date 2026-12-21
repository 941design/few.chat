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
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { buildShareUrl, encodeCard } from '../../src/lib/contactCard';
import { buildInviteUrl } from '../../src/lib/marmot/inviteLinkGeneration';
import { computeTestKeypairs, USER_A } from './helpers/auth-helpers';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';

const FRAME_W = 1280;
const FRAME_H = 720;
const FRAME_COUNT = 8;
const QUIET_ZONE_MODULES = 2; // the app's own raster margin
const INVITE_RELAY = 'wss://relay.example.com';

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
    relayHint: INVITE_RELAY,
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

  for (const { occupancy, path, button, locale, desktop } of [
    { occupancy: 0.9, path: '/', button: 'Scan QR code', locale: 'en', desktop: false },
    { occupancy: 0.35, path: '/groups/', button: 'Scan QR code', locale: 'en', desktop: false },
    { occupancy: 0.9, path: '/contacts/', button: 'Scan contact card', locale: 'en', desktop: true },
    { occupancy: 0.9, path: '/groups/', button: 'Einladungslink scannen', locale: 'de', desktop: true },
  ]) {
    test(`${button} on ${path} opens the invitation at ${Math.round(occupancy * 100)}% frame height`, async ({}, testInfo) => {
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
        const context = await browser.newContext({ baseURL, locale, hasTouch: !desktop, viewport: desktop ? { width: 1280, height: 800 } : { width: 390, height: 844 } });
        page = await context.newPage();
        await page.goto(path);
        if (path === '/groups/' && !desktop) {
          await expect(page.getByTestId('create-group-btn')).toBeVisible();
          await expect(page.getByRole('button', { name: 'Scan invitation link' })).toBeHidden();
        }
        await page.getByRole('button', { name: button, exact: true }).click();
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
        expect(new URL(page.url()).searchParams.get('relay')).toBe(INVITE_RELAY);
        await expect(page.getByTestId('qr-scan-fab-modal')).toBeHidden();
        if (path === '/groups/') {
          await expect(page.getByText('Mushroom Lovers', { exact: false }).first()).toBeVisible();
        }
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

for (const { blocked, uppercase, duplicate = false } of [
  { blocked: false, uppercase: false },
  { blocked: true, uppercase: false },
  { blocked: false, uppercase: true },
  { blocked: true, uppercase: true },
  { blocked: true, uppercase: true, duplicate: true },
]) {
  const keyDescription = duplicate ? 'legacy uppercase plus an active duplicate' : uppercase ? 'legacy uppercase' : 'lowercase';
  test(`scanning an existing ${blocked ? 'blocked' : 'active'} contact with a ${keyDescription} key opens its named notice`, async ({}, testInfo) => {
    test.setTimeout(60_000);
    await computeTestKeypairs({ perTest: true });
    const secretKey = generateSecretKey();
    const peer = getPublicKey(secretKey);
    const nickname = 'Aspen';
    const card = await encodeCard(peer, { nickname, createdAt: Math.floor(Date.now() / 1000) },
      async (event) => finalizeEvent(event, secretKey));
    const directory = mkdtempSync(join(tmpdir(), 'few-qr-contact-'));
    const video = join(directory, 'contact.y4m');
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    try {
      await writeQrY4m(video, buildShareUrl(card), 0.65);
      browser = await chromium.launch({
        args: [
          '--use-fake-ui-for-media-stream',
          '--use-fake-device-for-media-stream',
          `--use-file-for-fake-video-capture=${video}`,
        ],
      });
      const context = await browser.newContext({
        baseURL: testInfo.project.use.baseURL,
        hasTouch: true,
        viewport: { width: 412, height: 839 },
      });
      await suppressErrorOverlay(context);
      await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex }) => {
        localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
        localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname: 'Brooke', avatar: null }));
      }, USER_A);
      const page = await context.newPage();
      if (!blocked && !uppercase) {
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('/contacts/');
        await expect(page.getByTestId('contacts-empty-state')).toBeVisible();
        await expect(page.getByTestId('qr-scan-fab')).toBeHidden();
        await page.getByRole('button', { name: 'Scan contact card', exact: true }).click();
        await expect(page).toHaveURL(new RegExp(`/contacts/?.*id=${peer}`), { timeout: 20_000 });
        await page.setViewportSize({ width: 412, height: 839 });
      } else {
        await page.goto(`/add/#c=${card}`);
      }
      await expect(page.getByTestId('contact-added-success')).toBeVisible();
      if (blocked) {
        await page.getByTestId('contact-detail-view-profile').click();
        await page.getByTestId('profile-archive').click();
        await page.getByTestId('block-confirm-btn').click();
        await expect(page.getByTestId('profile-blocked-notice')).toBeVisible();
      }
      const storedKey = uppercase ? peer.toUpperCase() : peer;
      if (uppercase) {
        await page.evaluate(({ peer, storedKey, duplicate }) => {
          const contacts = JSON.parse(localStorage.getItem('lp_contacts_v1')!);
          contacts[storedKey] = { ...contacts[peer], pubkeyHex: storedKey };
          delete contacts[storedKey].pendingConfirmationSince;
          if (duplicate) {
            contacts[peer].archivedAt = null;
          } else {
            delete contacts[peer];
          }
          localStorage.setItem('lp_contacts_v1', JSON.stringify(contacts));
        }, { peer, storedKey, duplicate });
      }

      await page.goto('/contacts/');
      const row = page.getByTestId(`contact-card-${storedKey}`);
      if (blocked && !duplicate) {
        await expect(page.getByTestId('contacts-hidden-state')).toBeVisible();
        await expect(row).toHaveCount(0);
      } else if (!blocked) {
        await expect(row).toBeVisible();
      }
      await page.getByRole('button', { name: 'Scan QR code' }).click();
      await expect(page.getByTestId('qr-scan-fab-modal')).toBeHidden({ timeout: 20_000 });
      await expect(page).toHaveURL(new RegExp(`/contacts/?.*id=${peer}`));
      await expect(page.getByTestId('contact-already-exists-info')).toHaveText(blocked
        ? 'Aspen is already in your contacts, but you have blocked them.'
        : 'Aspen was already in your contacts.');
      if (blocked) {
        await expect(page.getByTestId('chat-scroll-container')).toHaveCount(0);
        await expect(page.getByTestId('chat-input')).toHaveCount(0);
        await expect(page.getByTestId('contact-detail-view-profile')).toHaveCount(0);
        const archivedAt = await page.evaluate((pubkey) =>
          JSON.parse(localStorage.getItem('lp_contacts_v1') ?? '{}')[pubkey]?.archivedAt,
        storedKey);
        expect(archivedAt).toBeTruthy();
      } else {
        await expect(page.getByTestId('chat-input')).toBeVisible();
      }
    } finally {
      await browser?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
