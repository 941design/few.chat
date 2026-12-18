import { test, expect } from '@playwright/test';
import { USER_A, USER_B, computeTestKeypairs } from './helpers/auth-helpers';
import { createGroupAndInvite, acceptInvitationAndWaitJoined } from './helpers/group-setup';

test('a verified member replaces a lost device with explicit admin approval', async ({ browser, baseURL }) => {
  await computeTestKeypairs();
  const name = 'Device recovery';
  async function open(user: typeof USER_A) {
    const context = await browser.newContext({ baseURL, locale: 'en-US' });
    await context.addInitScript(({ identity, relay }) => {
      localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify(identity));
      if (relay) localStorage.setItem('lp_relays_v1', JSON.stringify([relay]));
    }, { identity: { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex },
      relay: process.env.E2E_RELAY_URL ?? 'ws://localhost:7777' });
    return context.newPage();
  }
  const admin = await open(USER_A);
  const old = await open(USER_B);
  const fresh = await open(USER_B);
  try {
    await createGroupAndInvite(admin, USER_B.npub, old, name);
    await expect(admin.getByTestId('second-admin-hint')).toBeVisible({ timeout: 30_000 });
    await old.context().close();
    await fresh.goto('/groups/');
    await admin.getByRole('button', { name: 'Replace a member’s device' }).click();
    await admin.getByLabel('Choose a member').selectOption(USER_B.pubkeyHex);
    await admin.getByRole('button', { name: 'Create recovery code' }).click();
    const code = await admin.getByLabel('Recovery code', { exact: true }).inputValue();
    await admin.keyboard.press('Escape');
    await admin.mouse.click(2, 2);
    await expect(admin.getByLabel('Recovery code', { exact: true })).toHaveValue(code);
    await fresh.getByRole('button', { name: 'Recover a group' }).click();
    await fresh.getByLabel('Recovery code', { exact: true }).fill(code);
    await fresh.getByRole('button', { name: 'Request access' }).click();
    const response = await fresh.getByLabel('Reply code', { exact: true }).inputValue();
    await fresh.getByRole('button', { name: 'Close', exact: true }).last().click();
    await admin.getByLabel('Reply code', { exact: true }).fill(response);
    const approve = admin.getByRole('button', { name: 'Approve replacement' });
    await expect(approve).toBeDisabled();
    await admin.getByText('I verified this member', { exact: false }).click();
    await approve.click();
    await expect(admin.getByText(/Replacement approved/)).toBeVisible({ timeout: 15_000 });
    await acceptInvitationAndWaitJoined(fresh, name);
  } finally {
    await Promise.all([admin, old, fresh].map(page => page.context().close()));
  }
});
