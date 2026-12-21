import { expect, test } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { newIdentityPage } from './helpers/contact-card';
import { createGroup, seedContact } from './helpers/group-setup';
import { writeIdbRecord } from './helpers/idb-record';

for (const surface of ['dm', 'group']) {
  test(`${surface} chat shows avatars on sender changes and repeats headers after ten minutes`, async ({ browser }) => {
    await computeTestKeypairs({ perTest: true });
    const { page, context } = await newIdentityPage(browser, USER_A, 'Sender');
    try {
      let threadId: string;
      if (surface === 'dm') {
        await seedContact(page, USER_B.npub);
        threadId = `dm:${USER_B.pubkeyHex}`;
      } else {
        await page.goto('/groups');
        await createGroup(page, 'Grouping');
        await page.getByText('Grouping', { exact: true }).click();
        await expect(page.getByTestId('group-detail-page')).toBeVisible();
        threadId = new URL(page.url()).searchParams.get('id')!;
      }

      const start = Date.now() - 30 * 60_000;
      const messages = [0, 1, 361, 961, 1562, 1563, 1564].map((seconds, index) => ({
        id: index.toString(16).padStart(64, '0'),
        content: `Line ${index}`,
        senderPubkey: index === 5 ? USER_B.pubkeyHex : USER_A.pubkeyHex,
        groupId: threadId,
        createdAt: start + seconds * 1000,
        edited: index === 1,
      }));
      await writeIdbRecord(page, 'keyval-store', 'keyval', `few:messages:${threadId}`, messages);
      await page.reload();
      const rows = page.getByTestId('chat-scroll-container').locator('[data-testid^="msg-"]');
      await expect(rows).toHaveCount(messages.length, { timeout: 30_000 });
      const positions = (id: string) => rows.evaluateAll((elements, testId) =>
        elements.flatMap((row, i) => row.querySelector(`[data-testid="${testId}"]`) ? [i] : []), id);
      expect(await positions('chat-avatar')).toEqual([0, 5, 6]);
      expect(await positions('chat-sender')).toEqual([0, 4, 5, 6]);
      expect(await positions('chat-timestamp')).toEqual([0, 4, 5, 6]);
      await expect(page.getByTestId(`edited-marker-${messages[1].id}`)).toBeVisible();
    } finally {
      await context.close();
    }
  });
}
