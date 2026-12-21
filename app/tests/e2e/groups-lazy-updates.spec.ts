import { openGroupSettings } from './helpers/group-settings';
import { test, expect, BrowserContext, Page } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { waitForHistoryDispatch } from './helpers/session-cutover';
import { clearAppState } from './helpers/clear-state';
import { dismissErrorOverlay, suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { createGroupAndInvite, inviteContactViaPicker, acceptInvitationAndWaitJoined } from './helpers/group-setup';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3100';

async function bootUserWithProfile(
  browser: { newContext: (opts: object) => Promise<BrowserContext> },
  user: typeof USER_A,
  nickname: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  await suppressErrorOverlay(context);
  await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
    if (!localStorage.getItem('lp_userProfile_v1')) {
      localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
    }
  }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname });
  const page = await context.newPage();
  await page.goto('/');
  await clearAppState(page);
  // Re-seed identity + profile AFTER clearAppState, before reload. The guarded
  // addInitScript above (write only `if (!lp_userProfile_v1)`) races with
  // ProfileContext's hydrate-and-persist: if the first page's ProfileContext
  // effect runs after clearAppState wiped the profile, it persists an
  // empty-nickname default ({nickname:'', avatar:<random>}) that survives the
  // reload guard. The user would then broadcast a blank nickname, so peers
  // render its npub instead of the seeded name (the member-name assertion below
  // would see "npub1…" instead of "Bob").
  await page.evaluate(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
    localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
  }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname });
  await page.reload();
  await page.goto('/groups/');
  await expect(
    page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
  ).toBeVisible({ timeout: 60_000 });
  return { context, page };
}

async function createGroupAndOpen(page: Page, groupName: string): Promise<void> {
  await expect(
    page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
  ).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('create-group-btn').click();
  await expect(page.getByTestId('create-group-modal-content')).toBeVisible();
  await page.getByTestId('create-group-name-input').fill(groupName);
  await page.getByTestId('create-group-submit-btn').click();
  await expect(page.getByText(groupName)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('create-group-modal-content')).not.toBeVisible({ timeout: 10_000 });
  await dismissErrorOverlay(page);
  await page.locator(`[data-testid^="group-card-"]`, { hasText: groupName }).click();
  await expect(page.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });
}

async function inviteAndJoin(
  inviterPage: Page,
  inviteeNpub: string,
  inviteePage: Page,
  groupName: string,
): Promise<void> {
  await dismissErrorOverlay(inviterPage);
  await inviteContactViaPicker(inviterPage, inviteeNpub);
  await expect(inviterPage.getByTestId('invite-success')).toBeVisible({ timeout: 60_000 });

  // Invitee receives Welcome and joins
  await inviteePage.goto('/groups/');
  // Pull-only invitations (Walled Garden v2): accept THIS group's invitation
  // and wait for the real joined group-card before continuing.
  await acceptInvitationAndWaitJoined(inviteePage, groupName);

  // Wait for profile exchange to complete
  await inviteePage.waitForTimeout(10_000);
}

async function observeGroupPublish(page: Page) {
  const network = await page.context().newCDPSession(page);
  await network.send('Network.enable');
  const sent = new Set<string>();
  let acknowledged = false;
  network.on('Network.webSocketFrameSent', ({ response }) => {
    if (!response.payloadData.startsWith('["EVENT",')) return;
    const [, event] = JSON.parse(response.payloadData);
    if (event.kind === 445) sent.add(event.id);
  });
  network.on('Network.webSocketFrameReceived', ({ response }) => {
    if (!response.payloadData.startsWith('["OK",')) return;
    const [, id, ok] = JSON.parse(response.payloadData);
    if (ok && sent.has(id)) acknowledged = true;
  });
  return { sent, acknowledged: () => acknowledged, detach: () => network.detach() };
}

async function openGroupDetail(page: Page, groupName: string): Promise<void> {
  await page.goto('/groups/');
  await page.locator(`[data-testid^="group-card-"]`, { hasText: groupName }).click();
  await expect(page.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });
}

// ---------------------------------------------------------------------------
// Test Suite 1: Live member updates on group detail (no navigation)
// ---------------------------------------------------------------------------

