import { expect, test, type Locator, type Page } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { BASE_URL, newIdentityPage } from './helpers/contact-card';
import { seedChatHistory } from './helpers/chat-history';
import { openGroupChat, openGroupSettings } from './helpers/group-settings';
import { createGroup, seedContact } from './helpers/group-setup';

async function expectOutline(button: Locator) {
  await expect(button).toHaveCSS('border-top-width', '1px');
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
}

async function expectReflow(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const main = document.querySelector('main')!;
    return Math.max(document.documentElement.scrollWidth - innerWidth, main.scrollWidth - main.clientWidth);
  })).toBeLessThanOrEqual(1);
}

// Visibility alone passes when a fixed tab covers a focused menu item.
async function expectMenuAccess(page: Page) {
  const menu = page.getByTestId('mobile-menu-btn');
  await menu.click();
  const settings = page.getByTestId('mobile-nav-settings-link');
  const links = page.getByTestId('mobile-nav').getByRole('link');
  await expect(links).toHaveCount(5);
  for (const link of await links.all()) {
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
  }
  await expect(settings).toBeFocused();
  await expect.poll(() => settings.evaluate(link => {
    const rect = link.getBoundingClientRect();
    return link.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await expect(settings).toBeHidden();
}

test('desktop pages center their content and preserve narrower reading widths', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByTestId('home-subheading')).toBeVisible();
  expect((await page.locator('main > div').first().boundingBox())!.width).toBeGreaterThan(800);
  await expectReflow(page);
  let titleTop: number | undefined;
  for (const [route, width] of [
    ['contacts', 800], ['groups', 800], ['settings', 800], ['profile', 800],
    ['info', 640], ['imprint', 640], ['add', 480],
  ] as const) {
    await page.goto('/' + route);
    const content = page.getByTestId(route + '-page');
    await expect(content).toHaveCSS('width', `${width}px`, { timeout: 20_000 });
    const heading = content.getByRole('heading', { level: 1 });
    const top = (await heading.boundingBox())!.y;
    titleTop ??= top;
    expect(top).toBeCloseTo(titleTop, 0);
    expect((await content.boundingBox())!.x).toBeCloseTo((1440 - width) / 2, 0);
    await expectReflow(page);
  }
});

test('contacts and groups overviews align their actions and separators', async ({ browser }) => {
  await computeTestKeypairs({ perTest: true });
  const { page, context } = await newIdentityPage(browser, USER_A, 'Alex');
  try {
    for (const [route, button] of [['contacts', 'profile-share-card-btn'], ['groups', 'create-group-btn']] as const) {
      await page.goto('/' + route);
      const overview = page.getByTestId(route + '-page');
      const heading = overview.getByRole('heading', { level: 1 });
      const scan = overview.getByRole('button', { name: /^Scan / });
      const action = overview.getByTestId(button);
      const divider = overview.getByRole('separator').first();
      await expect(scan).toBeVisible();
      for (const buttonWithIcon of [scan, action]) {
        await expect(buttonWithIcon.locator('svg[aria-hidden="true"]')).toBeVisible();
      }
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        const title = (await heading.boundingBox())!;
        const first = (await scan.boundingBox())!;
        const second = (await action.boundingBox())!;
        expect(first.y - title.y - title.height).toBeCloseTo(24, 0);
        expect(second.y - first.y).toBeCloseTo(width === 1280 ? 0 : first.height + 12, 0);
        expect((await divider.boundingBox())!.y - second.y - second.height).toBeCloseTo(24, 0);
        await expectReflow(page);
      }
    }
  } finally {
    await context.close();
  }
});

