// E2E: Cross-admin admission of link join requests
//
// Product rule (BACKLOG: promoted-admin-does-not-see-a-group-link-join-request):
// in a group with more than one admin, EVERY admin must see a pending join
// request and be able to admit the requester — regardless of which admin
// created the invite link the requester used.
//
// Scenario 1 reproduces the 2026-12-01 three-phone demo: the creator makes the
// link, a promoted admin must see and approve the request.
// Scenario 2 scales to three admins: a promoted admin makes the link, the
// creator and a second promoted admin must both see the request, and the
// admin who neither created the group nor made the link approves it.
//
// All actions (create, invite, promote, link, request, approve) go through the
// app UI in separate browser contexts — no hand-signed relay events.

import { test, expect, Browser, BrowserContext, Page } from '@playwright/test';
import { USER_A, USER_B, USER_C, USER_D, computeTestKeypairs } from './helpers/auth-helpers';
import { dismissErrorOverlay, suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { queryRelayForEvents } from './helpers/relay-query';
import { acceptInvitationAndWaitJoined, createGroup, inviteContactViaPicker } from './helpers/group-setup';

type User = typeof USER_A;
type Session = { context: BrowserContext; page: Page };

const short = (user: User) => user.pubkeyHex.slice(0, 8);

async function boot(browser: Browser, user: User, nickname: string): Promise<Session> {
  const context = await browser.newContext();
  await suppressErrorOverlay(context);
  await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
    localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
  }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname });
  const page = await context.newPage();
  await gotoGroups(page);
  return { context, page };
}

async function gotoGroups(page: Page): Promise<void> {
  await page.goto('/groups/');
  await expect(page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list'))).toBeVisible({ timeout: 60_000 });
  await dismissErrorOverlay(page);
}

async function waitForKeyPackages(page: Page, user: User): Promise<void> {
  await expect
    .poll(async () => (await queryRelayForEvents(page, { kinds: [443, 30443], authors: [user.pubkeyHex], limit: 1 })).length,
      { timeout: 60_000, intervals: [3_000, 5_000] })
    .toBeGreaterThanOrEqual(1);
}

async function openGroupDetail(page: Page, groupName: string): Promise<void> {
  await gotoGroups(page);
  await page.locator('[data-testid^="group-card-"]', { hasText: groupName }).click();
  await expect(page.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });
  await dismissErrorOverlay(page);
}

/** `inviter` is on the group detail page; `invitee` joins via the pending invitation. */
async function inviteAndJoin(inviter: Page, invitee: Page, user: User, groupName: string): Promise<void> {
  await inviteContactViaPicker(inviter, user.npub);
  await expect(inviter.getByTestId('invite-success')).toBeVisible({ timeout: 60_000 });
  await gotoGroups(invitee);
  await acceptInvitationAndWaitJoined(invitee, groupName);
}

/** `admin` grants admin to `target` (same readiness gate as groups-admin.spec.ts). */
async function promote(admin: Page, target: User, groupName: string): Promise<void> {
  await openGroupDetail(admin, groupName);
  await expect(admin.getByTestId(`member-item-${short(target)}`)).toBeVisible({ timeout: 60_000 });
  await expect(admin.getByTestId(`member-pending-${short(target)}`)).not.toBeVisible({ timeout: 90_000 });
  await admin.getByTestId(`make-admin-${short(target)}`).click();
  const confirm = admin.getByTestId(`make-admin-confirm-${short(target)}`);
  await confirm.click();
  await expect(confirm).not.toBeVisible({ timeout: 15_000 });
}

/** The promoted admin's own view shows it as admin (commit has propagated). */
async function expectSelfAdmin(page: Page, self: User, groupName: string): Promise<void> {
  await openGroupDetail(page, groupName);
  await expect(page.getByTestId('invite-member-btn')).toBeEnabled({ timeout: 60_000 });
  await expect(page.getByTestId(`admin-badge-${short(self)}`)).toBeVisible({ timeout: 30_000 });
}

async function createInviteLink(admin: Page, groupName: string): Promise<URL> {
  await openGroupDetail(admin, groupName);
  await admin.getByTestId('invite-link-btn').click();
  const modal = admin.getByTestId('generate-invite-link-modal');
  await expect(modal).toBeVisible();
  const link = new URL(await admin.getByTestId('invite-link-url').innerText());
  expect(link.search).toContain('join=');
  await admin.getByTestId('invite-link-copy-btn').click();
  await modal.locator('[aria-label="Close"]').click();
  await expect(modal).toBeHidden({ timeout: 5_000 });
  return link;
}

async function requestToJoin(requester: Page, link: URL): Promise<void> {
  await requester.goto(link.pathname + link.search);
  await dismissErrorOverlay(requester);
  await expect(requester.getByTestId('invite-awaiting-banner')).toBeVisible({ timeout: 30_000 });
  await requester.getByTestId('invite-awaiting-request-btn').click();
  const nonce = link.searchParams.get('join')!;
  await expect(requester.getByTestId(`outbound-request-card-${nonce.slice(0, 6)}`)).toBeVisible({ timeout: 30_000 });
}

