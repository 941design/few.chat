import { expect, test } from '@playwright/test';
import { computeTestKeypairs, USER_A, USER_B, USER_C } from './helpers/auth-helpers';
import { seedChatHistory } from './helpers/chat-history';
import { newIdentityPage } from './helpers/contact-card';

test.beforeAll(async () => { await computeTestKeypairs(); });

for (const route of ['groups', 'contacts', 'empty contacts']) {
  test(`${route} previews local rows before the account opens`, async ({ browser }) => {
    const { context, page } = await newIdentityPage(browser, USER_A, 'Alice');
    // Queue account DB opens behind a blocked deletion of an empty fixture
    // database. The separate group metadata store remains readable and the
    // account lease cannot time out while we inspect the preview.
    const holder = await context.newPage();
    await holder.route('**/fixture', (route) => route.fulfill({ contentType: 'text/html', body: '<body/>' }));
    await holder.goto('/fixture');
    await holder.evaluate(async ({ owner, peer, other, empty }) => {
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('marmot:' + owner);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          window.addEventListener('release', () => db.close(), { once: true });
          const deletion = indexedDB.deleteDatabase(db.name);
          deletion.onblocked = () => resolve();
          deletion.onerror = () => reject(deletion.error);
        };
      });
      if (!empty) localStorage.setItem('lp_knownPeers_v1', JSON.stringify([peer]));
      if (!empty) localStorage.setItem('lp_contacts_v1', JSON.stringify({ [peer]: { pubkeyHex: peer } }));
      localStorage.setItem('lp_contactCache_v1', JSON.stringify({ [peer]: { nickname: 'Robin', updatedAt: '2026-01-01' } }));
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('few-groups-meta', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('groups');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('groups', 'readwrite');
          for (const [id, accountPubkey] of [['garden', owner], ['foreign', other]]) {
            tx.objectStore('groups').put({
              id, name: id + ' club', accountPubkey, memberPubkeys: [accountPubkey, peer, other], createdAt: 1, relays: [],
            }, accountPubkey + ':' + id);
          }
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          open.result.close();
        };
      });
    }, { owner: USER_A.pubkeyHex, peer: USER_B.pubkeyHex, other: USER_C.pubkeyHex, empty: route === 'empty contacts' });

    if (route === 'contacts') await seedChatHistory(holder, 'dm:' + USER_B.pubkeyHex, USER_B.pubkeyHex);
    if (route === 'groups') await page.addInitScript(() => {
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) {
        if (key === 'few:messages:garden') performance.mark(key);
        return get.call(this, key);
      };
    });
    await page.goto(route === 'groups' ? '/groups/' : '/contacts/');
    if (route === 'groups') {
      const card = page.getByTestId('group-card-garden');
      await expect(card).toContainText('garden club');
      await expect(page.getByTestId('group-card-foreign')).toHaveCount(0);
      await expect(page.getByTestId('create-group-btn')).toBeDisabled();
      await expect.poll(() => page.evaluate(() => performance.getEntriesByName('few:messages:garden').length)).toBeGreaterThan(0);
      await card.click();
      await expect(page.getByTestId('group-detail-loading')).toBeVisible();
    } else if (route === 'empty contacts') {
      await expect(page.getByTestId('contacts-page').getByRole('status')).toBeVisible();
      await expect(page.getByTestId('contacts-empty-state')).toHaveCount(0);
    } else {
      await expect(page.getByTestId('contact-card-' + USER_B.pubkeyHex)).toContainText('Robin');
      await expect(page.getByTestId('contact-common-groups-' + USER_B.pubkeyHex)).toHaveText('garden club');
      await expect(page.getByTestId('contact-card-' + USER_C.pubkeyHex)).toHaveCount(0);
    }
    await holder.evaluate(() => window.dispatchEvent(new Event('release')));
    if (route === 'groups') {
      await expect(page.getByTestId('group-detail-loading')).toHaveCount(0, { timeout: 20000 });
      await page.goBack();
      await expect(page.getByTestId('create-group-btn')).toBeEnabled();
      // A metadata-only group has no live membership. Startup removes it.
      await expect(page.getByTestId('groups-empty-state')).toBeVisible();
      await expect(page.getByTestId('group-card-garden')).toHaveCount(0);
    } else {
      if (route === 'empty contacts') {
        await expect(page.getByTestId('contacts-empty-state')).toBeVisible({ timeout: 20000 });
      } else {
        await expect(page.getByTestId('contact-common-groups-' + USER_B.pubkeyHex)).toHaveCount(0, { timeout: 20000 });
        const card = page.getByTestId('contact-card-' + USER_B.pubkeyHex);
        await expect(card).toContainText('Robin');
        // A fresh history read is unavailable after navigation. The list's
        // snapshot must still render without waiting on the network.
        await page.evaluate(key => {
          const get = IDBObjectStore.prototype.get;
          IDBObjectStore.prototype.get = function (id) {
            if (id === key) throw new Error('history unavailable');
            return get.call(this, id);
          };
        }, 'few:messages:dm:' + USER_B.pubkeyHex);
        await card.click();
        await expect(page.getByText('Saved message 24', { exact: true })).toBeVisible();
      }
      await expect(page.getByTestId('contact-card-' + USER_C.pubkeyHex)).toHaveCount(0);
    }
    await context.close();
  });
}
