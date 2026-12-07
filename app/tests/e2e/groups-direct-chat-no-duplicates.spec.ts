import { test, expect, BrowserContext, Page } from '@playwright/test';
import { USER_A, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { clearAppState } from './helpers/clear-state';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { createGroupAndInvite } from './helpers/group-setup';
import { readIdbRecord } from './helpers/idb-record';

// USER_B is configured as the maintainer in the e2e test environment
// (NEXT_PUBLIC_MAINTAINER_NPUBS in run-e2e.mjs). Navigating to
// /contacts?id=<maintainer> redirects to /feedback (spec §2.7), which breaks
// this test's contact-detail-page assertion. Use USER_C as the DM peer instead.
const USER_B = USER_C;

const BASE_URL = process.env.BASE_URL || 'http://localhost:3100';

/** Boot a user and navigate to /groups/ so the MLS group setup can run. */
async function bootUserOnGroups(
  browser: { newContext: (opts: object) => Promise<BrowserContext> },
  user: typeof USER_A,
  nickname: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  await suppressErrorOverlay(context);
  await context.addInitScript(
    ({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
      localStorage.setItem(
        'lp_nostrIdentity_v1',
        JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }),
      );
      localStorage.setItem(
        'lp_userProfile_v1',
        JSON.stringify({ nickname, avatar: null }),
      );
    },
    {
      privateKeyHex: user.privateKeyHex,
      pubkeyHex: user.pubkeyHex,
      seedHex: user.seedHex,
      nickname,
    },
  );
  const page = await context.newPage();
  await page.goto('/');
  await clearAppState(page);
  // re-seed after clearAppState wiped lp_* keys
  await page.evaluate(
    ({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
      localStorage.setItem(
        'lp_nostrIdentity_v1',
        JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }),
      );
      localStorage.setItem(
        'lp_userProfile_v1',
        JSON.stringify({ nickname, avatar: null }),
      );
    },
    {
      privateKeyHex: user.privateKeyHex,
      pubkeyHex: user.pubkeyHex,
      seedHex: user.seedHex,
      nickname,
    },
  );
  await page.reload();
  await page.goto('/groups/');
  await expect(
    page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
  ).toBeVisible({ timeout: 60_000 });
  return { context, page };
}

