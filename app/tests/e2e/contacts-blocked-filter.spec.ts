import { expect, test } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { newIdentityPage } from './helpers/contact-card';
import { seedContact } from './helpers/group-setup';

test('the blocked contacts filter disables again after the last contact is unblocked', async ({ browser }) => {
  await computeTestKeypairs({ perTest: true });
  const { page, context } = await newIdentityPage(browser, USER_A, 'Alex');
  try {
    await seedContact(page, USER_B.npub);
    await page.goto('/contacts');
    const show = page.getByTestId('contacts-filter-show-hidden');
    await expect(show).toBeDisabled();

    const profile = await context.newPage();
    await profile.goto('/profile?pubkey=' + USER_B.pubkeyHex);
    await profile.getByTestId('profile-archive').click();
    await profile.getByTestId('block-confirm-btn').click();
    await expect(profile.getByTestId('block-confirm-modal')).toBeHidden();

    await expect(show).toBeEnabled();
    const scan = page.getByRole('button', { name: 'Scan contact card' });
    const brand = await scan.evaluate(el => getComputedStyle(el).color);
    await expect(show).toHaveCSS('color', brand);
    await expect(show).toHaveCSS('border-top-color', brand);
    await expect(show).toHaveCSS('border-top-width', '1px');
    await expect(show).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await show.click();
    await page.getByTestId('contact-unblock-' + USER_B.pubkeyHex).click();
    await expect(show).toBeDisabled();
    await expect(page.getByTestId('contact-card-' + USER_B.pubkeyHex)).toBeVisible();
  } finally {
    await context.close();
  }
});
