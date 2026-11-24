import { resolvePendingSignalsForSlot } from '@/src/lib/messageEdits/api';
import { appendMessage } from './chatPersistence';
import type { GroupRumorSender, SendableGroup } from './send';

interface NoticeSession {
  handle: {
    pubkey: string;
    client: { groups: { get(id: string): Promise<SendableGroup | undefined> } };
  };
  inbound: { sender: Pick<GroupRumorSender, 'prepare'> };
}

export async function sendGroupNotice(
  liveSession: () => NoticeSession | null,
  pubkey: string | null | undefined,
  bumpChat: () => void,
  groupId: string,
  content: string,
): Promise<void> {
  const active = liveSession();
  if (!active || active.handle.pubkey !== pubkey) throw new Error('Group session unavailable');
  const group = await active.handle.client.groups.get(groupId);
  if (!group || liveSession() !== active) throw new Error('Group sender unavailable');
  const { rumor, send } = active.inbound.sender.prepare(group, 9, content, []);
  await send();
  if (liveSession() !== active) return;
  // Keep the local row when the UI navigates before the library delivers its echo.
  if (await appendMessage(groupId, {
    id: rumor.id, content, groupId, senderPubkey: active.handle.pubkey,
    createdAt: rumor.created_at * 1000,
  })) bumpChat();
  await resolvePendingSignalsForSlot({ kind: 'group', groupId }, rumor.id, active.handle.pubkey).catch(console.warn);
}
