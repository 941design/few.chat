import type { ChatMessage } from '@/src/lib/marmot/chatPersistence';
import {
  formatThreadPreviewText,
  shouldReloadPreview,
  type PreviewReadKey,
  type ThreadPreviewStrings,
} from '@/src/lib/messageEdits/messageActionUi';

interface PreviewReaderPorts {
  loadMessages: (groupId: string) => Promise<{ messages: ChatMessage[] }>;
  messageRevision: (groupId: string) => number;
}

/**
 * Per-card preview loader. `run` is the body of the card's effect: it re-reads
 * the thread only when `shouldReloadPreview` says so and returns the effect
 * cleanup. A read that was cancelled or rejected before rendering is forgotten
 * so the next run redoes it.
 */
export function createPreviewReader({ loadMessages, messageRevision }: PreviewReaderPorts) {
  let last: { groupId: string; key: PreviewReadKey } | null = null;
  return {
    run(
      groupId: string,
      strings: ThreadPreviewStrings,
      ready: boolean,
      onText: (text: string | null) => void,
    ): () => void {
      // Revision captured BEFORE the read: a write landing mid-read triggers another one.
      const key: PreviewReadKey = { revision: messageRevision(groupId), strings, ready };
      if (!shouldReloadPreview(last?.groupId === groupId ? last.key : null, key)) return () => {};
      last = { groupId, key };
      let cancelled = false;
      let settled = false;
      loadMessages(groupId)
        .then(({ messages }) => {
          if (cancelled) return;
          settled = true;
          onText(formatThreadPreviewText(messages, strings));
        })
        .catch(() => {
          if (cancelled) return;
          settled = true;
          last = null;
          onText(null);
        });
      return () => {
        cancelled = true;
        // Runs on every dependency change, also skipped ones: only an
        // unfinished read (never rendered) is forgotten.
        if (!settled && last?.key === key) last = null;
      };
    },
  };
}
