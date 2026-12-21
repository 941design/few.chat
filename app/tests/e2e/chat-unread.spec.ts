import { expect, test } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { newIdentityPage } from './helpers/contact-card';
import { createGroup, seedContact } from './helpers/group-setup';
import { writeIdbRecord } from './helpers/idb-record';

for (const surface of ['dm', 'group']) {
  test(`${surface} chat opens at the first unread incoming message and reopens at the bottom`, async ({ browser }) => {
    await computeTestKeypairs({ perTest: true });
    const { page, context } = await newIdentityPage(browser, USER_A, 'Sender');
    try {
      let threadId: string;
      if (surface === 'dm') {
        await page.setViewportSize({ width: 390, height: 844 });
        await seedContact(page, USER_B.npub);
        await seedContact(page, USER_C.npub);
        await expect(page.getByTestId('chat-scroll-container')).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
        threadId = `dm:${USER_B.pubkeyHex}`;
      } else {
        await page.goto('/groups');
        await createGroup(page, 'Grouping');
        await page.getByText('Grouping', { exact: true }).click();
        await expect(page.getByTestId('group-detail-page')).toBeVisible();
        threadId = new URL(page.url()).searchParams.get('id')!;
      }

      const start = Date.now() - 300_000;
      const length = surface === 'dm' ? 80 : 22;
      const messages = Array.from({ length }, (_, i) => ({
        id: (i + 1).toString(16).padStart(64, '0'),
        content: `Line ${i}`,
        senderPubkey: i === 20 ? USER_A.pubkeyHex : USER_B.pubkeyHex,
        groupId: threadId,
        createdAt: start + i * 1000,
      }));
      await writeIdbRecord(page, 'keyval-store', 'keyval', `few:messages:${threadId}`, messages);
      await page.evaluate(({ key, id, through }) => {
        localStorage.setItem(key, JSON.stringify({ [id]: through }));
      }, {
        key: surface === 'dm' ? 'lp_unreadLastReadDM_v1' : 'lp_unreadLastRead_v1',
        id: surface === 'dm' ? USER_B.pubkeyHex : threadId,
        through: messages[19].createdAt,
      });
      if (surface === 'dm') {
        // Switch peers in place so the old thread's completed load cannot consume the new opening.
        await page.evaluate(id => (window as any).next.router.push('/contacts?id=' + id), USER_B.pubkeyHex);
      } else {
        await page.reload();
      }
      const history = page.getByTestId('chat-scroll-container');
      const marker = history.getByTestId('unread-marker');
      await expect(marker).toBeInViewport({ timeout: 30_000 });
      await expect(history).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
      const position = await marker.evaluate(el => ({
        previous: el.previousElementSibling?.getAttribute('data-testid'),
        next: el.nextElementSibling?.getAttribute('data-testid'),
        offset: el.previousElementSibling!.getBoundingClientRect().top -
          el.closest('[data-testid="chat-scroll-container"]')!.getBoundingClientRect().top,
      }));
      expect(position.previous).toBe(`msg-${messages[20].id}`);
      expect(position.next).toBe(`msg-${messages[21].id}`);
      expect(position.offset).toBeGreaterThanOrEqual(0);
      expect(position.offset).toBeLessThan(20);

      await page.reload();
      await expect(history.getByText(`Line ${length - 1}`, { exact: true })).toBeInViewport({ timeout: 30_000 });
      await expect(history).toHaveAttribute('aria-busy', 'false', { timeout: 30_000 });
      await expect(marker).toHaveCount(0);
      expect(await history.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  });
}
