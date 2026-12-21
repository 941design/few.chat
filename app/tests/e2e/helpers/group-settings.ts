import { expect, type Page } from '@playwright/test';

export async function openGroupSettings(page: Page) {
  const settings = page.getByTestId('group-settings-page');
  const chat = page.getByTestId('group-detail-page');
  await expect(chat.or(settings)).toBeVisible({ timeout: 30_000 });
  if (await chat.isVisible()) await chat.getByTestId('group-settings-btn').click();
  await expect(settings).toBeVisible();
}

export async function openGroupChat(page: Page) {
  if (await page.getByTestId('group-settings-page').isVisible()) {
    await page.getByTestId('group-back-to-chat').click();
  }
  await expect(page.getByTestId('group-detail-page')).toBeVisible();
}
