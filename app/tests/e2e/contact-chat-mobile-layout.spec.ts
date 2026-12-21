import { expect, test } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { bootIdentity } from './helpers/contact-card';
import { seedContact } from './helpers/group-setup';
import { seedChatHistory } from './helpers/chat-history';

test.use({ hasTouch: true });

test('mobile contact chat uses the visible height above the bottom navigation', async ({ browser }) => {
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
      const nav = (await navigation.boundingBox())!;
      return {
        inputFits: input.y >= main.y && input.y + input.height <= nav.y,
        sendFits: button.y >= main.y && button.y + button.height <= nav.y,
        viewportBottom: Math.round(nav.y + nav.height),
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

    // Mobile browsers can shrink only the visual viewport for the keyboard.
    const resizeVisibleViewport = (height: number, offsetTop = 0) =>
      page.evaluate(({ height, offsetTop }) => {
        const viewport = window.visualViewport!;
        Object.defineProperty(viewport, 'height', { configurable: true, value: height });
        Object.defineProperty(viewport, 'offsetTop', { configurable: true, value: offsetTop });
        viewport.dispatchEvent(new Event('resize'));
        viewport.dispatchEvent(new Event('scroll'));
      }, { height, offsetTop });
    const scrollHistoryTo = (top: number) => history.evaluate((el, top) => new Promise<void>((resolve) => {
      el.addEventListener('scroll', () => resolve(), { once: true });
      el.scrollTop = top;
    }), top);

    const earlierMessagePosition = await history.evaluate((el) => el.scrollHeight - el.clientHeight - 60);
    await scrollHistoryTo(earlierMessagePosition);
    await resizeVisibleViewport(650);
    await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: 650 });
    await expect.poll(() => history.evaluate((el) => el.scrollTop)).toBe(earlierMessagePosition);
    await scrollHistoryTo(10_000);

    const draft = Array.from({ length: 12 }, (_, line) => `Draft line ${line + 1}`).join('\n');
    await composer.fill(draft);
    await resizeVisibleViewport(510);
    await expect.poll(composerBounds).toEqual({ inputFits: true, sendFits: true, viewportBottom: 510 });
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

    await resizeVisibleViewport(255, 98);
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

    await page.setViewportSize({ width: 1024, height: 839 });
    await expect(history).toHaveCSS('mask-image', 'none');
    await expect(history.locator('..')).toHaveCSS('height', '400px');

    await page.setViewportSize({ width: 412, height: 839 });
    await page.goto('/feedback');
    await expect(page.getByTestId('feedback-page')).toBeVisible();
    await expect(history).toHaveCSS('mask-image', 'none');
    await expect(history.locator('..')).toHaveCSS('height', '400px');
  } finally {
    await context.close();
  }
});
