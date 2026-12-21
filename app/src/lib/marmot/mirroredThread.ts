import { filterVisibleMessages, loadMessages } from './chatPersistence';
import { isHiddenPollMessage } from './pollVisibility';

export async function mirroredThread(groupId: string, openingOwner?: string) {
  const { messages } = await loadMessages(groupId, openingOwner);
  const rows = filterVisibleMessages(messages)
    .filter(message => !isHiddenPollMessage(message.content));
  // Capture append order before sorting the displayed rows by sender time.
  const cursor = rows.at(-1)?.id;
  return { cursor, stored: messages, messages: rows.sort((a, b) => a.createdAt - b.createdAt) };
}
