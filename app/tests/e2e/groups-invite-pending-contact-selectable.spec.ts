// Direct invitations add the recipient to the roster before acceptance.
// Keep another eligible contact so the open picker can verify that the
// pending member is absent independently of the empty state.

import { test, expect, BrowserContext, Page } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { clearAppState } from './helpers/clear-state';
import { dismissErrorOverlay, suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { openGroupSettings } from './helpers/group-settings';
import { acceptInvitationAndWaitJoined, createGroup, inviteContactViaPicker, seedContact } from './helpers/group-setup';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3100';
const GROUP_NAME = 'Pending Contact Selectable Group';

async function bootUser(
  browser: { newContext: (opts: object) => Promise<BrowserContext> },
  user: typeof USER_A,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  await suppressErrorOverlay(context);
  await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
  }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex });
  const page = await context.newPage();
  await page.goto('/');
  await clearAppState(page);
  await page.reload();
  await page.goto('/groups/');
  await expect(
    page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
  ).toBeVisible({ timeout: 60_000 });
  return { context, page };
}

test.describe.serial('Group invite picker', () => {
  let ctxA: BrowserContext;
  let ctxB: BrowserContext;
  let pageA: Page;
  let pageB: Page;

  test.beforeAll(async ({ browser }) => {
    await computeTestKeypairs();
    ({ context: ctxA, page: pageA } = await bootUser(browser, USER_A));
    ({ context: ctxB, page: pageB } = await bootUser(browser, USER_B));
  });

  test.afterAll(async () => {
    await ctxA?.close();
    await ctxB?.close();
  });

  test('A creates a group, seeds Carol, and invites Bob', async () => {
    await pageA.getByTestId('create-group-btn').click();
    await expect(pageA.getByTestId('create-group-modal-content')).toBeVisible();
    await pageA.getByTestId('create-group-name-input').fill(GROUP_NAME);
    await pageA.getByTestId('create-group-submit-btn').click();
    await expect(pageA.getByText(GROUP_NAME)).toBeVisible({ timeout: 30_000 });
    await expect(pageA.getByTestId('create-group-modal-content')).not.toBeVisible({ timeout: 10_000 });
    await dismissErrorOverlay(pageA);

    await seedContact(pageA, USER_C.npub);

    // seedContact leaves the page on /add's post-add redirect, not /groups/
    // — navigate back before looking for the group card.
    await pageA.goto('/groups/');
    await expect(
      pageA.getByTestId('groups-empty-state').or(pageA.getByTestId('groups-list')),
    ).toBeVisible({ timeout: 30_000 });

    // Wait for B to publish KeyPackages before the first invite.
    await pageB.waitForTimeout(5_000);

    await pageA.locator(`[data-testid^="group-card-"]`, { hasText: GROUP_NAME }).click();
    await expect(pageA.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });

    await inviteContactViaPicker(pageA, USER_B.npub);
    await expect(pageA.getByTestId('invite-success')).toBeVisible({ timeout: 60_000 });

    // Modal auto-closes ~1.5s after success.
    await expect(pageA.getByTestId('invite-member-modal-content')).not.toBeVisible({ timeout: 10_000 });
  });

  test('hides an invited member while other contacts remain selectable', async () => {
    await pageA.getByTestId('invite-member-btn').click();
    const list = pageA.getByTestId('invite-contact-list');
    const carolRow = list.getByTestId(`invite-contact-row-${USER_C.pubkeyHex}`);
    await expect(carolRow).toBeVisible();
    await expect(list.getByTestId(`invite-contact-row-${USER_B.pubkeyHex}`)).toHaveCount(0);
    const submit = pageA.getByTestId('invite-submit-btn');
    await expect(submit).toBeDisabled();
    await carolRow.click();
    await expect(submit).toBeEnabled();
  });

  test('keeps a confirmed member out of the picker', async () => {
    await pageA.keyboard.press('Escape');
    await acceptInvitationAndWaitJoined(pageB, GROUP_NAME);
    await expect(pageA.getByTestId(`remove-member-${USER_B.pubkeyHex.slice(0, 8)}`)).toBeVisible({ timeout: 60_000 });
    await pageA.getByTestId('invite-member-btn').click();
    await expect(pageA.getByTestId(`invite-contact-row-${USER_C.pubkeyHex}`)).toBeVisible();
    await expect(pageA.getByTestId(`invite-contact-row-${USER_B.pubkeyHex}`)).toHaveCount(0);
  });

  test('selects contacts independently and sends both invitations in one submission', async ({ browser }) => {
    const carol = await bootUser(browser, USER_C);
    try {
      await seedContact(pageA, USER_B.npub);
      await seedContact(pageA, USER_C.npub);
      await pageA.goto('/groups/');
      const name = 'Multiple invitees';
      await createGroup(pageA, name);
      await pageA.locator('[data-testid^="group-card-"]', { hasText: name }).click();
      await openGroupSettings(pageA);
      await pageA.getByTestId('invite-member-btn').click();
      const row = (key: string) => pageA.getByTestId(`invite-contact-row-${key}`);
      const bobRow = row(USER_B.pubkeyHex);
      const carolRow = row(USER_C.pubkeyHex);
      const submit = pageA.getByTestId('invite-submit-btn');
      await expect(bobRow).toBeVisible();
      await bobRow.click();
      await carolRow.press('Space');
      await bobRow.click();
      await expect(bobRow).toHaveAttribute('aria-pressed', 'false');
      await expect(carolRow).toHaveAttribute('aria-pressed', 'true');
      await carolRow.press('Enter');
      await expect(submit).toBeDisabled();
      await bobRow.click();
      await carolRow.click();
      await expect(submit).toContainText('2');
      await submit.click();
      await expect(pageA.getByTestId('invite-success')).toBeVisible();
      await expect(pageA.getByTestId('invite-member-modal-content')).toBeHidden();
      await pageA.getByTestId('invite-member-btn').click();
      await expect(pageA.getByTestId('invite-guidance-state')).toBeVisible();
      for (const recipient of [pageB, carol.page]) {
        await expect(recipient.locator('[data-testid^="invitation-card-"]', { hasText: name })).toBeVisible();
      }
    } finally {
      await carol.context.close();
    }
  });
});