test('group settings keep actions below the identity and leave room for renaming', async ({ browser }) => {
  test.setTimeout(90_000);
  await computeTestKeypairs({ perTest: true });
  const { page, context } = await newIdentityPage(browser, USER_A, 'Alex');
  try {
    await page.goto('/groups');
    const name = 'LongGroupName'.repeat(3);
    await createGroup(page, name);
    await page.getByText(name, { exact: true }).click();
    await openGroupSettings(page);
    const settings = page.getByTestId('group-settings-page');
    await expectOutline(settings.getByTestId('invite-link-btn'));
    const avatar = settings.getByTestId('group-thumbnail');
    await expect(avatar).toHaveCSS('width', '80px');
    for (const buttonWithIcon of [settings.getByTestId('invite-member-btn'), settings.getByTestId('invite-link-btn')]) {
      await expect(buttonWithIcon.locator('svg[aria-hidden="true"]')).toBeVisible();
    }
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const picture = (await avatar.boundingBox())!;
      const heading = (await settings.getByRole('heading', { level: 1 }).boundingBox())!;
      expect(heading.y).toBeCloseTo(picture.y, 0);
      const invite = (await settings.getByTestId('invite-member-btn').boundingBox())!;
      const share = (await settings.getByTestId('invite-link-btn').boundingBox())!;
      expect(invite.x).toBeCloseTo(picture.x, 0);
      expect(invite.y).toBeGreaterThanOrEqual(picture.y + picture.height + 24);
      if (width === 1280) {
        expect(share.y).toBeCloseTo(invite.y, 0);
        expect(share.x).toBeGreaterThan(invite.x + invite.width);
      }
      const divider = (await settings.getByRole('separator').first().boundingBox())!;
      expect(divider.y - share.y - share.height).toBeCloseTo(24, 0);
      const members = settings.getByRole('heading', { name: 'Members', exact: true });
      await expect(members).toHaveCSS('position', 'absolute');
      const firstMember = settings.getByTestId(/^member-item-/).first();
      await expect(firstMember).toBeVisible();
      const you = (await firstMember.getByTestId('member-you-badge').boundingBox())!;
      const admin = (await firstMember.getByTestId(/^admin-badge-/).boundingBox())!;
      const leave = (await firstMember.getByTestId('leave-group-btn').boundingBox())!;
      const profile = (await firstMember.getByTestId(/^member-view-profile-/).boundingBox())!;
      expect(profile.y).toBeCloseTo(leave.y, 0);
      if (width === 1280) {
        expect(admin.x).toBeGreaterThan(you.x + you.width);
        expect(admin.x + admin.width).toBeCloseTo(leave.x - 8, 0);
      }
      expect((await firstMember.boundingBox())!.y - divider.y - divider.height).toBeCloseTo(24, 0);
      await expectReflow(page);
    }
    const ownCard = settings.getByTestId(/^member-item-/).filter({ has: page.getByTestId('member-you-badge') });
    await expect(settings.getByTestId('leave-group-btn')).toHaveCount(1);
    await ownCard.getByTestId('leave-group-btn').click();
    await expect(page.getByTestId('abandon-group-notice')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('abandon-group-notice')).toBeHidden();
    await settings.getByTestId('rename-group-btn').click();
    await expect(settings.getByTestId('rename-group-input')).toHaveValue(name);
    await expectReflow(page);
    await settings.getByTestId('rename-group-cancel').click();
    await openGroupChat(page);
  } finally {
    await context.close();
  }
});

