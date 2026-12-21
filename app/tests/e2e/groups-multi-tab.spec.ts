import { openGroupChat, openGroupSettings } from './helpers/group-settings';
import { test, expect } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { clearAppState } from './helpers/clear-state';
import { dismissErrorOverlay, suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { createGroup } from './helpers/group-setup';
import { waitForHistoryDispatch, waitForPersistedRumor } from './helpers/session-cutover';

test('a waiting tab lists groups and takes over the real lease without reload', async ({ browser }) => {
  test.setTimeout(300_000);
  await computeTestKeypairs();
  const context = await browser.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3100' });
  try {
    await suppressErrorOverlay(context);
    await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex }) => {
      localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
    }, USER_A);
    const first = await context.newPage();
    await first.goto('/');
    await clearAppState(first);
    await first.reload();
    await first.goto('/groups/');
    const name = `Multi tab ${Date.now()}`;
    await createGroup(first, name);

    const third = await context.newPage();
    await third.goto('/groups/');
    await expect(third.getByTestId('groups-claim')).toBeVisible({ timeout: 45_000 });
    const second = await context.newPage();
    await second.goto('/groups/');
    await expect(second.getByTestId('groups-lease-held')).toBeVisible({ timeout: 60_000 });
    await expect(second.getByTestId('groups-lease-held')).toContainText('Groups are active in another tab or window.');
    const card = second.locator('[data-testid^="group-card-"]', { has: second.getByText(name, { exact: true }) });
    await expect(card).toHaveCount(1, { timeout: 60_000 });
    const groupId = (await card.getAttribute('data-testid'))?.replace('group-card-', '');
    expect(groupId).toBeTruthy();
    await expect.poll(() => second.evaluate(async () => await (window as any).__fewTest?.marmotSession?.listGroupIds() ?? null),
      { timeout: 30_000 }).toBeNull();
    await card.click();
    await expect(second.getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(second.getByTestId('groups-lease-held')).toBeVisible();
    await expect(second.getByTestId('group-detail-loading')).toHaveCount(0);
    await second.evaluate(() => { (window as any).__s25PageLifetime = 'same-document'; });
    const text = 'Transferred ' + Date.now();
    if (process.env.NEXT_PUBLIC_GROUP_REMOTE_TEXT === '1') {
      const remote = 'remote ' + Date.now();
      await second.getByTestId('tab-text').fill(remote);
      await second.getByTestId('tab-send').click();
      await expect(second.locator('[data-testid^="msg-"]', { hasText: remote })).toHaveCount(1, { timeout: 30_000 });
      await expect(second.getByTestId('tab-text')).toBeVisible({ timeout: 25_000 });
      await expect(second.getByText('Delivery unknown.', { exact: false })).toHaveCount(0);
      await second.getByTestId('tab-text').fill(text);
    }
    const startTransfer = Date.now();
    await second.getByTestId('groups-claim').click();
    await expect(second.getByTestId('chat-input')).toBeEnabled({ timeout: 45_000 });
    const transferMs = Date.now() - startTransfer;
    await expect(third.getByTestId('groups-claim')).toBeVisible();
    await third.close();
    if (process.env.NEXT_PUBLIC_GROUP_REMOTE_TEXT === '1') {
      await expect(second.getByTestId('chat-input')).toHaveValue(text);
    } else await second.getByTestId('chat-input').fill(text);
    await second.getByTestId('chat-input').press('Enter');
    await first.locator('[data-testid^="group-card-"]', { hasText: name }).click();
    await expect(first.getByText(text, { exact: true })).toBeVisible({ timeout: 30_000 });
    await first.getByTestId('groups-claim').click();
    await expect(first.getByTestId('chat-input')).toBeEnabled({ timeout: 45_000 });
    await expect(second.getByTestId('groups-claim')).toBeVisible();
    if (process.env.NEXT_PUBLIC_GROUP_REMOTE_TEXT === '1') {
      await expect(second.getByTestId('tab-text')).toHaveValue('', { timeout: 20_000 });
    }
    const startClose = Date.now();
    await first.close();
    await expect(second.getByTestId('groups-lease-held')).toHaveCount(0, { timeout: 90_000 });
    await expect(second.getByTestId('chat-input')).toBeEnabled({ timeout: 90_000 });
    await test.info().attach('takeover-timing', {
      contentType: 'application/json',
      body: JSON.stringify({ transferMs, closeMs: Date.now() - startClose }),
    });
    expect(await second.evaluate(() => (window as any).__s25PageLifetime)).toBe('same-document');
    const message = `lease-handoff-${Date.now()}`;
    const marker = 'multi-tab-sink-rumor';
    await expect.poll(() => second.evaluate(() => !!(window as any).__fewTest?.marmotSession)).toBe(true);
    await second.evaluate(({ groupId, message, marker }) => {
      const hooks = (window as any).__fewTest;
      if (!hooks?.marmotSession) throw new Error('marmotSession test hook unavailable');
      sessionStorage.removeItem(marker);
      hooks.beforeGroupDispatch = (event: { groupId: string; kind: number; content: string; rumorId: string }) => {
        if (event.groupId === groupId && event.kind === 9 && event.content === message) {
          sessionStorage.setItem(marker, event.rumorId);
        }
      };
    }, { groupId, message, marker });
    await second.getByTestId('chat-input').fill(message);
    await second.getByTestId('chat-send-btn').click();
    const rumorId = await waitForPersistedRumor(second, marker);
    await waitForHistoryDispatch(second, USER_A.pubkeyHex, groupId!, rumorId);
    await expect(second.locator('[data-testid^="msg-"]', { hasText: message })).toHaveCount(1, { timeout: 60_000 });
  } finally {
    await context.close();
  }
});

