import { openGroupSettings } from './helpers/group-settings';
import { readFileSync } from 'node:fs';
import { nip19 } from 'nostr-tools';
import { devices, expect, test } from '@playwright/test';

test('a LAN phone joins a VM group and delivers a private message to its admin', async ({ browser }) => {
  test.skip(!process.env.LAN_SESSION_FILE, 'Requires a running make lan gateway and simulator-app');
  test.setTimeout(120_000);
  const [origin, pin, gatewayIp] = readFileSync(process.env.LAN_SESSION_FILE!, 'utf8').trim().split(/\r?\n/);
  const clients = await browser.browserType().launch({
    args: [
      '--ignore-certificate-errors-spki-list=' + pin,
      ...(new URL(origin).hostname.endsWith('.local')
        ? ['--host-resolver-rules=MAP ' + new URL(origin).hostname + ' ' + gatewayIp] : []),
    ],
  });
  const host = await clients.newPage({ baseURL: process.env.BASE_URL || 'http://127.0.0.1:3000' });
  try {
    const guest = await clients.newPage(devices['Pixel 7']);
    await host.goto('/groups/');
    await host.getByTestId('create-group-btn').click();
    const name = 'LAN regression ' + Date.now();
    await host.getByTestId('create-group-name-input').fill(name);
    await host.getByTestId('create-group-submit-btn').click();
    await host.getByRole('link', { name }).click();
    await openGroupSettings(host);
    await host.getByRole('button', { name: 'Share Invite Link', exact: true }).click();
    const dialog = host.getByRole('dialog');
    const invitation = new URL((await dialog.getByRole('img').getAttribute('alt'))!);
    await dialog.getByRole('button', { name: 'Copy Link' }).click();
    if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Close' }).click();
    await guest.goto(new URL('/profile/', origin).href);
    await guest.getByRole('textbox').fill('LAN guest');
    await guest.getByRole('textbox').blur();
    await guest.goto(new URL(invitation.pathname + invitation.search, origin).href);
    await expect(guest.getByRole('textbox')).toHaveValue('LAN guest');
    await guest.getByRole('button', { name: 'Request to Join' }).click();
    await expect(host.getByText('LAN guest', { exact: true })).toBeVisible({ timeout: 25_000 });
    await host.getByRole('button', { name: 'Approve' }).click();
    await expect(guest.getByText('2 members', { exact: true })).toBeVisible({ timeout: 40_000 });
    await guest.goto(new URL('/contacts/', origin).href);
    const admin = nip19.decode(invitation.searchParams.get('admin')!);
    expect(admin.type).toBe('npub');
    await guest.locator(`article a[href$="id=${admin.data}"]`).click();
    await host.goto('/contacts/');
    await host.getByRole('link', { name: /LAN guest/ }).click();
    const message = 'Private message from ' + name;
    await guest.getByRole('textbox').fill(message);
    await guest.getByRole('button', { name: 'Send message' }).click();
    await expect(host.getByText(message, { exact: true })).toBeVisible({ timeout: 30_000 });
  } finally {
    await clients.close();
  }
});