const requestRow = (admin: Page, requesterName: string) =>
  admin.locator('[data-testid^="pending-request-row-"]', { hasText: requesterName });

/** The admin sees the pending request live, and still sees it after a reload. */
async function expectSeesRequest(admin: Page, groupName: string, requesterName: string): Promise<void> {
  // Stay on an already-open detail view: a full navigation restarts the inbox subscription.
  const onDetail = await admin.getByTestId('group-detail-page').isVisible()
    && await admin.getByRole('heading', { name: groupName }).isVisible();
  if (!onDetail) await openGroupDetail(admin, groupName);
  await expect(requestRow(admin, requesterName)).toBeVisible({ timeout: 60_000 });
  await admin.reload();
  await expect(admin.getByTestId('group-detail-page')).toBeVisible({ timeout: 60_000 });
  await expect(requestRow(admin, requesterName)).toBeVisible({ timeout: 30_000 });
}

async function approve(admin: Page, requesterName: string): Promise<void> {
  const row = requestRow(admin, requesterName);
  await row.locator('[data-testid^="approve-request-"]').click();
  await expect(row).toHaveCount(0, { timeout: 60_000 });
}

async function expectJoined(requester: Page, groupName: string): Promise<void> {
  await gotoGroups(requester);
  await expect(requester.locator('[data-testid^="group-card-"]', { hasText: groupName })).toBeVisible({ timeout: 90_000 });
}

/** The member is listed (and no request row lingers) in the admin's view. */
async function expectAdmitted(admin: Page, groupName: string, member: User, memberName: string): Promise<void> {
  await openGroupDetail(admin, groupName);
  await expect(admin.getByTestId(`member-item-${short(member)}`)).toBeVisible({ timeout: 60_000 });
  await expect(requestRow(admin, memberName)).toHaveCount(0, { timeout: 30_000 });
}

test.beforeEach(async () => {
  await computeTestKeypairs({ perTest: true });
});

test('two admins: a promoted admin sees and admits a request sent via the creator\'s link', async ({ browser }) => {
  test.setTimeout(420_000);
  const group = 'Two Admin Admission';
  const sessions: Session[] = [];
  try {
    const creator = await boot(browser, USER_A, 'Aspen');
    const promoted = await boot(browser, USER_B, 'Brooke');
    const requester = await boot(browser, USER_C, 'Coral');
    sessions.push(creator, promoted, requester);

    await waitForKeyPackages(promoted.page, USER_B);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, promoted.page, USER_B, group);
    await promote(creator.page, USER_B, group);
    await expectSelfAdmin(promoted.page, USER_B, group);

    const link = await createInviteLink(creator.page, group);
    await requestToJoin(requester.page, link);

    await expectSeesRequest(creator.page, group, 'Coral');
    await expectSeesRequest(promoted.page, group, 'Coral');

    await approve(promoted.page, 'Coral');
    await expectJoined(requester.page, group);
    await expectAdmitted(creator.page, group, USER_C, 'Coral');
  } finally {
    for (const s of sessions) await s.context.close();
  }
});

test('three admins: every admin sees a request sent via a promoted admin\'s link, and a third admin admits it', async ({ browser }) => {
  test.setTimeout(600_000);
  const group = 'Three Admin Admission';
  const sessions: Session[] = [];
  try {
    const creator = await boot(browser, USER_A, 'Aspen');
    const linkMaker = await boot(browser, USER_B, 'Brooke');
    const approver = await boot(browser, USER_C, 'Coral');
    const requester = await boot(browser, USER_D, 'Dana');
    sessions.push(creator, linkMaker, approver, requester);

    await waitForKeyPackages(linkMaker.page, USER_B);
    await waitForKeyPackages(approver.page, USER_C);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, linkMaker.page, USER_B, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, approver.page, USER_C, group);
    await promote(creator.page, USER_B, group);
    await promote(creator.page, USER_C, group);
    await expectSelfAdmin(linkMaker.page, USER_B, group);
    await expectSelfAdmin(approver.page, USER_C, group);

    const link = await createInviteLink(linkMaker.page, group);
    await requestToJoin(requester.page, link);

    await expectSeesRequest(linkMaker.page, group, 'Dana');
    await expectSeesRequest(creator.page, group, 'Dana');
    await expectSeesRequest(approver.page, group, 'Dana');

    await approve(approver.page, 'Dana');
    await expectJoined(requester.page, group);
    await expectAdmitted(creator.page, group, USER_D, 'Dana');
    await expectAdmitted(linkMaker.page, group, USER_D, 'Dana');
  } finally {
    for (const s of sessions) await s.context.close();
  }
});