test.describe.serial('Live group detail updates without navigation', () => {
  let ctxA: BrowserContext;
  let ctxB: BrowserContext;
  let pgA: Page;
  let pgB: Page;
  const GROUP_NAME = 'Lazy Member Update';

  test.beforeAll(async ({ browser }) => {
    await computeTestKeypairs();
    ({ context: ctxA, page: pgA } = await bootUserWithProfile(browser, USER_A, 'Alice'));
    ({ context: ctxB, page: pgB } = await bootUserWithProfile(browser, USER_B, 'Bob'));
  });

  test.afterAll(async () => {
    await ctxA?.close();
    await ctxB?.close();
  });

  test('A creates group and sees 1 member', async () => {
    await createGroupAndOpen(pgA, GROUP_NAME);
    await openGroupSettings(pgA);
    await expect(pgA.getByText('1 member')).toBeVisible({ timeout: 10_000 });
    // Wait for B to publish KeyPackages
    await pgB.waitForTimeout(5_000);
  });

  test('A invites B — member count updates to 2 without navigation', async () => {
    // A is still on group detail from the previous test
    await dismissErrorOverlay(pgA);
    await inviteContactViaPicker(pgA, USER_B.npub);
    await expect(pgA.getByTestId('invite-success')).toBeVisible({ timeout: 60_000 });

    // Close the invite modal
    await pgA.keyboard.press('Escape');
    await expect(pgA.getByTestId('invite-member-modal-content')).not.toBeVisible({ timeout: 5_000 });

    // Without navigating, member count should update to 2
    await expect(pgA.getByText('2 members')).toBeVisible({ timeout: 30_000 });
  });

  test('B joins — Bob name appears on A detail without navigation', async () => {
    // B receives Welcome and joins
    await pgB.goto('/groups/');
    // Pull-only invitations (Walled Garden v2): accept THIS group's invitation
    // and wait for the real joined group-card before continuing.
    await acceptInvitationAndWaitJoined(pgB, GROUP_NAME);

    // Wait for B's profile to propagate
    await pgB.waitForTimeout(10_000);

    // A (still on group detail) should see Bob's name appear without navigation
    const bobPrefix = USER_B.pubkeyHex.slice(0, 8);
    await expect(pgA.getByTestId(`member-name-${bobPrefix}`)).toHaveText('Bob', { timeout: 30_000 });
  });
});

// ---------------------------------------------------------------------------
// Test Suite 2: Live chat message delivery
// ---------------------------------------------------------------------------

test.describe.serial('Live chat message delivery', () => {
  let ctxA: BrowserContext;
  let ctxB: BrowserContext;
  let pgA: Page;
  let pgB: Page;
  const GROUP_NAME = 'Lazy Chat Test';

  test.beforeAll(async ({ browser }) => {
    await computeTestKeypairs();
    ({ context: ctxA, page: pgA } = await bootUserWithProfile(browser, USER_A, 'Alice'));
    ({ context: ctxB, page: pgB } = await bootUserWithProfile(browser, USER_B, 'Bob'));
  });

  test.afterAll(async () => {
    await ctxA?.close();
    await ctxB?.close();
  });

  test('Setup: A creates group, invites B', async () => {
    await createGroupAndOpen(pgA, GROUP_NAME);
    await pgB.waitForTimeout(5_000);
    await inviteAndJoin(pgA, USER_B.npub, pgB, GROUP_NAME);
  });

  test('B sends message — A sees it live', async () => {
    // A opens group detail (chat visible)
    await openGroupDetail(pgA, GROUP_NAME);
    await expect(pgA.getByTestId('chat-scroll-container')).toBeVisible({ timeout: 10_000 });

    // B opens group detail and sends a message
    await openGroupDetail(pgB, GROUP_NAME);
    await expect(pgB.getByTestId('chat-input')).toBeVisible({ timeout: 10_000 });
    await pgB.getByTestId('chat-input').fill('Hello from Bob!');
    await pgB.getByTestId('chat-send-btn').click();

    // B sees own message (optimistic)
    await expect(
      pgB.locator('[data-testid^="msg-"]').filter({ hasText: 'Hello from Bob!' }),
    ).toBeVisible({ timeout: 10_000 });

    // A sees Bob's message WITHOUT reload
    await expect(
      pgA.locator('[data-testid^="msg-"]').filter({ hasText: 'Hello from Bob!' }),
    ).toBeVisible({ timeout: 30_000 });
  });

  test('A replies — B sees it live', async () => {
    await pgA.getByTestId('chat-input').fill('Hey Bob, from Alice!');
    await pgA.getByTestId('chat-send-btn').click();

    // A sees own message
    await expect(
      pgA.locator('[data-testid^="msg-"]').filter({ hasText: 'Hey Bob, from Alice!' }),
    ).toBeVisible({ timeout: 10_000 });

    // B sees Alice's reply WITHOUT reload
    await expect(
      pgB.locator('[data-testid^="msg-"]').filter({ hasText: 'Hey Bob, from Alice!' }),
    ).toBeVisible({ timeout: 30_000 });
  });
});