test('profile actions share a row and wrap on narrow screens', async ({ browser }) => {
  test.setTimeout(90_000);
  await computeTestKeypairs({ perTest: true });
  const { page, context } = await newIdentityPage(browser, USER_A, 'Alex');
  try {
    await page.goto('/profile');
    await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue('Alex');
    await expect(page.getByRole('heading', { name: 'Avatar', exact: true })).toHaveCSS('position', 'absolute');
    await seedContact(page, USER_B.npub);
    await page.goto('/groups');
    await createGroup(page, 'Book club');
    await page.goto('/profile?pubkey=' + USER_B.pubkeyHex);
    const send = page.getByTestId('profile-send-dm');
    const add = page.getByTestId('profile-add-to-group-btn');
    const block = page.getByTestId('profile-archive');
    await expect(add).toBeVisible({ timeout: 20_000 });
    for (const buttonWithIcon of [send, add]) {
      await expect(buttonWithIcon.locator('svg[aria-hidden="true"]')).toBeVisible();
    }
    await expectOutline(add);
    await expect(page.getByTestId('profile-page').getByRole('combobox')).toHaveCount(0);
    const first = (await send.boundingBox())!;
    for (const action of [add, block]) {
      const box = (await action.boundingBox())!;
      expect(box.y).toBeCloseTo(first.y, 0);
      expect(box.x).toBeGreaterThan(first.x + first.width);
    }
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expectReflow(page);
      await add.click();
      const picker = page.getByTestId('invite-group-modal-content');
      const submit = picker.getByTestId('invite-submit-btn');
      await expect(submit).toBeDisabled();
      const row = picker.getByRole('button', { name: 'Book club' });
      await row.press('Enter');
      await expect(row).toHaveAttribute('aria-pressed', 'true');
      await expect(submit).toBeEnabled();
      expect(await picker.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.keyboard.press('Escape');
      await expect(picker).toBeHidden();
    }
  } finally {
    await context.close();
  }
});

test('shrinking a desktop window keeps scanning inline and navigation in the header', async ({ page }) => {
  await page.goto('/contacts');
  const scan = page.getByRole('button', { name: 'Scan contact card', exact: true });
  await expect(scan).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('mobile-bottom-nav')).toBeHidden();
  await expect(scan).toBeVisible();
  await expectMenuAccess(page);
  await expectReflow(page);
});

test('the header menu remains operable on every route at 400% equivalent zoom', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 320, height: 200 });
  await page.addInitScript(() => localStorage.setItem('lp_settings_v1', JSON.stringify({ language: 'de' })));
  for (const route of ['/', '/contacts', '/groups', '/add', '/profile', '/settings', '/feedback', '/info', '/imprint', '/theme-preview']) {
    await test.step(route, async () => {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await expectMenuAccess(page);
      await expectReflow(page);
      if (route === '/theme-preview') {
        const grid = page.getByTestId('theme-preview-buttons');
        await expect.poll(() => grid.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      if (route === '/settings') {
        const toggle = page.getByTestId('advanced-settings-toggle');
        await toggle.click();
        await expect(page.getByTestId('add-relay-input')).toBeVisible();
        await expectReflow(page);
      }
    });
  }
});

test('enlarged text, a long nickname, and zoom across the desktop breakpoint', async ({ page }) => {
  await page.setViewportSize({ width: 415, height: 320 });
  await page.goto('/profile');
  const nickname = 'W'.repeat(32);
  await page.getByTestId('profile-nickname-input').fill(nickname);
  await expectMenuAccess(page);
  const menu = page.getByTestId('mobile-menu-btn');
  // Programmatic activation, like a Safari pointer click, does not focus
  // the button by default. Rapidly tabbing after Escape must leave the menu.
  await page.getByTestId('profile-nickname-input').focus();
  await menu.evaluate((button: HTMLButtonElement) => button.click());
  await expect(menu).toBeFocused();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('profile-nickname-input')).toBeFocused();
  await menu.click();
  await page.getByTestId('mobile-nav-settings-link').focus();
  await page.keyboard.press('Tab');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await menu.click();
  const name = page.getByTestId('header-profile-chip').getByTestId('profile-display-name');
  const avatar = page.getByTestId('mobile-header-profile-avatar');
  const settings = page.getByTestId('header-settings-link');
  for (const width of [416, 512, 639, 640, 800, 1024]) {
    await page.setViewportSize({ width, height: 640 });
    await expect(menu).toBeHidden();
    await expect(page.getByTestId('mobile-nav')).toHaveCount(0);
    await expect(page.getByTestId('header-info-link')).toBeVisible();
    await expect(settings).toBeVisible();
    await expect(name).toBeVisible({ visible: width >= 640 });
    await expect(avatar).toBeVisible({ visible: width < 640 });
    await expectReflow(page);
  }
  await expect(name).toHaveText(nickname);
  await expect(name).toHaveCSS('text-overflow', 'ellipsis');
  await expect(page.getByTestId('mobile-nav')).toHaveCount(0);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(name).toBeHidden();
  await expect(settings).toBeVisible();
  await page.setViewportSize({ width: 640, height: 568 });
  await expect(menu).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expectMenuAccess(page);
  await expectReflow(page);
});

