import type { Page } from '@playwright/test';
import { writeIdbRecord } from './idb-record';

export async function seedChatHistory(page: Page, threadId: string, senderPubkey: string) {
  const messages = Array.from({ length: 24 }, (_, index) => ({
    id: index.toString(16).padStart(64, '0'),
    content: `Saved message ${index + 1}`,
    senderPubkey,
    groupId: threadId,
    createdAt: Date.now() - (24 - index) * 1000,
  }));
  await writeIdbRecord(page, 'keyval-store', 'keyval', `few:messages:${threadId}`, messages);
}
