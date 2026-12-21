import { openGroupSettings } from './group-settings';
import { expect, test, type Page } from '@playwright/test';

type Peer = { pubkeyHex: string };

// A same-server image makes the browser's image decode deterministic for the avatar assertions.
export const recipientAvatarUrl = `//${new URL(process.env.BASE_URL || 'http://localhost:3100').host}/apple-touch-icon.png`;

export async function recordSplitProfiles(sender: Page, control: Page, recipient: Peer, third: Peer, nickname: string) {
  await openGroupSettings(control);
  await openGroupSettings(sender);
  const prefix = recipient.pubkeyHex.slice(0, 8);
  for (const peer of [recipient, third]) {
    await expect(sender.getByTestId(`member-item-${peer.pubkeyHex.slice(0, 8)}`)).toBeVisible();
  }
  await expect(control.getByTestId(`member-item-${prefix}`)).toBeVisible();
  const state = {
    senderShowsRecipientPending: await sender.getByTestId(`member-pending-${prefix}`).isVisible(),
    senderShowsThirdPending: await sender.getByTestId(`member-pending-${third.pubkeyHex.slice(0, 8)}`).isVisible(),
    thirdSeesRecipientName: (await control.getByTestId(`member-name-${prefix}`).innerText()) === nickname,
    thirdSeesRecipientAvatar: await control.getByTestId(`member-avatar-${prefix}`).locator('img')
      .evaluateAll(images => images.map(image => image.getAttribute('src'))).then(urls => urls.includes(recipientAvatarUrl)),
  };
  test.info().annotations.push({ type: 'split-relay-profile', description: JSON.stringify(state) });
}

export async function expectRecoveredProfiles(
  sender: Page, control: Page, recipient: Peer, third: Peer, nickname: string,
  avatarUrl = recipientAvatarUrl, timeout = 60_000,
) {
  await openGroupSettings(control);
  await openGroupSettings(sender);
  // Check each independent symptom even when another one fails to converge.
  await Promise.all([
    test.step('the sender recognizes both accepted members after reconnecting', async () => {
      await Promise.all([recipient, third].map(async peer => {
        const prefix = peer.pubkeyHex.slice(0, 8);
        await expect.soft(sender.getByTestId(`member-item-${prefix}`)).toBeVisible({ timeout });
        await expect.soft(sender.getByTestId(`member-pending-${prefix}`)).toHaveCount(0, { timeout });
      }));
    }),
    test.step('the third member displays the recipient’s name and exact avatar', async () => {
      const prefix = recipient.pubkeyHex.slice(0, 8);
      const avatar = control.getByTestId(`member-avatar-${prefix}`).locator('img');
      await Promise.all([
        expect.soft(control.getByTestId(`member-name-${prefix}`)).toHaveText(nickname, { timeout }),
        expect.soft(avatar).toHaveAttribute('src', avatarUrl, { timeout }),
      ]);
    }),
  ]);
}