test('an invite link opened in a waiting tab completes after the holder tab closes, without reopening the link', async ({ browser }) => {
  test.setTimeout(240_000);
  await computeTestKeypairs();
  const baseURL = process.env.BASE_URL || 'http://localhost:3100';
  const boot = async (user: typeof USER_A, nickname: string) => {
    const context = await browser.newContext({ baseURL });
    await suppressErrorOverlay(context);
    await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
      localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
      localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
    }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname });
    const page = await context.newPage();
    await page.goto('/');
    await clearAppState(page);
    await page.reload();
    await page.goto('/groups/');
    await expect(page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list'))).toBeVisible({ timeout: 60_000 });
    return { context, page };
  };
  const admin = await boot(USER_A, 'Admin');
  const invitee = await boot(USER_B, 'Invitee');
  try {
    const name = `Waiting join ${Date.now()}`;
    await createGroup(admin.page, name);
    await admin.page.locator('[data-testid^="group-card-"]', { hasText: name }).click();
    await expect(admin.page.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });
    await openGroupSettings(admin.page);
    await admin.page.getByTestId('invite-link-btn').click();
    const inviteUrl = (await admin.page.getByTestId('invite-link-url').textContent()) ?? '';
    expect(inviteUrl).toContain('/groups/?join=');
    await admin.page.getByTestId('generate-invite-link-modal').locator('[aria-label="Close"]').click();
    await expect(admin.page.getByTestId('generate-invite-link-modal')).not.toBeVisible({ timeout: 5_000 });
    const nonce = new URL(inviteUrl).searchParams.get('join')!;
    const target = new URL(inviteUrl);

    // The invitee's first tab (already on /groups/ from boot) holds the lease; the invite opens in a second tab.
    const holder = invitee.page;
    const waiting = await invitee.context.newPage();
    await waiting.goto(target.pathname + target.search);
    await dismissErrorOverlay(waiting);
    await expect(waiting.getByTestId('groups-lease-held')).toContainText('Groups are active', { timeout: 60_000 });
    await expect(waiting.getByTestId('invite-awaiting-banner')).toBeVisible({ timeout: 30_000 });
    await expect(waiting.getByTestId('invite-awaiting-request-btn')).toBeDisabled();

    // Closing the holder is the only action: the same document continues and sends the request.
    await waiting.evaluate(() => { (window as any).__waitingTabDoc = 'same-document'; });
    await holder.close();
    await expect(waiting.getByTestId('groups-lease-held')).toHaveCount(0, { timeout: 90_000 });
    await expect(waiting.getByTestId('invite-awaiting-request-btn')).toBeEnabled({ timeout: 90_000 });
    expect(await waiting.evaluate(() => (window as any).__waitingTabDoc)).toBe('same-document');
    await waiting.getByTestId('invite-awaiting-request-btn').click();
    await expect(waiting.getByTestId(`outbound-request-card-${nonce.slice(0, 6)}`)).toBeVisible({ timeout: 30_000 });

    // The admin approves and the invitee lands in the group.
    await expect(admin.page.locator('[data-testid^="pending-request-row-"]').first()).toBeVisible({ timeout: 90_000 });
    await admin.page.locator('[data-testid^="approve-request-"]').first().click();
    await expect(admin.page.locator('[data-testid^="pending-request-row-"]')).toHaveCount(0, { timeout: 60_000 });
    const joined = waiting.locator('[data-testid^="group-card-"]', { hasText: name });
    await expect(joined).toBeVisible({ timeout: 120_000 });
    await joined.click();
    await openGroupChat(admin.page);
    const sibling = await admin.context.newPage();
    await sibling.goto(admin.page.url());
    await expect(sibling.getByTestId('groups-claim')).toBeVisible({ timeout: 45_000 });
    if (process.env.NEXT_PUBLIC_GROUP_REMOTE_TEXT === '1') {
      const content = 'peer remote ' + Date.now();
      await sibling.getByTestId('tab-text').fill(content);
      await sibling.getByTestId('tab-send').click();
      await expect(waiting.getByText(content, { exact: true })).toBeVisible({ timeout: 30_000 });
    }
    await sibling.getByTestId('groups-claim').click();
    await expect(sibling.getByTestId('chat-input')).toBeEnabled({ timeout: 45_000 });
    const after = 'peer takeover ' + Date.now();
    await sibling.getByTestId('chat-input').fill(after);
    await sibling.getByTestId('chat-send-btn').click();
    await expect(waiting.getByText(after, { exact: true })).toBeVisible({ timeout: 30_000 });
  } finally {
    await admin.context.close();
    await invitee.context.close();
  }
});
