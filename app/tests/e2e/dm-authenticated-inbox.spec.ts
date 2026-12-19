import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { finalizeEvent, nip04 } from 'nostr-tools';
import { computeTestKeypairs, USER_A, USER_C } from './helpers/auth-helpers';
import { requireInboxAuthentication } from './helpers/authenticated-inbox';
import { bootIdentity, extractCardPayload, getShareCardLink } from './helpers/contact-card';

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

test('the DM behind the envelope is visible before delayed relay history arrives', async ({ browser, context, page }) => {
  await computeTestKeypairs({ perTest: true });
  const sending = await browser.newContext();
  try {
    await seedContact(context, USER_A, USER_C);
    await seedContact(sending, USER_C, USER_A);
    // Allow normal live delivery. Once the envelope appears, pause only new
    // gift-wrap reads, so chat history cannot mask a missing local message.
    let delayHistory = false;
    const queued: Array<() => void> = [];
    await context.routeWebSocket(url => url.href === new URL(relay).href, socket => {
      const upstream = socket.connectToServer();
      socket.onMessage(message => {
        const [cmd, , ...filters] = JSON.parse(message.toString());
        if (delayHistory && cmd === 'REQ' && filters.some(f =>
          f.kinds?.includes(1059) && f['#p']?.includes(USER_A.pubkeyHex))) {
          queued.push(() => upstream.send(message));
        } else {
          upstream.send(message);
        }
      });
    });

    await page.goto('/contacts/');
    const card = page.getByTestId('contact-card-' + USER_C.pubkeyHex);
    const envelope = page.getByTestId('contact-unread-mail-' + USER_C.pubkeyHex);
    await expect(card).toBeVisible();
    await expect(envelope).toBeHidden();
    const sender = await sending.newPage();
    await sender.goto(new URL('/contacts?id=' + USER_A.pubkeyHex, page.url()).href);
    const content = 'Message behind the envelope ' + Date.now();
    await sender.getByPlaceholder('Type a message...').fill(content);
    await sender.getByRole('button', { name: 'Send message' }).click();
    await expect(envelope).toBeVisible();

    delayHistory = true;
    await card.click();
    await expect(page.getByTestId('contact-detail-page')).toBeVisible();
    await expect.poll(() => queued.length, { timeout: 5000 }).toBeGreaterThan(0);
    const bubble = page.locator('[data-testid^="msg-"]').filter({ hasText: content });
    await expect.soft(bubble, 'Message visible while history is paused').toBeVisible({ timeout: 2000 });

    delayHistory = false;
    for (const send of queued) send();
    await expect(page.getByTestId('chat-scroll-container')).toHaveAttribute('aria-busy', 'false');
    await expect(bubble, 'Message visible after relay history resumes').toBeVisible();
    await expect(bubble).toHaveCount(1);
  } finally {
    await sending.close();
  }
});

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
    const sentBefore = trace.publishedWraps;
    await recipient.getByPlaceholder('Type a message...').fill('Reply from authenticated reader');
    await recipient.getByRole('button', { name: 'Send message' }).click();
    await expect(sender.getByText('Reply from authenticated reader', { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(trace.publishedWraps).toBeGreaterThan(sentBefore);
    expect(trace.identifiedPublishSockets.size).toBe(0);
    await sendBoth(sender, 'while online');
    for (const content of ['Legacy while online', 'Gift wrap while online']) {
      await expect(recipient.getByText(content, { exact: true })).toBeVisible({ timeout: 30_000 });
    }
  } finally {
    await sending.close();
  }
});

test('inbox shows the relay diagnostic until a retry confirms empty history', async ({ context, page }) => {
  await computeTestKeypairs({ perTest: true });
  await seedContact(context, USER_A, USER_C);
  let mode: 'reject-auth' | 'unsupported' | 'timeout' | 'allow' = 'reject-auth';
  test.setTimeout(100_000);
  let connection = 0;
  await context.routeWebSocket(url => url.href === new URL(relay).href, socket => {
    const upstream = socket.connectToServer();
    const challenge = 'test-session-' + ++connection;
    socket.onMessage(message => {
      const [cmd, id, ...filters] = JSON.parse(message.toString());
      if (cmd === 'AUTH' && mode === 'reject-auth') {
        socket.send(JSON.stringify(['OK', id.id, false, 'error: relay needs serviceUrl to be configured before AUTH can work']));
        return;
      }
      const inbox = cmd === 'REQ' && filters.some(f =>
        f.kinds?.some((k: number) => k === 4 || k === 1059) && f['#p']?.includes(USER_A.pubkeyHex));
      if (inbox && mode !== 'allow') {
        if (mode === 'unsupported') socket.send(JSON.stringify(['CLOSED', id, 'unsupported: private inbox reads']));
        if (mode === 'reject-auth') {
          socket.send(JSON.stringify(['CLOSED', id, 'auth-required: inbox']));
          socket.send(JSON.stringify(['AUTH', challenge]));
        }
        return;
      }
      upstream.send(message);
    });
  });
  await page.goto('/contacts?id=' + USER_C.pubkeyHex);
  const warning = page.getByTestId('chat-history-error');
  const empty = page.getByTestId('chat-empty-state');
  const retry = warning.getByRole('button');
  await expect(warning).toContainText('missing service URL', { timeout: 30_000 });
  await expect(warning).toContainText(new URL(relay).host);
  await expect(empty).toHaveCount(0);
  mode = 'unsupported';
  await retry.click();
  await expect(warning).toContainText('does not support', { timeout: 30_000 });
  await expect(empty).toHaveCount(0);
  // An unconfirmed history query is logged to the console only, never shown in the chat.
  mode = 'timeout';
  const logged = page.waitForEvent('console', { predicate: m => m.text().includes('[dm-history] relay did not confirm'), timeout: 30_000 });
  await retry.click();
  await logged;
  await expect(warning).toHaveCount(0);
  await expect(empty).toBeVisible({ timeout: 30_000 });
});

