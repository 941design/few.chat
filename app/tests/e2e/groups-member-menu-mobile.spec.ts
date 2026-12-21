// E2E: group member actions collapse into a labelled three-dot menu on mobile.
//
// Bug: at 412 px the inline member actions (Make Admin, Remove Member, profile
// button) took so much width that an admin saw member names clipped/hidden.
//
// Fixture: A (admin, mobile 412x915) creates a group and invites B (confirmed,
// non-admin member with a nickname). All group actions go through the app UI
// via two browser contexts — never raw WebSocket to the relay.
//
// Asserts:
//   - 412 px: B's name is fully visible (not clipped, not overlapped by the
//     actions), inline Make Admin / Remove / profile buttons are hidden, and
//     the menu offers chat, make-admin and remove; Remove still shows its
//     confirmation (cancelled).
//   - A third member (long single-word nickname) is readable too, and an opened
//     menu paints above the rows below it (portaled out of the row's stacking context).
//   - Choosing Open Direct Chat opens the member's contact chat; a non-admin at
//     412 px gets only the chat item on others' rows and no menu on their own row.
//   - 1280 px: inline actions are visible and the menu trigger is hidden.
//
// Relay bucket: named groups-* so run-e2e.mjs routes it to the relay bucket.

import { openGroupSettings } from './helpers/group-settings';
import { test, expect, BrowserContext, Page } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { clearAppState } from './helpers/clear-state';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { createGroupAndInvite, inviteContactViaPicker, acceptInvitationAndWaitJoined } from './helpers/group-setup';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3100';
const GROUP_NAME = 'Member Menu Mobile Group';
const B_NICKNAME = 'Bartholomew';
// A long single-word nickname (no break opportunity) — must wrap, not overflow, at 412 px.
const C_NICKNAME = 'Maximilianus-Bartholomaeus-Kon';

async function bootUser(
  browser: { newContext: (opts: object) => Promise<BrowserContext> },
  user: typeof USER_A,
  nickname: string,
  viewport?: { width: number; height: number },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: BASE_URL, ...(viewport ? { viewport } : {}) });
  await suppressErrorOverlay(context);
  await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
    if (nickname) {
      localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
    }
  }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname });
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

/** The member's name fits its box, is inside the card, is not painted over, and sits left of the menu trigger. */
async function expectNameReadable(page: Page, prefix: string): Promise<void> {
  const name = page.getByTestId(`member-name-${prefix}`);
  await expect(name).toBeVisible();
  const card = await page.getByTestId(`member-item-${prefix}`).boundingBox();
  const nameBox = await name.boundingBox();
  expect(card && nameBox).toBeTruthy();
  // Not clipped: the text fits its own box and stays inside the card.
  const fits = await name.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(fits).toBe(true);
  expect(nameBox!.width).toBeGreaterThan(40);
  expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(card!.x + card!.width);
  // Not covered: the topmost element at the name's centre is the name itself.
  const uncovered = await name.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return !!top && (top === el || el.contains(top));
  });
  expect(uncovered).toBe(true);
  const trigger = page.getByTestId(`member-menu-${prefix}`);
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-label', /Actions for/);
  const trig = await trigger.boundingBox();
  expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(trig!.x + 1);
}

/** The topmost element at the right edge of each given item lies inside the open menu (no row paints over it). */
async function expectMenuItemsOnTop(page: Page, testIds: string[]): Promise<void> {
  for (const id of testIds) {
    const onTop = await page.getByTestId(id).evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.right - 4, r.y + r.height / 2);
      return !!top && !!top.closest('[role="menu"]');
    });
    expect(onTop, `${id} is covered`).toBe(true);
  }
}

