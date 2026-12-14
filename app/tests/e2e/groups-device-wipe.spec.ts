import { test, expect } from '@playwright/test';
import { readIdbRecord, writeIdbRecord } from './helpers/idb-record';
import { computeTestKeypairs, injectIdentity, USER_A } from './helpers/auth-helpers';

for (const stage of ['group', 'messages'] as const) {
  test(`a failed ${stage} clear blocks other routes and can finish after a reload`, async ({ page }) => {
    await computeTestKeypairs({ perTest: true });
    await page.goto('/');
    await injectIdentity(page, USER_A);
    const threadKey = 'few:messages:dm:' + 'ab'.repeat(32);
    await page.addInitScript(({ key, stage }) => {
      const failing = () => sessionStorage.getItem('fail-test-wipe') === 'yes';
      const clear = IDBObjectStore.prototype.clear;
      IDBObjectStore.prototype.clear = function () {
        if (stage === 'group' && this.transaction.db.name === 'few-member-profiles' && failing()) {
          throw new DOMException('Simulated group storage failure', 'UnknownError');
        }
        return clear.call(this);
      };
      const remove = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (id) {
        if (stage === 'messages' && id === key && sessionStorage.getItem('pause-wipe') === 'yes') {
          const transaction = this.transaction;
          const request = remove.call(this, id);
          request.addEventListener('success', () => {
            sessionStorage.setItem('wipe-delete-started', 'yes');
            const waitForRelease = () => {
              if (sessionStorage.getItem('pause-wipe') !== 'yes') {
                transaction.abort();
                return;
              }
              this.get(key).onsuccess = waitForRelease;
            };
            waitForRelease();
          });
          return request;
        }
        if (stage === 'messages' && id === key && failing()) {
          throw new DOMException('Simulated storage failure', 'UnknownError');
        }
        return remove.call(this, id);
      };
    }, { key: threadKey, stage });

    await page.goto('/groups/');
    await expect(page.getByTestId('create-group-btn')).toBeEnabled();
    await page.getByTestId('header-settings-link').click();
    const peer = stage === 'messages' ? await page.context().newPage() : undefined;
    if (peer) {
      await peer.goto('/settings');
      await expect(peer.getByTestId('advanced-settings-toggle')).toBeVisible();
    }
    await page.getByTestId('advanced-settings-toggle').click();
    await page.evaluate(() => sessionStorage.setItem('fail-test-wipe', 'yes'));
    if (stage === 'messages') await page.evaluate(() => sessionStorage.setItem('pause-wipe', 'yes'));
    const record = [{ id: 'wipe-test-message' }];
    await writeIdbRecord(page, 'keyval-store', 'keyval', threadKey, record);
    await page.getByTestId('danger-zone-wipe-btn').click();
    await page.getByTestId('danger-zone-confirm-input').fill('WIPE');
    await page.getByTestId('danger-zone-confirm-btn').click();
    if (stage === 'messages') {
      await page.waitForFunction(() => sessionStorage.getItem('wipe-delete-started') === 'yes');
      await expect(page.locator('dialog:modal[data-testid="wipe-in-progress"]')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog:modal[data-testid="wipe-in-progress"]')).toBeVisible();
      if (peer) {
        // Tab A still holds the wipe lock: the sibling shows neutral progress, not failure.
        await expect(peer.getByTestId('wipe-in-progress-sibling')).toBeVisible();
        await expect(peer.getByTestId('wipe-recovery-retry')).toHaveCount(0);
      }
      await page.evaluate(() => sessionStorage.removeItem('pause-wipe'));
    }
    await expect(page.getByTestId('wipe-recovery')).toBeVisible();

    if (peer) await expect(peer.getByTestId('wipe-recovery')).toBeVisible();
    expect(await readIdbRecord(page, 'keyval-store', 'keyval', threadKey)).toEqual(record);
    await page.goto('/groups');
    await expect(page.getByTestId('wipe-recovery')).toBeVisible();
    await page.goto('/settings');
    await expect(page.getByTestId('wipe-recovery')).toBeVisible();
    await expect(page.getByTestId('advanced-settings-toggle')).toHaveCount(0);
    await page.getByTestId('wipe-recovery-retry').click();
    await expect(page.getByTestId('wipe-recovery').getByRole('status')).toContainText('could still not be cleared');
    await page.evaluate(() => sessionStorage.removeItem('fail-test-wipe'));
    await page.getByTestId('wipe-recovery-retry').click();
    await expect(page.getByTestId('advanced-settings-toggle')).toBeVisible();

    const persisted = await readIdbRecord(page, 'keyval-store', 'keyval', threadKey);
    expect(persisted).toBeNull();
    if (peer) await expect(peer.getByTestId('advanced-settings-toggle')).toBeVisible();
  });
}