test.describe.serial('Direct chat: no duplicate messages on send', () => {
  let contextA: BrowserContext;
  let contextB: BrowserContext;
  let pageA: Page;
  let pageB: Page;

  test.beforeAll(async ({ browser }) => {
    await computeTestKeypairs();
    ({ context: contextA, page: pageA } = await bootUserOnGroups(browser, USER_A, 'Alice'));
    ({ context: contextB, page: pageB } = await bootUserOnGroups(browser, USER_B, 'Bob'));
  });

  test.afterAll(async () => {
    await contextA?.close();
    await contextB?.close();
  });

  test('Alice and Bob establish a shared MLS group (walled-garden prerequisite)', async () => {
    await createGroupAndInvite(pageA, USER_B.npub, pageB, 'No-Dup Test Group');
  });

  test('a sent message appears exactly once in the sender\'s thread', async () => {
    await pageA.goto(`/contacts/?id=${USER_B.pubkeyHex}`);
    await expect(pageA.getByTestId('contact-detail-page')).toBeVisible({ timeout: 30_000 });

    // Open Bob's view of Alice too, so the relay subscription on his side is active.
    await pageB.goto(`/contacts/?id=${USER_A.pubkeyHex}`);
    await expect(pageB.getByTestId('contact-detail-page')).toBeVisible({ timeout: 30_000 });

    // Wait for ContactChat init() to finish: it kicks off two fetchEventsWithTimeout
    // calls and only then registers the live subscriptions (incomingSub / outgoingSub).
    // We need those subs to be active when publish() runs, otherwise the optimistic
    // echo NDK dispatches into matching subs has no listener.
    await pageA.waitForTimeout(10_000);
    await pageB.waitForTimeout(2_000);

    // Record the baseline bubble count BEFORE sending — the relay may have
    // historical messages from previous test runs. The assertion is that sending
    // ONE message increases the count by exactly 1, not that the absolute count is 1.
    const baselineBubbleCount = await pageA.locator('[data-testid^="msg-"]').count();

    // Hold every outbound gift-wrap EVENT frame (kind 1059) for the rest of this document: the relay never sees the
    // message, so it stays unacknowledged until the reload below, deterministically. NDK still dispatches the just-published
    // event into matching local subscriptions (the optimistic echo race this spec guards). The override dies with the
    // document, so the app's republish after the reload goes out normally. Other frames pass untouched.
    await pageA.evaluate(() => {
      const origSend = WebSocket.prototype.send;
      (WebSocket.prototype as unknown as { send: (data: unknown) => unknown }).send =
        function (this: WebSocket, data: unknown) {
          if (typeof data === 'string' && data.startsWith('["EVENT"') && data.includes('"kind":1059')) return undefined;
          return origSend.call(this, data as string);
        };
    });

    const uniqueText = `dup-check-${Date.now()}`;
    await pageA.getByTestId('chat-input').fill(uniqueText);
    await pageA.getByTestId('chat-send-btn').click();

    // Wait for the message to appear at least once on Alice's side …
    await expect(pageA.getByText(uniqueText)).toBeVisible({ timeout: 30_000 });

    // … and give a would-be duplicate echo time to show up. Kept well under the 10 s publish timeout: the reload
    // below must happen while the send is still pending.
    await pageA.waitForTimeout(2_000);

    // The unique text must appear exactly once (no duplicate rendering).
    await expect(pageA.getByText(uniqueText)).toHaveCount(1);

    // The TOTAL bubble count must have grown by EXACTLY one. [data-testid^="msg-"]
    // matches ONLY message bubbles (data-testid={`msg-${msg.id}`}) — the S6 edit/
    // delete action buttons live under a separate `action-` prefix specifically so
    // they can never be swept into this selector. With that namespace invariant
    // held, a single sent message can only ever add exactly one match.
    const bubbleCountAfterSend = await pageA.locator('[data-testid^="msg-"]').count();
    expect(bubbleCountAfterSend).toBe(baselineBubbleCount + 1);

    // Before the reload the message is NOT acknowledged: no stored row yet, but a durable send record exists.
    const threadKey = `few:messages:dm:${USER_B.pubkeyHex.toLowerCase()}`;
    const recordPrefix = `few:dm-send:${USER_A.pubkeyHex.toLowerCase()}:${USER_B.pubkeyHex.toLowerCase()}:`;
    const storedRows = async () =>
      (await readIdbRecord<Array<{ content: string }>>(pageA, 'keyval-store', 'keyval', threadKey))
        ?.filter((row) => row.content === uniqueText).length ?? 0;
    const sendRecords = () =>
      pageA.evaluate((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)), recordPrefix);
    expect(await storedRows()).toBe(0);
    expect(await sendRecords()).toHaveLength(1);

    // Reloading the page must not double the message either: the recovered send,
    // the persisted log and the relay refetch must dedupe. We check that uniqueText appears
    // exactly once after reload; the total bubble count is NOT checked against
    // bubbleCountAfterSend because the relay may deliver gift-wrapped messages
    // from concurrent/prior test runs between the send and the reload, making the
    // absolute count non-deterministic in a full-suite run.
    await pageA.reload();
    await expect(pageA.getByTestId('contact-detail-page')).toBeVisible({ timeout: 30_000 });
    await expect(pageA.getByText(uniqueText)).toBeVisible({ timeout: 30_000 });
    await pageA.waitForTimeout(3_000);
    await expect(pageA.getByText(uniqueText)).toHaveCount(1);

    // The recovered send is acknowledged and stored once; its record is gone.
    await expect.poll(storedRows, { message: 'stored once after the republish ack', timeout: 60_000, intervals: [250] }).toBe(1);
    await expect.poll(sendRecords, { message: 'record cleared after the ack', timeout: 30_000, intervals: [250] }).toEqual([]);

    // And exactly once on the receiver's screen.
    await expect(pageB.getByText(uniqueText)).toBeVisible({ timeout: 30_000 });
    await pageB.waitForTimeout(2_000);
    await expect(pageB.getByText(uniqueText)).toHaveCount(1);
  });
});
