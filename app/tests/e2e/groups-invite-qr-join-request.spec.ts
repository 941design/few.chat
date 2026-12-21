import { openGroupSettings } from './helpers/group-settings';
import { MANAGE_LINKS_ENABLED } from '../../src/config/features';
import { test, expect } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { readIdbRecord } from './helpers/idb-record';

test('a request sent while the invite QR is displayed reaches the group admin', async ({ browser }) => {
  test.setTimeout(120_000);
  await computeTestKeypairs({ perTest: true });
  const admin = await browser.newContext({ viewport: { width: 412, height: 839 }, isMobile: true, hasTouch: true });
  const guest = await browser.newContext();
  try {
    for (const [context, user, nickname] of [[admin, USER_A, 'Host'], [guest, USER_B, 'Guest']] as const) {
      await suppressErrorOverlay(context);
      await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
        localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
        localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
        localStorage.setItem('lp_settings_v1', JSON.stringify({ theme: 'forest', language: 'en' }));
      }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname });
    }

    const hostPage = await admin.newPage();
    await hostPage.goto('/groups/');
    await expect(hostPage.getByTestId('groups-empty-state')).toBeVisible({ timeout: 60_000 });
    await hostPage.getByTestId('create-group-btn').click();
    await hostPage.getByTestId('create-group-name-input').fill('Mushroom Lovers');
    await hostPage.getByTestId('create-group-submit-btn').click();
    await expect(hostPage.locator('[data-testid^="group-card-"]', { hasText: 'Mushroom Lovers' })).toBeVisible({ timeout: 30_000 });
    await hostPage.locator('[data-testid^="group-card-"]', { hasText: 'Mushroom Lovers' }).click();
    await expect(hostPage.getByTestId('group-detail-page')).toBeVisible();
    await openGroupSettings(hostPage);
    await hostPage.getByTestId('invite-link-btn').click();
    const modal = hostPage.getByTestId('generate-invite-link-modal');
    await expect(modal).toBeVisible();
    const label = modal.getByTestId('invite-link-label-input');
    await label.fill('Printed invitation');
    const urlField = modal.getByTestId('invite-link-url');
    await expect(urlField).toHaveCSS('white-space', 'nowrap');
    await expect(urlField).toHaveCSS('text-overflow', 'ellipsis');
    expect(await urlField.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    const inviteUrl = await urlField.innerText();
    expect(inviteUrl).toContain('/groups/?join=');
    const qr = modal.getByTestId('invite-link-qr-image');
    await expect(qr).toBeVisible();
    await hostPage.addScriptTag({ path: require.resolve('qr-scanner/qr-scanner.legacy.min.js') });
    const decoded = await qr.evaluate(async (image) => {
      const { QrScanner } = window as Window & { QrScanner: typeof import('qr-scanner').default };
      return (await QrScanner.scanImage((image as HTMLImageElement).src, { returnDetailedScanResult: true })).data;
    });
    expect(decoded).toBe(inviteUrl);

    // Scanning a QR does not close the host's dialog or press Copy Link.
    const guestPage = await guest.newPage();
    const url = new URL(decoded);
    await guestPage.goto(url.pathname + url.search);
    await expect(guestPage.getByTestId('invite-awaiting-banner')).toBeVisible({ timeout: 30_000 });
    await guestPage.getByTestId('invite-awaiting-request-btn').click();
    const nonce = url.searchParams.get('join');
    expect(nonce).toBeTruthy();
    await expect(guestPage.getByTestId(`outbound-request-card-${nonce!.slice(0, 6)}`)).toBeVisible({ timeout: 30_000 });
    const request = hostPage.locator('[data-testid^="pending-request-row-"]', { hasText: 'Guest' });
    await expect(request).toBeAttached({ timeout: 30_000 });
    await expect(modal).toBeVisible();

    await admin.grantPermissions(['clipboard-read', 'clipboard-write']);
    const copyLink = modal.getByTestId('invite-link-copy-btn');
    await expect(copyLink).toHaveAccessibleName('Copy Link');
    await expect(copyLink).toHaveText('');
    await expect(copyLink.locator('svg')).toBeVisible();
    await copyLink.click();
    await expect(copyLink).toHaveAccessibleName('Link copied to clipboard');
    expect(await hostPage.evaluate(() => navigator.clipboard.readText())).toBe(inviteUrl);
    await expect.poll(async () => {
      const link = await readIdbRecord<{ label?: string }>(hostPage, 'few-invite-links', 'links', [USER_A.pubkeyHex, nonce!]);
      return link?.label;
    }).toBe('Printed invitation');
    await hostPage.evaluate(async () => {
      await navigator.clipboard.writeText('stale clipboard');
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.name === 'links' && value?.label === 'Label that fails to save') {
          throw new DOMException('Test write failure', 'QuotaExceededError');
        }
        return put.call(this, value, key);
      };
    });
    await label.fill('Label that fails to save');
    await copyLink.click();
    await expect(modal.getByRole('alert')).toHaveText('Could not save the invitation label.');
    await expect(copyLink).toHaveAccessibleName('Link copied to clipboard');
    await expect.poll(() => hostPage.evaluate(() => navigator.clipboard.readText())).toBe(inviteUrl);
    await label.fill('Final printed invitation');
    // Close the QR and check that the host can act on the pending request.
    await modal.getByRole('button', { name: 'Close' }).click();
    await expect(request).toBeVisible({ timeout: 30_000 });
    const name = request.getByText('Guest', { exact: true });
    const badge = request.locator('[data-testid^="member-requested-"]');
    const approve = request.locator('[data-testid^="approve-request-"]');
    const deny = request.locator('[data-testid^="deny-request-"]');
    await expect(name).toBeVisible();
    await expect(badge).toBeVisible();
    await expect(approve).toBeVisible();
    await expect(deny).toBeVisible();
    const nameBox = (await name.boundingBox())!;
    const badgeBox = (await badge.boundingBox())!;
    const requestBox = (await request.boundingBox())!;
    expect(nameBox.y + nameBox.height).toBeLessThanOrEqual(badgeBox.y);
    expect(await name.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    for (const element of [name, badge, approve, deny]) {
      const box = (await element.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(requestBox.x);
      expect(box.x + box.width).toBeLessThanOrEqual(requestBox.x + requestBox.width);
    }
    await expect(request).not.toContainText('npub');
    await approve.click({ trial: true });
    await deny.click({ trial: true });
    if (MANAGE_LINKS_ENABLED) {
      await hostPage.getByTestId('manage-links-btn').click();
      await expect(hostPage.getByTestId(`invite-link-row-${nonce}`).getByText('Final printed invitation')).toBeVisible();
    } else {
      await expect(hostPage.getByTestId('manage-links-btn')).toHaveCount(0);
      await expect(hostPage.getByTestId('invite-link-btn')).toBeVisible();
      await expect.poll(async () => {
        const link = await readIdbRecord<{ label?: string }>(hostPage, 'few-invite-links', 'links', [USER_A.pubkeyHex, nonce!]);
        return link?.label;
      }).toBe('Final printed invitation');
    }
  } finally {
    await admin.close();
    await guest.close();
  }
});