test('a contact identifier wraps and a short group chat fits between the navigation bars', async ({ browser }) => {
  test.setTimeout(90_000);
  await computeTestKeypairs({ perTest: true });
  const { page, context } = await newIdentityPage(browser, USER_A, 'Group admin');
  try {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/profile?pubkey=' + USER_B.pubkeyHex);
    await expect(page.getByTestId('profile-send-dm')).toBeVisible();
    await expectReflow(page);

    await page.goto('/groups');
    const name = 'LongGroupName'.repeat(3);
    await createGroup(page, name);
    await page.getByText(name, { exact: true }).click();
    await expect(page.getByTestId('group-detail-page')).toBeVisible();
    const groupId = new URL(page.url()).searchParams.get('id')!;
    await seedChatHistory(page, groupId, USER_A.pubkeyHex);
    await page.reload();
    const history = page.getByTestId('chat-scroll-container');
    await expect(history.getByText('Saved message 24', { exact: true })).toBeVisible();
    await expect(history).toHaveAttribute('aria-busy', 'false');
    await expect(page.getByTestId('chat-input')).toHaveCSS('font-size', '16px');
    await page.setViewportSize({ width: 320, height: 200 });
    await expectReflow(page);
    await expect.poll(() => history.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(1);
    await history.evaluate(el => el.parentElement!.scrollIntoView({ block: 'end' }));
    await expect(history).toBeInViewport({ ratio: 0.99 });
    await expect(page.getByTestId('chat-input')).toBeInViewport({ ratio: 0.99 });
    await expectMenuAccess(page);

    // Emptying an edit adds validation text above the input. The entire
    // composer can now be taller than the space between the bars.
    const lastRow = history.getByRole('group').filter({ hasText: 'Saved message 24' });
    await lastRow.hover();
    await lastRow.locator('[data-testid^="action-edit-"]').click();
    await expect(page.getByTestId('chat-edit-banner')).toBeVisible();
    await page.getByTestId('chat-input').fill('');
    await expect(page.getByTestId('chat-edit-empty-hint')).toBeVisible();
    await expect(page.getByTestId('chat-input')).toBeInViewport({ ratio: 0.99 });
    await expect(page.getByTestId('chat-send-btn')).toBeInViewport({ ratio: 0.99 });
  } finally {
    await context.close();
  }
});

test('phone pinch zoom restores the original navigation and viewport', async ({ browser }) => {
  const page = await browser.newPage({ baseURL: BASE_URL, isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });
  try {
    await page.goto('/');
    const menu = page.getByTestId('mobile-menu-btn');
    await page.setViewportSize({ width: 768, height: 844 });
    await expect(menu).toBeVisible();
    await expect(page.getByTestId('mobile-bottom-nav')).toBeVisible();
    await expect(page.getByTestId('header-settings-link')).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(menu).toBeVisible();
    const session = await page.context().newCDPSession(page);
    for (const pageScaleFactor of [2, 3, 1]) {
      await session.send('Emulation.setPageScaleFactor', { pageScaleFactor });
      await expect.poll(() => page.evaluate(() => Math.round(window.visualViewport!.width)))
        .toBe(390 / pageScaleFactor);
      await expectReflow(page);
    }
    await expect(menu).toBeInViewport({ ratio: 1 });
    await menu.click();
    await page.getByTestId('mobile-nav-settings-link').click();
    await expect(page.getByTestId('settings-page')).toBeVisible();
  } finally {
    await page.context().close();
  }
});
