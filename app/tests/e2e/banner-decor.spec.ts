import { test, expect, type Locator } from '@playwright/test';
const THEMES = ['spring'] as const;

async function readBannerBackgroundImage(decor: Locator): Promise<string> {
  return decor.evaluate((el) => getComputedStyle(el).backgroundImage);
}

// A pending banner has no background. The frozen fallback is only shown on
// failure. Wait for the worker result itself, independently of relay traffic.
async function waitForDynamicBannerSwap(decor: Locator): Promise<void> {
  await expect.poll(async () => {
    const background = await readBannerBackgroundImage(decor);
    return background.includes('data:image/svg+xml');
  }, { timeout: 15_000 }).toBe(true);
}

// Settle detector for MV-2's rapid live-toggle scenario: rather than a blind
// fixed wait (this repo's own e2e_ac60 lesson — a fixed wait after async
// generation is a known flaky anti-pattern), poll until the banner's
// backgroundImage stops changing across consecutive reads, i.e. any
// in-flight worker/idle-callback generation from the toggling has resolved
// (or been correctly discarded) and the DOM has reached its final state.
async function waitForBannerToSettle(decor: Locator): Promise<string> {
  let previous: string | undefined;
  let stableReads = 0;
  await expect
    .poll(
      async () => {
        const current = await readBannerBackgroundImage(decor);
        stableReads = current === previous ? stableReads + 1 : 0;
        previous = current;
        return stableReads;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(2);
  return previous as string;
}

test('only the selected fallback downloads when the banner worker fails', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('lp_settings_v1', JSON.stringify({ theme: 'lagoon', language: 'en' }));
    window.Worker = new Proxy(window.Worker, {
      construct(Worker, args) {
        const worker = Reflect.construct(Worker, args);
        if (args[1]?.name === 'few-banner') {
          worker.postMessage = () => worker.dispatchEvent(new MessageEvent('message', { data: { ok: false } }));
        }
        return worker;
      },
    });
  });
  const requests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/theme-banners/')) requests.push(path);
  });
  const fallback = page.waitForResponse('**/theme-banners/lagoon.svg');
  await page.goto('/');
  expect((await fallback).ok()).toBe(true);
  await expect(page.getByTestId('nav-banner-decor')).toHaveCSS('background-image', /theme-banners\/lagoon\.svg/);
  expect(requests).toEqual(['/theme-banners/lagoon.svg']);
});

test('decoration element is present on default theme', async ({ page }) => {
  const fallbacks: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/theme-banners/')) fallbacks.push(request.url());
  });
  await page.goto('/');

  const decor = page.getByTestId('nav-banner-decor');
  await expect(decor).toBeVisible();

  await waitForDynamicBannerSwap(decor);
  expect(fallbacks).toEqual([]);
});

