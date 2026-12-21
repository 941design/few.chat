import { filterVisibleMessages, loadMessages } from './chatPersistence';
import { isHiddenPollMessage } from './pollVisibility';

export async function mirroredThread(groupId: string) {
  const { messages } = await loadMessages(groupId);
  const rows = filterVisibleMessages(messages)
    .filter(message => !isHiddenPollMessage(message.content));
  // Capture append order before sorting the displayed rows by sender time.
  const cursor = rows.at(-1)?.id;
  return { cursor, messages: rows.sort((a, b) => a.createdAt - b.createdAt) };
}
