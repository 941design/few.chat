import { expect, test } from '@playwright/test';

test.describe('static homepage', () => {
  test.use({ javaScriptEnabled: false });

  test('includes readable content, links and navigation icons before JavaScript', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome to few.chat');
    for (const route of ['contacts', 'groups', 'profile', 'info']) {
      const tile = page.getByTestId(`home-${route}-btn`);
      await expect(tile).toBeVisible();
      await expect(tile).toHaveAttribute('href', new RegExp(`^/${route}/?$`));
    }
    for (const id of ['header-info-link', 'header-settings-link']) {
      await expect(page.getByTestId(id).locator('svg.iconify--lucide path').first()).toHaveAttribute('d', /.+/);
    }
  });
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
  // The header avatar is small enough for the thumbnail at this pixel density.
  await expect.poll(() => avatar.evaluate(image => {
    const { currentSrc, naturalWidth } = image as HTMLImageElement;
    return naturalWidth > 0 && new URL(currentSrc).pathname;
  })).toMatch(/^\/avatar-thumbs\/[\w-]+\.webp$/);
  await expect.poll(() => page.evaluate(() => !!localStorage.getItem('lp_nostrIdentity_v1'))).toBe(true);
  const src = await avatar.getAttribute('src');
  await page.getByTestId('home-info-btn').click();
  await expect(page.getByTestId('info-page')).toBeVisible();
  await page.getByTestId('nav-logo-chip').click();
  await expect(page.getByTestId('home-info-btn')).toBeVisible();
  await expect(avatar).toHaveAttribute('src', src!);
});

test('a saved theme or language holds the first paint back until it is applied', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('lp_settings_v1', JSON.stringify({ theme: 'lagoon', language: 'de' }));
    // Record whether the page was ever visible with other settings than the saved ones.
    const seen: string[] = [];
    (window as unknown as { __seen: string[] }).__seen = seen;
    const sample = () => {
      const root = document.documentElement;
      if (root && document.body && !root.hasAttribute('data-few-pending')) seen.push(`${root.lang}/${root.dataset.theme}`);
      requestAnimationFrame(sample);
    };
    sample();
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'lagoon');
  const seen = await page.evaluate(() => [...new Set((window as unknown as { __seen: string[] }).__seen)]);
  expect(seen).toEqual(['de/lagoon']);
});

test('a first visit in English with the default theme is never held back', async ({ page }) => {
  await page.addInitScript(() => {
    // The mark would stay until the app has started, far longer than a frame.
    const sample = () => {
      if (document.documentElement?.hasAttribute('data-few-pending')) (window as unknown as { __held: boolean }).__held = true;
      requestAnimationFrame(sample);
    };
    sample();
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome to few.chat');
  expect(await page.evaluate(() => (window as unknown as { __held?: boolean }).__held)).toBeUndefined();
});

test('a fresh account shows the backup reminder on the visible settings control', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(page.getByTestId('gear-backup-dot')).toBeVisible({ timeout: 15_000 });
  await page.setViewportSize({ width: 390, height: 844 });
  const toggle = page.getByTestId('mobile-menu-btn');
  const reminder = page.getByTestId('mobile-menu-backup-dot');
  await expect(reminder).toBeVisible();
  await toggle.click();
  await expect(reminder).toHaveCount(0);
  await expect(page.getByTestId('mobile-nav-settings-backup-dot')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(reminder).toBeVisible();
});
