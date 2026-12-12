import { devices, expect, test, type Page } from '@playwright/test';
import { computeTestKeypairs, USER_A, USER_B } from './helpers/auth-helpers';
import { boot, createGroup, createInviteLink, linkKeyPubkey, requestRow, requestToJoin } from './helpers/cross-admin';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { queryRelayForEvents } from './helpers/relay-query';
import { RELAY_URL } from './helpers/relay-gate';

test.use({ ...devices['Pixel 7'] });

/** Observe the requester's real socket without modifying relay traffic. Retain only public IDs and ACK bits. */
function watchRequest(requester: Page, relay: URL, linkKey: string) {
  const events = new Map<string, boolean | null>();
  requester.on('websocket', socket => {
    if (new URL(socket.url()).href !== relay.href) return;
    const sentHere = new Set<string>();
    socket.on('framesent', ({ payload }) => {
      try {
        const [command, event] = JSON.parse(payload.toString());
        if (command === 'EVENT' && event?.kind === 1059 && /^[0-9a-f]{64}$/.test(event.id) &&
          event.tags.some(([tag, value]: string[]) => tag === 'p' && value === linkKey)) {
          sentHere.add(event.id);
          if (!events.has(event.id)) events.set(event.id, null);
        }
      } catch { /* Ignore unrelated frames. */ }
    });
    socket.on('framereceived', ({ payload }) => {
      try {
        const [command, id, accepted] = JSON.parse(payload.toString());
        if (command === 'OK' && sentHere.has(id) && typeof accepted === 'boolean') events.set(id, accepted);
      } catch { /* Ignore unrelated frames. */ }
    });
  });
  return events;
}

/** Read the persisted request under this admin and rumor ID. Return no record contents to the test reporter. */
async function hasMatchingRequest(page: Page, expected: { account: string; rumor: string; requester: string; group: string; nonce: string }) {
  return page.evaluate(async ({ account, rumor, requester, group, nonce }) => {
    return await new Promise<boolean>((resolve, reject) => {
      const open = indexedDB.open('few-join-requests');
      open.onupgradeneeded = () => open.transaction?.abort();
      open.onerror = () => reject(new Error('Cannot open admin request store'));
      open.onsuccess = () => {
        const db = open.result;
        const read = db.transaction('requests').objectStore('requests').get([account, rumor]);
        read.onerror = () => { db.close(); reject(new Error('Cannot read admin request')); };
        read.onsuccess = () => {
          db.close();
          const row = read.result;
          resolve(row?.eventId === rumor && row.pubkeyHex === requester && row.groupId === group && row.nonce === nonce);
        };
      };
    });
  }, expected);
}

test('a mobile keyed invite reaches its durable admin inbox across disjoint relays', async ({ browser, context }, testInfo) => {
  await computeTestKeypairs({ perTest: true });
  const { FakeRelay } = await import('@941design/nostr-events/transport/contract/conformance');
  const requesterRelay = new FakeRelay();
  const requesterRelayUrl = await requesterRelay.start();
  let events = new Map<string, boolean | null>();
  const stages = { invitationPublished: false, adminReceived: false, persisted: false, visibleAfterReload: false };
  try {
    const admin = await boot(browser, USER_A, 'Aspen');
    try {
      const name = 'Disjoint relays';
      await createGroup(admin.page, name);
      const link = await createInviteLink(admin.page, name);
      const key = linkKeyPubkey(link);
      const group = new URL(admin.page.url()).searchParams.get('id')!;
      const relay = new URL(link.searchParams.get('relay')!);
      expect(relay.href).toBe(new URL(RELAY_URL).href);
      expect(relay.href).not.toBe(new URL(requesterRelayUrl).href);
      const lists = await queryRelayForEvents(admin.page, { kinds: [10050], authors: [key] });
      expect(lists.some(event => event.tags.some(([tag, url]) => tag === 'relay' && new URL(url).href === relay.href))).toBe(true);
      stages.invitationPublished = true;

      await suppressErrorOverlay(context);
      await context.addInitScript(({ identity, relay }) => {
        localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify(identity));
        localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname: 'Coral', avatar: null }));
        localStorage.setItem('lp_relays_v1', JSON.stringify([relay]));
      }, { identity: USER_B, relay: requesterRelayUrl });
      const requester = await context.newPage();
      events = watchRequest(requester, relay, key);
      admin.gate.hold([1059]);
      await requestToJoin(requester, link);
      await expect.poll(() => [...events.values()].filter(Boolean).length, { message: 'Link inbox relay accepted a keyed gift wrap' }).toBe(1);
      const [acceptedId] = [...events].find(([, accepted]) => accepted)!;
      await expect.poll(() => admin.gate.held.some(event => event.id === acceptedId), { message: 'Admin received the exact accepted gift wrap' }).toBe(true);
      stages.adminReceived = true;
      const row = requestRow(admin.page, 'Coral');
      await expect(row).toHaveCount(0);
      admin.gate.release();
      await expect(row).toBeVisible({ timeout: 15_000 });
      const rumor = (await row.getAttribute('data-testid'))!.slice('pending-request-row-'.length);
      expect(rumor).toMatch(/^[a-f0-9]{64}$/);
      const expected = { account: USER_A.pubkeyHex, rumor, requester: USER_B.pubkeyHex, group, nonce: link.searchParams.get('join')! };
      await expect.poll(() => hasMatchingRequest(admin.page, expected), {
        message: 'Admin stored this requester, invitation and group under the rendered rumor ID',
      }).toBe(true);
      stages.persisted = true;
      // An immediate relay replay could otherwise conceal a failure to hydrate the durable row.
      admin.gate.hold([1059]);
      await admin.page.reload();
      await expect(admin.page.getByTestId(`pending-request-row-${rumor}`)).toBeVisible();
      stages.visibleAfterReload = true;

      await expect(requester).toHaveURL(url => !url.searchParams.has('relay'));
      expect(requesterRelay.storedEvents.some(event => event.kind === 10050 && event.pubkey === key)).toBe(false);
      expect(requesterRelay.storedEvents.some(event =>
        event.kind === 1059 && event.tags.some(([tag, recipient]) => tag === 'p' && recipient === key),
      )).toBe(false);
    } finally {
      await admin.context.close();
    }
  } finally {
    await testInfo.attach('join-request-delivery', {
      contentType: 'application/json',
      body: JSON.stringify({ ...stages, giftWrapAcknowledgements: Object.fromEntries(events) }),
    });
    await requesterRelay.stop();
  }
});
