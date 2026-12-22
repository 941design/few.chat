import { expect, test, type Page } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { bootIdentity, newIdentityPage } from './helpers/contact-card';
import { createGroup, seedContact } from './helpers/group-setup';
import { seedChatHistory } from './helpers/chat-history';

test.use({ hasTouch: true });

// Mobile browsers can shrink only the visual viewport for the keyboard.
const resizeVisibleViewport = (page: Page, height: number, offsetTop = 0) =>
  page.evaluate(({ height, offsetTop }) => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', { configurable: true, value: height });
    Object.defineProperty(viewport, 'offsetTop', { configurable: true, value: offsetTop });
    viewport.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('scroll'));
  }, { height, offsetTop });

async function expectDesktopChatToFillWindow(page: Page) {
  const history = page.getByTestId('chat-scroll-container');
  const composer = page.getByTestId('chat-input');
  await page.setViewportSize({ width: 1280, height: 900 });
  // Wait for the visual viewport resize handler before measuring the baseline.
  await expect.poll(async () => {
    const main = (await page.getByRole('main').boundingBox())!;
    return main.y + main.height;
  }).toBeCloseTo(900, 0);
  await expect(history).toHaveCSS('mask-image', 'none');
  const thread = page.getByTestId(/^(contact|group)-detail-page$/);
  await expect(thread).toHaveCSS('width', '800px');
  expect((await thread.boundingBox())!.x).toBeCloseTo((1280 - 800) / 2, 0);
  await expect(thread.locator('a[href="/contacts/"], a[href="/groups/"]')).toHaveCount(0);
  const heading = thread.getByRole('heading', { level: 1 });
  const avatar = thread.getByTestId(/^(contact|group)-detail-avatar$/);
  const action = thread.getByTestId(/^(contact-detail-view-profile|group-settings-btn)$/);
  await expect(avatar).toHaveCSS('height', '56px');
  const headerTop = (await heading.boundingBox())!.y;
  for (const width of [992, 991, 900, 768, 767, 390, 320, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(heading).toHaveCSS('font-size', '30px');
    expect((await heading.boundingBox())!.y).toBeCloseTo(headerTop, 0);
    const icon = (await action.boundingBox())!;
    const picture = (await avatar.boundingBox())!;
    expect(icon.y + icon.height / 2).toBeCloseTo(picture.y + picture.height / 2, 0);
    expect(icon.x + icon.width).toBeCloseTo(picture.x + (await thread.boundingBox())!.width, 0);
    if (width >= 900) await expect(thread).toHaveCSS('width', '800px');
  }
  await expect(composer).toBeInViewport({ ratio: 1 });
  const initialHeight = (await history.boundingBox())!.height;
  await page.setViewportSize({ width: 1280, height: 1100 });
  await expect.poll(async () => (await history.boundingBox())!.height - initialHeight).toBeCloseTo(200, 0);
  await expect.poll(async () => {
    const input = (await composer.boundingBox())!;
    return 1100 - input.y - input.height;
  }).toBeLessThanOrEqual(64);
  await page.setViewportSize({ width: 1280, height: 600 });
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expect(history).toBeInViewport({ ratio: 0.99 });
}

test('mobile contact chat reclaims the bottom navigation space while typing', async ({ browser }) => {
  await computeTestKeypairs({ perTest: true });
  const { context, page } = await bootIdentity(browser, USER_A, 'Mobile Chat');

  try {
    await page.setViewportSize({ width: 412, height: 839 });
    await seedContact(page, USER_B.npub);
    const threadId = `dm:${USER_B.pubkeyHex}`;
    await seedChatHistory(page, threadId, USER_A.pubkeyHex);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const composer = page.getByTestId('chat-input');
    const send = page.getByTestId('chat-send-btn');
    const navigation = page.getByTestId('mobile-bottom-nav');
    const history = page.getByTestId('chat-scroll-container');
    const composerBounds = async () => {
      const input = (await composer.boundingBox())!;
      const button = (await send.boundingBox())!;
      const main = (await page.getByRole('main').boundingBox())!;
      const nav = await navigation.boundingBox();
      const bottom = nav?.y ?? main.y + main.height;
      return {
        inputFits: input.y >= main.y && input.y + input.height <= bottom,
        sendFits: button.y >= main.y && button.y + button.height <= bottom,
        viewportBottom: Math.round(bottom + (nav?.height ?? 0)),
      };
    };
    await expect(composer).toBeVisible();
    await expect(page.getByTestId('contact-added-success')).toBeVisible();
    await expect(history.getByText('Saved message 24', { exact: true })).toBeVisible();
    await expect(history).toHaveAttribute('aria-busy', 'false', { timeout: 20_000 });
    const distanceFromBottom = () => history.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

    await expect.poll(async () => {
      const input = (await composer.boundingBox())!;
      const nav = (await navigation.boundingBox())!;
      return Math.abs(nav.y - input.y - input.height);
    }).toBeLessThanOrEqual(12);
    await expect(history).toHaveCSS('mask-image', /linear-gradient\(.*6px\)/);

    const scrollHistoryTo = (top: number) => history.evaluate((el, top) => new Promise<void>((resolve) => {
      el.addEventListener('scroll', () => resolve(), { once: true });
      el.scrollTop = top;
    }), top);

    const earlierMessagePosition = await history.evaluate((el) => el.scrollHeight - el.clientHeight - 60);
    await scrollHistoryTo(earlierMessagePosition);
    await resizeVisibleViewport(page, 650);
    await expect(navigation).toBeVisible();
    await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: 650 });
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(earlierMessagePosition);
    await resizeVisibleViewport(page, 839);
    await composer.focus();
    await expect(navigation).toBeVisible();
    await resizeVisibleViewport(page, 510);
    await expect(navigation).toBeHidden();
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(earlierMessagePosition);
    await scrollHistoryTo(10_000);

    const draft = Array.from({ length: 12 }, (_, line) => `Draft line ${line + 1}`).join('\n');
    await composer.fill(draft);
    await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: 510 });
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

    await resizeVisibleViewport(page, 255, 98);
    await expect(navigation).toBeHidden();
    await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: 353 });
    await expect(composer).toBeFocused();
    await composer.fill('Short draft');
    await composer.fill(draft);
    await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: 353 });
    await expect(composer).toHaveValue(draft);

    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Reflect.deleteProperty(viewport, 'height');
      Reflect.deleteProperty(viewport, 'offsetTop');
      viewport.dispatchEvent(new Event('resize'));
    });
    await expect.poll(async () => {
      const nav = (await navigation.boundingBox())!;
      return Math.round(nav.y + nav.height);
    }).toBe(839);

    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue(draft);
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

    // Reflow while the short thread header and an existing draft compete
    // for space. The input must be reachable even before it receives focus.
    await composer.fill('');
    await composer.blur();
    for (const [width, height] of [[512, 320], [427, 267], [320, 200]]) {
      await page.setViewportSize({ width, height });
      await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: height });
      await expect.poll(async () => (await history.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expect(history).toBeInViewport({ ratio: 0.99 });
      await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
    }
    await page.getByTestId('contact-detail-avatar').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('contact-detail-avatar')).toBeInViewport();
    await composer.fill(draft);
    await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: 200 });
    await expect(composer).toHaveValue(draft);

    await expectDesktopChatToFillWindow(page);

    await page.setViewportSize({ width: 412, height: 839 });
    await page.goto('/feedback');
    await expect(page.getByTestId('feedback-page')).toBeVisible();
    await expect(history).toHaveCSS('mask-image', 'none');
    await expect(history.locator('..')).toHaveCSS('height', '400px');
    await page.setViewportSize({ width: 320, height: 839 });
    await expect(composer).toHaveCSS('font-size', '16px');
    await expect.poll(() => composer.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
    await page.getByRole('main').getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-page')).toBeVisible();
  } finally {
    await context.close();
  }
});