test('a contact card and draft recover after a relay stops refusing pairing and messages', async ({ browser, context, page }) => {
  await computeTestKeypairs({ perTest: true });
  const owner = await bootIdentity(browser, USER_A, 'Aspen');
  try {
    const card = extractCardPayload(await getShareCardLink(owner.page));
    await context.addInitScript((identity) => {
      localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify(identity));
      localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname: 'Brooke', avatar: null }));
    }, USER_C);
    let failing = true;
    await context.routeWebSocket(url => url.href === new URL(relay).href, socket => {
      const upstream = socket.connectToServer();
      socket.onMessage(message => {
        const [cmd, value, ...filters] = JSON.parse(message.toString());
        if (failing && cmd === 'REQ' && filters.some(filter =>
          filter.kinds?.some((kind: number) => kind === 4 || kind === 1059) &&
          (filter['#p']?.includes(USER_C.pubkeyHex) || filter['#p']?.includes(USER_A.pubkeyHex)),
        )) return;
        if (failing && cmd === 'EVENT' && value.kind === 1059 &&
            value.tags.some(([tag, pubkey]: string[]) => tag === 'p' && pubkey === USER_A.pubkeyHex)) {
          socket.send(JSON.stringify(['OK', value.id, false, 'error: relay unavailable']));
          return;
        }
        upstream.send(message);
      });
    });

    await page.goto(`/add/#c=${card}`);
    await expect(page.getByTestId('contact-added-success')).toBeVisible();
    await expect(page).toHaveURL(url => url.searchParams.get('pairing') === 'pending');
    const warning = page.getByTestId('chat-history-error');
    const draft = 'Delivery after relay recovery';
    // The unanswered history query is console-only: no notice in the conversation.
    await expect(page.getByTestId('chat-empty-state')).toBeVisible({ timeout: 30_000 });
    await expect(warning).toHaveCount(0);
    const composer = page.getByTestId('chat-input');
    await composer.fill(draft);
    await page.getByTestId('chat-send-btn').click();
    await expect(page.getByTestId('message-send-failed')).toBeVisible();
    await expect(composer).toHaveValue(draft);
    await owner.page.goto('/contacts/');
    await expect(owner.page.getByTestId('profile-share-card-btn')).toBeEnabled();
    await expect(owner.page.getByTestId('contacts-empty-state')).toBeVisible();

    failing = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const ownerContact = owner.page.getByTestId(`contact-card-${USER_C.pubkeyHex}`);
    await ownerContact.getByTestId(`contact-pending-confirm-${USER_C.pubkeyHex}`).click();
    await ownerContact.getByRole('link').click();
    await expect(owner.page.getByTestId('contact-detail-page')).toBeVisible();

    await page.getByTestId('message-retry-button').click();
    await expect(owner.page.getByText(draft, { exact: true })).toBeVisible();
    await expect(page.getByTestId('message-send-failed')).toHaveCount(0);
  } finally {
    await owner.context.close();
  }
});

test('cached messages stay visible when the relay TLS certificate is untrusted', async ({ context, page }) => {
  await computeTestKeypairs({ perTest: true });
  await seedContact(context, USER_A, USER_C);
  const dir = mkdtempSync(join(tmpdir(), 'few-relay-cert-'));
  const key = join(dir, 'relay.key');
  const cert = join(dir, 'relay.crt');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      await page.goto('/contacts?id=' + USER_C.pubkeyHex);
      const text = 'Saved before the certificate change';
      // The composer renders optimistically. This hook fires after the IDB
      // transaction commits, so a reload cannot interrupt the persisted send.
      await page.evaluate(peer => {
        const hooks = window.__fewTest ??= {};
        hooks.onChatIdbWrite = ({ groupId, messageId }) => {
          if (groupId === 'dm:' + peer) sessionStorage.setItem('test:committed-dm', messageId);
        };
      }, USER_C.pubkeyHex);
      await page.getByPlaceholder('Type a message...').fill(text);
      await page.getByRole('button', { name: 'Send message' }).click();
      await page.waitForFunction(() => sessionStorage.getItem('test:committed-dm'));
      const endpoint = 'wss://127.0.0.1:' + (server.address() as AddressInfo).port;
      await page.evaluate(url => localStorage.setItem('lp_relays_v1', JSON.stringify([url])), endpoint);
      const logged = page.waitForEvent('console', { predicate: m => m.text().includes('[dm-history] relay did not confirm'), timeout: 30_000 });
      await page.reload();
      await logged;
      await expect(page.getByTestId('chat-history-error')).toHaveCount(0);
      await expect(page.getByText(text, { exact: true })).toBeVisible();
      await expect(page.getByTestId('chat-empty-state')).toHaveCount(0);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
