import { openGroupSettings } from './helpers/group-settings';
import { test, expect, BrowserContext, Page } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { clearAppState } from './helpers/clear-state';
import { dismissErrorOverlay, suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { createGroup } from './helpers/group-setup';
import { inviteBobAndWaitForProfile, inviteCarolAndCheckProfiles } from './helpers/group-profiles';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3100';
const TEST_AVATAR = {
  imageUrl: '//few.chat/assets/apple.png',
};

/** Boot a user with identity AND profile nickname pre-set in localStorage. */
async function bootUserWithProfile(
  browser: { newContext: (opts: object) => Promise<BrowserContext> },
  user: typeof USER_A,
  nickname: string,
  avatar: { imageUrl: string } | null = null,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  await suppressErrorOverlay(context);
  // Inject identity + profile via init script BEFORE any page JavaScript runs.
  await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname, avatar }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
    localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar }));
  }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname, avatar });
  const page = await context.newPage();
  await page.goto('/');
  await clearAppState(page);
  // clearAppState removes lp_* keys — the init script re-injects on next navigation
  await page.reload();
  await page.goto('/groups/');
  await expect(
    page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
  ).toBeVisible({ timeout: 60_000 });
  return { context, page };
}

let contextA: BrowserContext;
let contextB: BrowserContext;
let pageA: Page;
let pageB: Page;

test.describe.serial('Group member profiles — names instead of npubs', () => {
  test.beforeAll(async ({ browser }) => {
    await computeTestKeypairs();
    ({ context: contextA, page: pageA } = await bootUserWithProfile(browser, USER_A, 'Alice'));
    ({ context: contextB, page: pageB } = await bootUserWithProfile(browser, USER_B, 'Bob', TEST_AVATAR));
  });

  test.afterAll(async () => {
    await contextA?.close();
    await contextB?.close();
  });

  test('Own profile name is shown in group member list', async () => {
    // Create group
    await pageA.getByTestId('create-group-btn').click();
    await expect(pageA.getByTestId('create-group-modal-content')).toBeVisible();
    await pageA.getByTestId('create-group-name-input').fill('Profile Test Group');
    await pageA.getByTestId('create-group-submit-btn').click();
    await expect(pageA.getByText('Profile Test Group')).toBeVisible({ timeout: 30_000 });
    await expect(pageA.getByTestId('create-group-modal-content')).not.toBeVisible({ timeout: 10_000 });
    await dismissErrorOverlay(pageA);

    // Open group detail
    await pageA.locator(`[data-testid^="group-card-"]`, { hasText: 'Profile Test Group' }).click();
    await expect(pageA.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });

    // Verify own member entry shows nickname "Alice", not a truncated npub
    const ownPrefix = USER_A.pubkeyHex.slice(0, 8);
    await openGroupSettings(pageA);
    await expect(pageA.getByTestId(`member-name-${ownPrefix}`)).toBeVisible({ timeout: 10_000 });
    await expect(pageA.getByTestId(`member-name-${ownPrefix}`)).toHaveText('Alice');
  });

  test('Invited member profile replaces npub and shows avatar after join', async () => {
    await inviteBobAndWaitForProfile(pageA, pageB, 'Profile Test Group');

    // User A navigates back to group detail to see updated member list
    await pageA.goto('/groups/');
    await pageA.locator(`[data-testid^="group-card-"]`, { hasText: 'Profile Test Group' }).click();
    await expect(pageA.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });

    // Verify User B's member entry shows "Bob"
    const bobPrefix = USER_B.pubkeyHex.slice(0, 8);
    await openGroupSettings(pageA);
    await expect(pageA.getByTestId(`member-name-${bobPrefix}`)).toBeVisible({ timeout: 30_000 });
    await expect(pageA.getByTestId(`member-name-${bobPrefix}`)).toHaveText('Bob');
    await expect(pageA.getByTestId(`member-npub-${bobPrefix}`)).toHaveCount(0);
    await expect(
      pageA.locator(`[data-testid="member-item-${bobPrefix}"] img[alt="Bob"]`),
    ).toHaveCount(1);
  });
});

test.describe.serial('New member receives all existing member profiles', () => {
  const groupName = 'Three Member Profile Group';
  let ctxA: BrowserContext;
  let ctxB: BrowserContext;
  let ctxC: BrowserContext;
  let pgA: Page;
  let pgB: Page;
  let pgC: Page;

  test.beforeAll(async ({ browser }) => {
    await computeTestKeypairs({ perTest: true });
    ({ context: ctxA, page: pgA } = await bootUserWithProfile(browser, USER_A, 'Alice'));
    ({ context: ctxB, page: pgB } = await bootUserWithProfile(browser, USER_B, 'Bob'));
    ({ context: ctxC, page: pgC } = await bootUserWithProfile(browser, USER_C, 'Carol'));
  });

  test.afterAll(async () => {
    await ctxA?.close();
    await ctxB?.close();
    await ctxC?.close();
  });

  test('A creates group and invites B', async () => {
    await createGroup(pgA, groupName);
    await pgA.locator('[data-testid^="group-card-"]', { hasText: groupName }).click();
    await expect(pgA.getByTestId('group-detail-page')).toBeVisible();
    await inviteBobAndWaitForProfile(pgA, pgB, groupName);
  });

  test('A invites C — C sees both Alice and Bob profiles', async () => {
    await inviteCarolAndCheckProfiles(pgA, pgC, groupName, 'Alice');
  });
});