test('mobile group chat keeps navigation until the keyboard opens and restores it on dismissal', async ({ browser }) => {
  await computeTestKeypairs({ perTest: true });
  // Group creation alone can use 30 seconds before the viewport checks begin.
  test.setTimeout(60_000);
  const { context, page } = await newIdentityPage(browser, USER_A, 'Group admin');
  try {
    await page.goto('/groups');
    await createGroup(page, 'Keyboard');
    await page.getByText('Keyboard', { exact: true }).click();
    const composer = page.getByTestId('chat-input');
    const navigation = page.getByTestId('mobile-bottom-nav');
    await expectDesktopChatToFillWindow(page);
    await page.setViewportSize({ width: 412, height: 839 });
    await composer.fill('Still typing');
    await resizeVisibleViewport(page, 790);
    await expect(navigation).toBeVisible();
    await resizeVisibleViewport(page, 510);
    await expect(navigation).toBeHidden();
    await expect(page.getByTestId('mobile-menu-btn')).toBeInViewport();
    await expect.poll(async () => {
      const input = (await composer.boundingBox())!;
      return Math.abs(510 - input.y - input.height);
    }).toBeLessThanOrEqual(12);
    await resizeVisibleViewport(page, 839);
    await expect(navigation).toBeVisible();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue('Still typing');

    await resizeVisibleViewport(page, 510);
    await composer.blur();
    await resizeVisibleViewport(page, 600);
    await expect(navigation).toBeHidden();
    await resizeVisibleViewport(page, 839);
    await expect(navigation).toBeVisible();
  } finally {
    await context.close();
  }
});
