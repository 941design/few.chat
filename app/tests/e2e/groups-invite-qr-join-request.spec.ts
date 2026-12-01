import { test, expect } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';

test('a request sent while the invite QR is displayed reaches the group admin', async ({ browser }) => {
  test.setTimeout(120_000);
  await computeTestKeypairs();
  const admin = await browser.newContext();
  const guest = await browser.newContext();
  try {
    for (const [context, user, nickname] of [[admin, USER_A, 'Host'], [guest, USER_B, 'Guest']] as const) {
      await suppressErrorOverlay(context);
      await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
        localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
        localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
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
    await hostPage.getByTestId('invite-link-btn').click();
    const modal = hostPage.getByTestId('generate-invite-link-modal');
    await expect(modal).toBeVisible();
    const inviteUrl = await hostPage.getByTestId('invite-link-url').innerText();
    expect(inviteUrl).toContain('/groups/?join=');

    // Scanning a QR does not close the host's dialog or press Copy Link.
    const guestPage = await guest.newPage();
    const url = new URL(inviteUrl);
    await guestPage.goto(url.pathname + url.search);
    await expect(guestPage.getByTestId('invite-awaiting-banner')).toBeVisible({ timeout: 30_000 });
    await guestPage.getByTestId('invite-awaiting-request-btn').click();
    const nonce = url.searchParams.get('join');
    expect(nonce).toBeTruthy();
    await expect(guestPage.getByTestId(`outbound-request-card-${nonce!.slice(0, 6)}`)).toBeVisible({ timeout: 30_000 });
    await expect(modal).toBeVisible();

    // Allow the host's live inbox to process the delivered request while the QR is open.
    await hostPage.waitForTimeout(5_000);
    // The host can close the QR and approve the request the guest just sent.
    await modal.getByRole('button', { name: 'Close' }).click();
    await expect(hostPage.locator('[data-testid^="pending-request-row-"]', { hasText: 'Guest' })).toBeVisible({ timeout: 30_000 });
  } finally {
    await admin.close();
    await guest.close();
  }
});
