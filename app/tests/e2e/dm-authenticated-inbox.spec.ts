import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { finalizeEvent, nip04 } from 'nostr-tools';
import { computeTestKeypairs, USER_A, USER_C } from './helpers/auth-helpers';
import { requireInboxAuthentication } from './helpers/authenticated-inbox';

const relay = process.env.E2E_RELAY_URL ?? 'ws://localhost:7777';

async function seedContact(context: BrowserContext, user: typeof USER_A, peer: typeof USER_A) {
  await context.addInitScript(({ user, peer }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify(user));
    localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname: 'Inbox test', avatar: null }));
    const now = new Date().toISOString();
    localStorage.setItem('lp_knownPeers_v1', JSON.stringify([peer.pubkeyHex]));
    localStorage.setItem('lp_contacts_v1', JSON.stringify({
      [peer.pubkeyHex]: { pubkeyHex: peer.pubkeyHex, firstSeenAt: now, lastSeenAt: now, archivedAt: null },
    }));
  }, { user, peer });
}

async function sendBoth(sender: Page, suffix: string) {
  await sender.evaluate(async ({ peer, content }) => {
    await (window as any).__fewPublishDm(peer, content);
  }, { peer: USER_A.pubkeyHex, content: 'Gift wrap ' + suffix });

  // few.chat only publishes gift wraps now. Model a legacy NIP-04 sender.
  const key = Uint8Array.from(Buffer.from(USER_C.privateKeyHex, 'hex'));
  const event = finalizeEvent({
    kind: 4, created_at: Math.floor(Date.now() / 1000), tags: [['p', USER_A.pubkeyHex]],
    content: await nip04.encrypt(key, USER_A.pubkeyHex, 'Legacy ' + suffix),
  }, key);
  await sender.evaluate(({ relay, event }) => new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(relay);
    const timeout = setTimeout(() => { socket.close(); reject(new Error('Legacy publish timed out')); }, 5000);
    socket.onopen = () => socket.send(JSON.stringify(['EVENT', event]));
    socket.onmessage = ({ data }) => {
      const [cmd, id, accepted, reason] = JSON.parse(data);
      if (cmd !== 'OK' || id !== event.id) return;
      clearTimeout(timeout);
      socket.close();
      if (accepted) resolve(); else reject(new Error(reason));
    };
  }), { relay, event });
}

test('recipient reads historical and live legacy and gift-wrapped DMs after same-socket NIP-42 auth', async ({ browser, context }) => {
  await computeTestKeypairs({ perTest: true });
  const sending = await browser.newContext();
  try {
    await seedContact(sending, USER_C, USER_A);
    const sender = await sending.newPage();
    await sender.goto((process.env.BASE_URL ?? 'http://localhost:3100') + '/contacts?id=' + USER_A.pubkeyHex);
    await sender.waitForFunction(() => typeof (window as any).__fewPublishDm === 'function');
    await sendBoth(sender, 'while offline');
    await seedContact(context, USER_A, USER_C);
    const trace = await requireInboxAuthentication(context, relay, USER_A.pubkeyHex);
    const recipient = await context.newPage();
    await recipient.goto('/contacts?id=' + USER_C.pubkeyHex);
    for (const content of ['Legacy while offline', 'Gift wrap while offline']) {
      await expect(recipient.getByText(content, { exact: true })).toBeVisible({ timeout: 30_000 });
    }
    expect(trace.denied).toBeGreaterThan(0);
    expect(trace.authenticated).toBeGreaterThan(0);
    expect(trace.retried).toBeGreaterThan(0);
    await sendBoth(sender, 'while online');
    for (const content of ['Legacy while online', 'Gift wrap while online']) {
      await expect(recipient.getByText(content, { exact: true })).toBeVisible({ timeout: 30_000 });
    }
  } finally {
    await sending.close();
  }
});
