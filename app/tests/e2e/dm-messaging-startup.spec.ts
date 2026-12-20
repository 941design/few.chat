import { test, expect } from '@playwright/test';

test('a fresh homepage and a returning account both subscribe without interaction', async ({ page }) => {
  let firstAccount: string | undefined;
  for (const route of ['/', '/profile/']) {
    await page.goto(route);
    await expect.poll(() => page.evaluate(() => performance.getEntriesByType('mark')
      .map(entry => entry.name).filter(name => name.startsWith('few:messaging:')).sort()))
      .toEqual(['dm-subscribed', 'groups', 'identity', 'requested'].map(name => 'few:messaging:' + name));
    const account = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('lp_nostrIdentity_v1') ?? '{}').pubkeyHex);
    expect(account).toMatch(/^[a-f0-9]{64}$/);
    firstAccount ??= account;
    expect(account).toBe(firstAccount);
  }
});

// The relay suite runs next dev, which names async chunks after their modules.
test('the profile appears while the messaging chunk is still pending', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  await page.route(/\/chunks\/src_components_AccountSession_tsx[^/]*\.js/, async route => {
    held = true;
    await gate;
    await route.continue();
  });
  try {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect.poll(() => held).toBe(true);
    await expect(page.getByTestId('header-profile-chip').locator('img')).toBeVisible();
    await expect.poll(() => page.evaluate(() => performance.getEntriesByName('few:messaging:identity').length)).toBe(1);
    expect(await page.evaluate(() => performance.getEntriesByName('few:messaging:groups').length)).toBe(0);
  } finally {
    release();
  }
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName('few:messaging:groups').length)).toBe(1);
});

test('returning home requests messaging before the identity download finishes', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => performance.getEntriesByName('few:messaging:dm-subscribed').length > 0);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false;
  await page.route(/\/chunks\/src_components_IdentitySession_tsx[^/]*\.js/, async route => {
    held = true;
    await gate;
    await route.continue();
  });
  const messaging = page.waitForRequest(/\/chunks\/src_components_AccountSession_tsx[^/]*\.js/);
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await messaging;
    await expect.poll(() => held).toBe(true);
    expect(await page.evaluate(() => performance.getEntriesByName('few:messaging:identity').length)).toBe(0);
  } finally {
    release();
  }
  await expect.poll(() => page.evaluate(() => performance.getEntriesByName('few:messaging:dm-subscribed').length)).toBe(1);
});

for (const bundle of ['IdentitySession', 'AccountSession']) {
  test(`a failed ${bundle} download offers a working reload`, async ({ page }) => {
    const chunk = new RegExp(`/chunks/src_components_${bundle}_tsx[^/]*[.]js`);
    await page.route(chunk, route => route.abort());
    await page.goto('/contacts');
    const fallback = page.getByTestId('session-load-failed');
    await expect(fallback.getByRole('alert')).toBeVisible();
    await page.unroute(chunk);
    await fallback.getByRole('button').click();
    await page.waitForFunction(() => performance.getEntriesByName('few:messaging:dm-subscribed').length > 0);
    await expect(fallback).toHaveCount(0);
  });
}