test.describe.serial('Group member actions menu — mobile vs desktop', () => {
  let ctxA: BrowserContext;
  let ctxB: BrowserContext;
  let ctxC: BrowserContext;
  let pageA: Page;
  let pageB: Page;
  let pageC: Page;
  // Set after computeTestKeypairs() fills in USER_B's keys.
  let bPrefix = '';
  let cPrefix = '';
  let aPrefix = '';

  test.beforeAll(async ({ browser }) => {
    await computeTestKeypairs();
    bPrefix = USER_B.pubkeyHex.slice(0, 8);
    cPrefix = USER_C.pubkeyHex.slice(0, 8);
    aPrefix = USER_A.pubkeyHex.slice(0, 8);
    ({ context: ctxA, page: pageA } = await bootUser(browser, USER_A, 'Alice', { width: 412, height: 915 }));
    ({ context: ctxB, page: pageB } = await bootUser(browser, USER_B, B_NICKNAME));
    ({ context: ctxC, page: pageC } = await bootUser(browser, USER_C, C_NICKNAME));
    await createGroupAndInvite(pageA, USER_B.npub, pageB, GROUP_NAME);
    await inviteContactViaPicker(pageA, USER_C.npub);
    await expect(pageA.getByTestId('invite-success')).toBeVisible({ timeout: 60_000 });
    await pageA.keyboard.press('Escape');
    await pageC.goto('/groups/');
    await expect(
      pageC.getByTestId('groups-empty-state').or(pageC.getByTestId('groups-list')),
    ).toBeVisible({ timeout: 60_000 });
    await acceptInvitationAndWaitJoined(pageC, GROUP_NAME);
    await expect(pageA.getByTestId(`member-item-${cPrefix}`)).toBeVisible({ timeout: 60_000 });
    await expect(pageA.getByTestId(`member-pending-${cPrefix}`)).not.toBeVisible({ timeout: 90_000 });
    await expect(pageA.getByTestId(`member-name-${cPrefix}`)).toHaveText(C_NICKNAME, { timeout: 60_000 });
    await expect(pageA.getByTestId(`member-item-${bPrefix}`)).toBeVisible({ timeout: 60_000 });
    await expect(pageA.getByTestId(`member-pending-${bPrefix}`)).not.toBeVisible({ timeout: 90_000 });
    await expect(pageA.getByTestId(`member-name-${bPrefix}`)).toHaveText(B_NICKNAME, { timeout: 60_000 });
  });

  test.afterAll(async () => {
    await ctxA?.close();
    await ctxB?.close();
    await ctxC?.close();
  });

  test('412 px: name fully visible, inline actions hidden, menu offers chat / make admin / remove', async () => {
    await pageA.setViewportSize({ width: 412, height: 915 });

    await expectNameReadable(pageA, bPrefix);
    await expectNameReadable(pageA, cPrefix);

    const trigger = pageA.getByTestId(`member-menu-${bPrefix}`);

    await expect(pageA.getByTestId(`make-admin-${bPrefix}`)).not.toBeVisible();
    await expect(pageA.getByTestId(`remove-member-${bPrefix}`)).not.toBeVisible();
    await expect(pageA.getByTestId(`member-view-profile-${bPrefix}`)).not.toBeVisible();

    // A menu opened on the upper of the two rows must paint over the row below it.
    const bTop = (await pageA.getByTestId(`member-item-${bPrefix}`).boundingBox())!.y;
    const cTop = (await pageA.getByTestId(`member-item-${cPrefix}`).boundingBox())!.y;
    const upper = bTop < cTop ? bPrefix : cPrefix;
    await pageA.getByTestId(`member-menu-${upper}`).click();
    await expect(pageA.getByTestId(`member-menu-remove-${upper}`)).toBeVisible();
    await expectMenuItemsOnTop(pageA, [
      `member-menu-chat-${upper}`,
      `member-menu-make-admin-${upper}`,
      `member-menu-remove-${upper}`,
    ]);
    await pageA.keyboard.press('Escape');
    await expect(pageA.getByTestId(`member-menu-chat-${upper}`)).not.toBeVisible();

    await trigger.click();
    await expect(pageA.getByTestId(`member-menu-chat-${bPrefix}`)).toBeVisible();
    await expect(pageA.getByTestId(`member-menu-make-admin-${bPrefix}`)).toBeVisible();
    await expect(pageA.getByTestId(`member-menu-remove-${bPrefix}`)).toBeVisible();

    // Remove keeps its confirmation; cancel it.
    await pageA.getByTestId(`member-menu-remove-${bPrefix}`).click();
    const confirm = pageA.getByTestId(`remove-member-confirm-${bPrefix}`);
    await expect(confirm).toBeVisible({ timeout: 10_000 });
    await pageA.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).not.toBeVisible();
    await expect(pageA.getByTestId(`member-item-${bPrefix}`)).toBeVisible();
  });

  test('1280 px: inline actions visible, menu trigger hidden', async () => {
    await pageA.setViewportSize({ width: 1280, height: 720 });
    await expect(pageA.getByTestId(`make-admin-${bPrefix}`)).toBeVisible();
    await expect(pageA.getByTestId(`remove-member-${bPrefix}`)).toBeVisible();
    await expect(pageA.getByTestId(`member-view-profile-${bPrefix}`)).toBeVisible();
    await expect(pageA.getByTestId(`member-menu-${bPrefix}`)).not.toBeVisible();
  });

  test('412 px non-admin: only chat on others\' rows, no menu on the own row', async () => {
    await pageB.setViewportSize({ width: 412, height: 915 });
    await pageB.goto('/groups/');
    await pageB.locator('[data-testid^="group-card-"]', { hasText: GROUP_NAME }).click();
    await expect(pageB.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });
    await openGroupSettings(pageB);
    await expect(pageB.getByTestId(`member-item-${aPrefix}`)).toBeVisible({ timeout: 60_000 });
    await expect(pageB.getByTestId(`member-menu-${bPrefix}`)).toHaveCount(0);
    await pageB.getByTestId(`member-menu-${aPrefix}`).click();
    await expect(pageB.getByTestId(`member-menu-chat-${aPrefix}`)).toBeVisible();
    await expect(pageB.getByTestId(`member-menu-make-admin-${aPrefix}`)).toHaveCount(0);
    await expect(pageB.getByTestId(`member-menu-remove-${aPrefix}`)).toHaveCount(0);
  });

  test('412 px: Open Direct Chat opens the member\'s contact chat', async () => {
    await pageA.setViewportSize({ width: 412, height: 915 });
    await pageA.getByTestId(`member-menu-${bPrefix}`).click();
    await pageA.getByTestId(`member-menu-chat-${bPrefix}`).click();
    await expect(pageA).toHaveURL(new RegExp(`/contacts/?\\?id=${USER_B.pubkeyHex}`), { timeout: 30_000 });
    await expect(pageA.getByTestId('contact-detail-page')).toBeVisible({ timeout: 30_000 });
  });
});