test.describe('Nav banner decoration', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() => {
      Object.keys(localStorage)
        .filter((k) => k.startsWith('lp_'))
        .forEach((k) => localStorage.removeItem(k));
    });
  });

  test('banner artwork follows the header when narrowing and widening without reload', async ({ page }) => {
    const decor = page.getByTestId('nav-banner-decor');
    await expect(decor).toBeVisible();

    for (const width of [1280, 390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const box = await decor.boundingBox();
      expect(box?.width).toBe(width);
      await expect.poll(async () => {
        const background = await readBannerBackgroundImage(decor);
        // During the CSS transition Chromium can report a cross-fade of two URLs.
        if (!background.startsWith('url(')) return null;
        return decodeURIComponent(background).match(/viewBox="([^"]+)"/)?.[1];
      }, { timeout: 15_000 }).toBe(`0 0 ${width} ${Math.round(box!.height)}`);
    }
  });

  test('decoration is positioned top-left and non-interactive', async ({ page }) => {
    await page.goto('/');

    const decor = page.getByTestId('nav-banner-decor');
    const styles = await decor.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        position: cs.position,
        pointerEvents: cs.pointerEvents,
        left: cs.left,
      };
    });

    expect(styles.position).toBe('absolute');
    expect(styles.pointerEvents).toBe('none');
    expect(parseInt(styles.left, 10)).toBeLessThanOrEqual(10);
  });

  test('decoration is a non-interactive background layer that never blocks menu items', async ({ page }) => {
    await page.goto('/');

    const decor = page.getByTestId('nav-banner-decor');
    const decorBox = await decor.boundingBox();
    expect(decorBox).not.toBeNull();

    const nav = page.locator('nav[aria-label="Main navigation"]');
    const navBox = await nav.boundingBox();
    expect(navBox).not.toBeNull();

    // Spring (the default theme) declares a dynamic banner, so
    // the decoration is the FULL-HEADER background layer (Layout's dynamic-
    // banner override), not the small corner box the removed static themes
    // used. It therefore spans the nav width — but it must be a purely
    // decorative background: `pointer-events: none` so it never intercepts a
    // menu click.
    expect(decorBox!.width).toBeGreaterThan(navBox!.width * 0.9);
    const pointerEvents = await decor.evaluate((el) => getComputedStyle(el).pointerEvents);
    expect(pointerEvents).toBe('none');
  });

  for (const theme of THEMES) {
    test(`decoration has SVG background for "${theme}" theme`, async ({ page }) => {
      // Set the theme via localStorage before navigating
      await page.goto('/');
      await page.evaluate(
        (t) => localStorage.setItem('lp_settings_v1', JSON.stringify({ theme: t, language: 'en' })),
        theme,
      );
      await page.goto('/');

      const decor = page.getByTestId('nav-banner-decor');
      await expect(decor).toBeVisible();

      await expect.poll(() => readBannerBackgroundImage(decor)).toContain('data:image/svg+xml');
    });
  }

  // Story S8 / MV-1, MV-2 (specs/epic-dynamic-theme-visuals/acceptance-criteria.md,
  // epic-state.json manual_validation ledger): `spring` is the first theme to
  // declare `treatments.dynamic.banner`, so these are the first real-browser
  // assertions that the post-hydration swap and per-load non-determinism actually
  // reach the rendered DOM (not just the pure resolveDynamicBannerStyle decision
  // function this repo's jsdom-less unit suite exercises).
  test('AC-UX-6/MV-1: spring nav banner swaps to a freshly-generated SVG that differs across two separate page loads', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() =>
      localStorage.setItem('lp_settings_v1', JSON.stringify({ theme: 'spring', language: 'en' })),
    );

    await page.goto('/');
    const decor = page.getByTestId('nav-banner-decor');
    await expect(decor).toBeVisible();

    // Wait for the genuine static->dynamic swap before reading the value
    // under test — otherwise a read landing pre-swap would compare the
    // frozen static value against itself (false failure) or against a later
    // load's dynamic value (a false pass for the wrong reason: static vs.
    // dynamic, not genuine per-load non-determinism of the generator).
    await waitForDynamicBannerSwap(decor);
    const firstLoadBg = await readBannerBackgroundImage(decor);
    expect(firstLoadBg).toContain('data:image/svg+xml');

    await page.goto('/');
    await expect(decor).toBeVisible();
    await waitForDynamicBannerSwap(decor);
    const secondLoadBg = await readBannerBackgroundImage(decor);
    expect(secondLoadBg).toContain('data:image/svg+xml');

    // Non-determinism (AC-UX-1/AC-UX-6): two loads must produce visibly different
    // generated banners, not the same frozen static fallback served twice.
    expect(firstLoadBg).not.toBe(secondLoadBg);
  });

  test('AC-A11Y-1/AC-UX-6: the nav logo chip is present and legible against the real generated banner', async ({ page }) => {
    await page.goto('/');
    await page.evaluate(() =>
      localStorage.setItem('lp_settings_v1', JSON.stringify({ theme: 'spring', language: 'en' })),
    );
    await page.goto('/');

    await waitForDynamicBannerSwap(page.getByTestId('nav-banner-decor'));
    // The logo chip is opaque and unconditional, so it fully occludes the
    // banner behind it regardless of what the generator produced this load.
    // It carries the same background as the header symbols' chips.
    const chip = page.getByTestId('nav-logo-chip');
    await expect(chip).toBeVisible();

    const logoText = chip.getByText('few.chat', { exact: false });
    await expect(logoText).toBeVisible();

    const [chipBg, symbolBg] = await Promise.all([
      chip.evaluate((el) => getComputedStyle(el).backgroundColor),
      page.getByTestId('header-settings-link').evaluate((el) => getComputedStyle(el).backgroundColor),
    ]);
    expect(chipBg).toBe(symbolBg);
  });

  test('MV-2: repeatedly re-selecting the spring theme live never leaves a broken/blank banner or logs an uncaught error', async ({ page }) => {
    // The old two-theme toggle race (spring <-> a static-only theme) is no
    // longer expressible now that spring is the only shipped theme. This
    // retains the fail-soft smoke check: live in-SPA re-selection via
    // setTheme() must keep the banner valid and never throw.
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto('/settings');

    const springBtn = page.getByTestId('theme-spring-btn');
    await expect(springBtn).toBeVisible();

    for (let i = 0; i < 5; i++) {
      await springBtn.click();
    }

    const decor = page.getByTestId('nav-banner-decor');
    await expect(decor).toBeVisible();

    await expect.poll(() => readBannerBackgroundImage(decor)).toContain('data:image/svg+xml');
    // Wait for the DOM to genuinely settle (see waitForBannerToSettle) rather
    // than a blind fixed wait — this repo's e2e_ac60 fix established the same
    // rule: a fixed wait after async generation is a known flaky anti-pattern
    // that can also silently miss a late-arriving error.
    const finalBg = await waitForBannerToSettle(decor);
    // Never blank/missing (AC-UX-3a's fail-soft contract) regardless of
    // whether the last-settled generation was the dynamic SVG or the static
    // fallback it reverted to.
    expect(finalBg).toContain('data:image/svg+xml');

    expect(pageErrors, `uncaught page errors: ${pageErrors.join('; ')}`).toHaveLength(0);
    // Filtered rather than a blanket zero-console.error assertion: unrelated
    // dev-server resource noise (e.g. a benign 404 on a source map or
    // favicon) is not this test's concern and would make it flaky. Uncaught
    // exceptions are still caught unfiltered via the pageerror handler above,
    // so this filter only needs to cover non-throwing console noise.
    const relevantConsoleErrors = consoleErrors.filter((text) =>
      /worker|banner|generat|dynamicVisuals|unmounted|state update|setstate/i.test(text),
    );
    expect(relevantConsoleErrors, `console.error calls: ${relevantConsoleErrors.join('; ')}`).toHaveLength(0);
  });
});
