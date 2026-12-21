import type { MarmotGroup } from '@941design/marmot';
import type { GroupRumorSender } from '@/src/lib/marmot/send';
import { rememberText, forgetText } from '@/src/lib/marmot/send/interruptedText';
import { CHAT_MESSAGE_KIND, appendMessage, hasMessage, type ChatMessage } from '@/src/lib/marmot/chatPersistence';
import { resolvePendingSignalsForSlot } from '@/src/lib/messageEdits/api';
import { assertGroupNotDeprecated, type DeprecatedGroupPredicate } from '@/src/lib/marmot/deprecatedGroupGuard';
import { registerPendingOwnSend } from '@/src/lib/pendingOwnSends';

type Prepared = ReturnType<GroupRumorSender['prepare']>;
export interface GroupTextDeps {
  group: MarmotGroup;
  sender: GroupRumorSender;
  groupId: string;
  pubkey: string;
  setMessages?: (updater: (prev: ChatMessage[]) => ChatMessage[]) => void;
  isGroupDeprecated?: DeprecatedGroupPredicate;
  onPrepared?: (prepared: { rumorId: string; operationRef: Prepared['operationRef'] }) => Promise<void>;
}
export type GroupTextResult = { status: 'committed' | 'unknown' | 'failed' | 'empty'; rumorId?: string };

export async function performGroupSendMessage(content: string, deps: GroupTextDeps): Promise<GroupTextResult> {
  const { group, sender, groupId, pubkey, setMessages } = deps;
  assertGroupNotDeprecated(groupId, deps.isGroupDeprecated);
  if (!content.trim()) return { status: 'empty' };
  const prepared = sender.prepare(group, CHAT_MESSAGE_KIND, content, [], { userText: true });
  const rumor = prepared.rumor;
  if (deps.onPrepared) await deps.onPrepared({ rumorId: rumor.id, operationRef: prepared.operationRef });
  const optimistic: ChatMessage = {
    id: rumor.id, content, senderPubkey: pubkey, groupId, createdAt: rumor.created_at * 1000,
  };
  const recorded = rememberText(pubkey, groupId, rumor.id, content, rumor.created_at, prepared.operationRef, undefined, !!deps.onPrepared);
  if (!recorded && deps.onPrepared) throw new Error('Cannot track a remote send');
  registerPendingOwnSend(pubkey, optimistic);
  setMessages?.((prev) => [...prev, optimistic]);
  try {
    await prepared.send();
  } catch {
    forgetText(pubkey, groupId, rumor.id, prepared.operationRef);
    return { status: 'failed', rumorId: rumor.id };
  }
  forgetText(pubkey, groupId, rumor.id, prepared.operationRef);
  try {
    const inserted = await appendMessage(groupId, optimistic);
    if (deps.onPrepared && !inserted && !await hasMessage(groupId, rumor.id, pubkey)) {
      return { status: 'unknown', rumorId: rumor.id };
    }
    await resolvePendingSignalsForSlot({ kind: 'group', groupId }, rumor.id, pubkey).catch(() => {});
    return { status: 'committed', rumorId: rumor.id };
  } catch (err) {
    console.error('[chat-store] Failed to persist sent message:', err);
    return { status: 'unknown', rumorId: rumor.id };
  }
}
