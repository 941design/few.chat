import { test, expect } from '@playwright/test';

/**
 * Epic: mobile-qr-scanner, story S2 — the FAB and its scanner entry point.
 * Non-relay bucket: filename deliberately avoids the `groups-*`/`dm-*`
 * globs `playwright.config.ts` routes to the strfry/Docker project, so this
 * spec runs on `next dev` alone (see CLAUDE.md's E2E gate section).
 *
 * The real camera decode -> resolveScanDestination -> navigate path (AC-
 * SCAN-2) is covered by qr-scan-invite-camera.spec.ts, which feeds a real
 * invite QR through a y4m fake camera; it is not repeated here.
 *
 * AC-SCAN-1's negative branches (camera unavailable / permission denied)
 * are ALSO not exercised here, despite the story brief's expectation that
 * `canUseCameraQrScanner()` reads false headless: this repo's single
 * Playwright chromium project launches with `--use-fake-device-for-media-
 * stream --use-fake-ui-for-media-stream` (playwright.config.ts, required by
 * the calls e2e suite), which makes `isSecureContext` true, exposes a fake
 * `videoinput` device, and auto-grants the permission prompt. Verified by a
 * direct in-page probe during implementation: `canUseCameraQrScanner()`
 * evaluates true and `getUserMedia({video:true})` succeeds under this
 * config, so the camera actually starts rather than falling back to the
 * unavailable/permission-denied message. What IS asserted below is the
 * positive half of AC-SCAN-1 that's actually reachable here: tapping the
 * FAB opens the scanner surface with the real translated chrome and no
 * error alert — i.e. not a broken/blank view.
 */