test.describe('Group delivery across sessions', () => {
  test.describe.configure({ timeout: 180_000 });
  let ctxA: BrowserContext;
  let ctxB: BrowserContext;
  let pgA: Page;
  let pgB: Page;
  const GROUP_NAME = 'Delivery regression';

  test.beforeEach(async ({ browser }) => {
    await computeTestKeypairs({ perTest: true });
    ({ context: ctxA, page: pgA } = await bootUserWithProfile(browser, USER_A, 'Alice'));
    ({ context: ctxB, page: pgB } = await bootUserWithProfile(browser, USER_B, 'Bob'));
    await createGroupAndInvite(pgA, USER_B.npub, pgB, GROUP_NAME);
    await openGroupDetail(pgA, GROUP_NAME);
    await openGroupDetail(pgB, GROUP_NAME);
  });

  test.afterEach(async () => {
    await ctxA?.close();
    await ctxB?.close();
  });

  test('a recipient returning after the sender leaves can read the group message behind the unread badge', async () => {
    const groupId = new URL(pgB.url()).searchParams.get('id');
    if (!groupId) throw new Error('Missing group id on the recipient detail page');
    const message = 'Sent while Bob was away';

    // Leaving the app closes its relay subscriptions but preserves the identity and MLS state.
    await pgB.goto('about:blank');
    const publish = await observeGroupPublish(pgA);
    await pgA.getByTestId('chat-input').fill(message);
    await pgA.getByTestId('chat-send-btn').click();
    const sentRow = pgA.locator('[data-testid^="msg-"]').filter({ has: pgA.getByText(message, { exact: true }) });
    await expect(sentRow).toBeVisible();
    const rowId = await sentRow.getAttribute('data-testid');
    if (!rowId) throw new Error('Sent message is missing its row id');
    await expect.poll(publish.acknowledged, { timeout: 30_000 }).toBe(true);
    await waitForHistoryDispatch(pgA, USER_A.pubkeyHex, groupId, rowId.slice('msg-'.length));
    await publish.detach();
    await pgA.goto('about:blank');

    await pgB.goto('/groups/');
    await Promise.all([
      expect.soft(pgB.getByTestId('groups-nav-badge')).toHaveText('1', { timeout: 30_000 }),
      expect.soft(pgB.getByTestId(`group-unread-badge-${groupId}`)).toHaveText('1', { timeout: 30_000 }),
    ]);
    await pgB.getByRole('link', { name: GROUP_NAME }).click();
    await expect(pgB.getByTestId(rowId).getByText(message, { exact: true })).toBeVisible({ timeout: 30_000 });
  });

  test('four alternating group messages each raise one unread and can be opened', async () => {
    const groupUrl = pgB.url();
    const groupId = new URL(groupUrl).searchParams.get('id');
    for (let round = 0; round < 4; round++) {
      const [sender, recipient] = round % 2 === 0 ? [pgA, pgB] : [pgB, pgA];
      const message = `Round trip ${round + 1}`;
      await recipient.goto('/groups/');
      const card = recipient.getByTestId(`group-card-${groupId}`);
      const unread = card.getByTestId(`group-unread-badge-${groupId}`);
      const nav = recipient.getByTestId('groups-nav-badge').filter({ visible: true });
      await expect(card).toBeVisible();
      await expect(unread).toHaveCount(0);
      await sender.getByTestId('chat-input').fill(message);
      await sender.getByTestId('chat-send-btn').click();
      await expect(unread).toHaveText('1');
      await expect(nav).toHaveText('1');
      await card.getByRole('link', { name: GROUP_NAME }).click();
      await expect(recipient.getByTestId('chat-scroll-container').getByText(message, { exact: true })).toBeVisible();
      await expect(nav).toHaveCount(0);
    }
  });

  test('an interrupted Send recovers when the sender returns and the recipient can open the notified message', async () => {
    const groupUrl = pgA.url();
    const groupId = new URL(groupUrl).searchParams.get('id');
    if (!groupId) throw new Error('Missing group id on sender detail page');
    const message = 'Sender closed immediately';
    const prefix = `few:group-send:${USER_A.pubkeyHex}:${groupId}:`;
    await pgB.goto('about:blank');
    await pgA.getByTestId('chat-input').fill(message);
    const send = pgA.getByTestId('chat-send-btn');
    await expect(send).toBeEnabled();

    // Freeze the real click handler immediately after the synchronous journal write.
    // The handler cannot reach Marmot before we close this page.
    const debuggerSession = await ctxA.newCDPSession(pgA);
    await debuggerSession.send('Debugger.enable');
    await pgA.evaluate(({ prefix, message }) => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(key, value) {
        setItem.call(this, key, value);
        if (this === localStorage && key.startsWith(prefix) && JSON.parse(value).content === message) {
          debugger;
        }
      };
    }, { prefix, message });
    const paused = new Promise<void>(resolve => debuggerSession.once('Debugger.paused', () => resolve()));
    await send.evaluate((button: HTMLButtonElement) => { setTimeout(() => button.click(), 0); });
    await paused;
    await pgA.close();
    const records = (await ctxA.storageState()).origins.flatMap(origin => origin.localStorage)
      .filter(entry => entry.name.startsWith(prefix) && JSON.parse(entry.value).content === message);
    expect(records).toHaveLength(1);
    const rumorId = records[0].name.slice(prefix.length);
    await pgB.goto('/groups/');
    const card = pgB.getByTestId(`group-card-${groupId}`);
    await expect(card).toBeVisible();

    // No delivery is possible while both the only publisher and its unsent
    // intent are offline. Reopen the same account before requiring recovery.
    pgA = await ctxA.newPage();
    await pgA.goto('/groups/');
    await expect(pgA.getByTestId(`group-card-${groupId}`)).toBeVisible();
    const deliveryTimeout = { timeout: 30_000 };
    await Promise.all([
      expect.soft(pgB.getByTestId('groups-nav-badge')).toHaveText('1', deliveryTimeout),
      expect.soft(card.getByTestId(`group-unread-badge-${groupId}`)).toHaveText('1', deliveryTimeout),
    ]);
    await card.getByRole('link', { name: GROUP_NAME }).click();
    const received = pgB.getByTestId('chat-scroll-container').getByText(message, { exact: true });
    await expect(received).toBeVisible(deliveryTimeout);
    await pgB.reload();
    await expect(received).toHaveCount(1, deliveryTimeout);
    // History keys by encrypted event ID. Two publications of the same rumor
    // produce two carrier rows even when the chat UI deduplicates the text.
    await waitForHistoryDispatch(pgA, USER_A.pubkeyHex, groupId, rumorId);
    await waitForHistoryDispatch(pgB, USER_B.pubkeyHex, groupId, rumorId);
  });

  test('a sender reopens and delivers a group frame interrupted before the relay receives it', async () => {
    const groupUrl = pgA.url();
    const groupId = new URL(groupUrl).searchParams.get('id');
    if (!groupId) throw new Error('Missing group id on sender detail page');
    const relay = new URL(process.env.E2E_RELAY_URL ?? 'ws://localhost:7777');
    const message = 'Interrupted after encryption and before relay acceptance';
    let interrupt = false;
    const dropped = new Set<string>();
    await pgA.routeWebSocket(url => url.href === relay.href, socket => {
      const upstream = socket.connectToServer();
      socket.onMessage(frame => {
        const [command, event] = JSON.parse(frame.toString());
        if (interrupt && command === 'EVENT' && event.kind === 445) {
          dropped.add(event.id);
          return;
        }
        upstream.send(frame);
      });
    });
    // The route applies only to new sockets on this tab. Its replacement uses normal networking.
    await pgA.reload();
    await pgB.goto('about:blank');
    await pgA.getByTestId('chat-input').fill(message);
    interrupt = true;
    await pgA.getByTestId('chat-send-btn').click();
    const senderRow = pgA.locator('[data-testid^="msg-"]').filter({ has: pgA.getByText(message, { exact: true }) });
    const rowId = await senderRow.getAttribute('data-testid');
    if (!rowId) throw new Error('Missing interrupted message row');
    const rumorId = rowId.slice('msg-'.length);
    await expect.poll(async () => {
      const envelopeId = await pgA.evaluate(({ groupId, rumorId }) => {
        type Session = { pendingEnvelopeId(groupId: string, rumorId: string): Promise<string | undefined> };
        return (window as Window & { __fewTest?: { marmotSession?: Session } })
          .__fewTest?.marmotSession?.pendingEnvelopeId(groupId, rumorId);
      }, { groupId, rumorId });
      return !!envelopeId && dropped.has(envelopeId);
    }, { timeout: 30_000 }).toBe(true);
    await pgA.close();

    pgA = await ctxA.newPage();
    await pgA.goto(groupUrl);
    await pgB.goto(groupUrl);
    await expect(pgB.getByTestId('chat-scroll-container').getByText(message, { exact: true }))
      .toBeVisible({ timeout: 60_000 });
    await waitForHistoryDispatch(pgB, USER_B.pubkeyHex, groupId, rumorId);
  });
});
