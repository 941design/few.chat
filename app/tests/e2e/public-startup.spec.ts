import { expect, test } from '@playwright/test';

test('the initial homepage HTML includes readable content and links before JavaScript', async ({ request }) => {
  const response = await request.get('/');
  expect(response.ok()).toBe(true);
  const html = await response.text();
  expect(html).toMatch(/<h1\b[^>]*>Welcome to few\.chat<\/h1>/);
  for (const route of ['contacts', 'groups', 'profile', 'info']) {
    expect(html).toContain(`data-testid="home-${route}-btn"`);
  }
});

test('a damaged wipe marker prevents account and settings initialization', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('lp_deviceWipe_v1', 'invalid');
    localStorage.setItem('__lp_test__', 'untouched');
  });
  await page.goto('/');
  await expect(page.getByTestId('wipe-recovery')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('__lp_test__'))).toBe('untouched');
  expect(await page.evaluate(() => localStorage.getItem('chakra-ui-color-mode'))).toBeNull();
  await expect(page.getByTestId('home-groups-btn')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('lp_'))))
    .toEqual(['lp_deviceWipe_v1']);
});

test('home starts a session and serves a local avatar even after a client-side round trip', async ({ page }) => {
  await page.goto('/');
  const avatar = page.getByTestId('header-profile-chip').locator('img');
  await expect.poll(() => avatar.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(144);
  await expect.poll(() => page.evaluate(() => !!localStorage.getItem('lp_nostrIdentity_v1'))).toBe(true);
  const src = await avatar.getAttribute('src');
  await page.getByTestId('home-info-btn').click();
  await expect(page.getByTestId('info-page')).toBeVisible();
  await page.getByTestId('nav-logo-chip').click();
  await expect(page.getByTestId('home-info-btn')).toBeVisible();
  await expect(avatar).toHaveAttribute('src', src!);
});