test.describe('Mobile QR scanner FAB', () => {
  test.use({ hasTouch: true });

  test('shows the scanner tab only below the desktop breakpoint on touch screens', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(page.getByTestId('qr-scan-fab')).toBeVisible();

    await page.setViewportSize({ width: 992, height: 800 });
    await expect(page.getByTestId('qr-scan-fab')).toBeHidden();
  });

  test('stays visible on an open-chat route the way the bottom tab bar does', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(page.getByTestId('qr-scan-fab')).toBeVisible();
    await expect(page.getByTestId('mobile-bottom-nav')).toBeVisible();

    // The bottom tab bar is the primary mobile navigation: it must remain
    // present and fixed on every route, including an open chat (`?id=`). An
    // arbitrary id exercises the open-chat branch without seeding a contact.
    await page.goto('/contacts?id=nonexistent-probe');
    await expect(page.getByTestId('mobile-bottom-nav')).toBeVisible();
    await expect(page.getByTestId('qr-scan-fab')).toBeVisible();
  });

  test('is not a member of the hamburger overlay', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByTestId('mobile-menu-btn').click();

    const overlay = page.getByTestId('mobile-nav');
    await expect(overlay).toBeVisible();
    await expect(overlay.getByTestId('qr-scan-fab')).toHaveCount(0);
    // navItems is unchanged by this epic — still exactly Contacts + Groups.
    await expect(overlay.getByRole('link', { name: 'Contacts' })).toBeVisible();
    await expect(overlay.getByRole('link', { name: 'Groups' })).toBeVisible();
  });

  test('loading Contacts leaves the camera scanner unloaded until the user opens it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let requests = 0;
    await page.route('**/_next/static/chunks/**/*.js*', async route => {
      const response = await route.fetch();
      if ((await response.text()).includes('npub-qr-video')) requests++;
      await route.fulfill({ response });
    });
    await page.goto('/contacts/');
    await expect(page.getByTestId('contacts-page')).toBeVisible();
    expect(requests).toBe(0);
    await page.getByTestId('qr-scan-fab').click();
    await expect(page.getByTestId('npub-qr-video')).toBeVisible();
    await page.unrouteAll({ behavior: 'wait' });
    expect(requests).toBe(1);
  });

  test('downloads the scanner body on demand and retries a failed download', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let requests = 0;
    // Identify the scanner by its own alert, independent of build-specific chunk IDs.
    await page.route('**/_next/static/chunks/**/*.js*', async route => {
      const response = await route.fetch();
      if ((await response.text()).includes('qr-scan-unrecognised') && ++requests === 1) {
        await route.abort();
        return;
      }
      await route.fulfill({ response });
    });
    await page.goto('/');
    const tab = page.getByTestId('qr-scan-fab');
    await expect(tab).toBeVisible();
    await expect.poll(() => page.evaluate(() => !!localStorage.getItem('lp_nostrIdentity_v1'))).toBe(true);
    expect(requests).toBe(0);
    await tab.click();
    const modal = page.getByTestId('qr-scan-fab-modal');
    await expect(modal.getByRole('alert')).toContainText('Could not load the QR scanner.');
    await expect(modal.locator('video')).toHaveCount(0);
    await modal.getByRole('button', { name: 'Retry' }).click();
    await expect(modal.getByTestId('npub-qr-video')).toBeVisible();
    await page.unrouteAll({ behavior: 'wait' });
    expect(requests).toBe(2);
  });

  test('tapping the FAB opens the scanner and it settles with no broken view', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    await page.getByTestId('qr-scan-fab').click();

    const modal = page.getByTestId('qr-scan-fab-modal');
    await expect(modal).toBeVisible();
    // The overlay deliberately carries no header/hint text (project UI rule —
    // a live viewfinder is a self-explanatory "scan" affordance); the dialog's
    // accessible name comes from ModalContent's aria-label, not a visible
    // heading. So there is no chrome copy to assert here — correctness is the
    // scanner mounting and settling (below).

    // Wait for the camera pipeline (fake device under this project's launch
    // args) to actually settle. `npub-qr-video` is a NON-gate: the <video>
    // element renders unconditionally from first paint (NpubQrScanner.tsx),
    // so asserting it visible passes immediately and proves nothing about
    // whether the pipeline resolved (gate-remediation Finding C). The real
    // settle signal is `setStarting(false)`, which fires on BOTH the
    // success and error paths and removes the "Starting camera" overlay
    // from the DOM — wait for that overlay to disappear via an auto-
    // retrying assertion, THEN confirm no error alert surfaced. A real
    // camera-unavailable/permission-denied case would still render
    // `npub-qr-scan-error` at that point instead. No fixed wait
    // (gate-remediation Finding 3 / this Finding C, per CLAUDE.md's
    // documented e2e anti-pattern).
    await expect(page.getByTestId('npub-qr-video')).toBeVisible();
    await expect(page.getByTestId('npub-qr-starting-overlay')).toBeHidden();
    await expect(page.getByTestId('npub-qr-scan-error')).toHaveCount(0);

    const viewfinder = page.getByTestId('qr-viewfinder');
    const video = page.getByTestId('npub-qr-video');
    const zoom = modal.getByRole('button', { name: '2× zoom' });
    const magnification = () => video.evaluate((element: HTMLVideoElement) => {
      const track = (element.srcObject as MediaStream).getVideoTracks()[0];
      return (track.getSettings().zoom ?? 1) * Number(getComputedStyle(element).scale);
    });
    await expect(zoom).toHaveText('2×');
    await expect.poll(magnification).toBeCloseTo(2);
    await zoom.click();
    await expect.poll(magnification).toBeCloseTo(1);
    await zoom.click();
    await expect.poll(magnification).toBeCloseTo(2);
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(async () => {
        const box = await viewfinder.boundingBox();
        if (!box) return false;
        return [box.width / viewport.width, box.height / viewport.height]
          .every(ratio => ratio >= 0.5 && ratio <= 0.6);
      }).toBe(true);
    }
    await modal.getByRole('button', { name: 'Close' }).click();
    await expect(modal).toBeHidden();
  });
});
