/**
 * Recovery of own text DMs that were interrupted before their relay ack (see
 * dmInterruptedSend). At session start every recorded send that is not stored yet is shown
 * again as a pending own send and republished with the SAME rumor id (fresh gift wrap; the
 * recipient dedupes by rumor id), then stored once and its record cleared. A republish that
 * fails keeps the row, as failed, and the record, so the user can retry (here or after the
 * next reload). Dependencies are injectable so the logic runs without a browser.
 */
import type { ChatMessage } from '@/src/lib/marmot/chatPersistence';
import type { UnsignedRumor } from '@/src/lib/directMessages';
import type { OwnRowViewStatus } from '@/src/lib/pendingOwnSends';
import { forgetDmSend, getDmSend, hasDmSend, listDmSends, type DmSendRecord } from '@/src/lib/dmInterruptedSend';

export type DmRecoveryDeps = {
  account: string;
  isStored(threadId: string, id: string): Promise<boolean>;
  publish(rumor: UnsignedRumor, peerPubkeyHex: string): Promise<void>;
  /** Stores the acknowledged row and applies edits/deletes buffered for it. */
  persist(threadId: string, peerPubkeyHex: string, msg: ChatMessage): Promise<void>;
  /** The status of a pending send known in this document (sending or failed), undefined when none. */
  statusOf(account: string, id: string): 'sending' | 'failed' | 'confirmed' | undefined;
  /**
   * Whether the peer may be sent to: `unknown` when the allow-list is not loaded yet (the record is
   * then kept and skipped, never forgotten).
   */
  peerStatus(peerPubkeyHex: string): 'allowed' | 'blocked' | 'disallowed' | 'unknown';
  register(account: string, msg: ChatMessage): void;
  setStatus(account: string, threadId: string, id: string, status: OwnRowViewStatus): void;
};

const toRow = ({ threadId, rumor }: DmSendRecord): ChatMessage => ({
  id: rumor.id,
  content: textOf(rumor.content),
  senderPubkey: rumor.pubkey,
  groupId: threadId,
  createdAt: rumor.created_at * 1000,
});

/** The displayed text of a text-message rumor (its content is the JSON payload). */
function textOf(content: string): string {
  try {
    const payload = JSON.parse(content);
    if (payload?.type === 'text' && typeof payload.text === 'string') return payload.text;
  } catch {
    // A bare-text rumor is shown as is.
  }
  return content;
}

/** The record is gone: the row is confirmed when it is stored (another tab did it), else forgotten. */
async function settleWithoutRecord(deps: DmRecoveryDeps, threadId: string, id: string): Promise<void> {
  const stored = await deps.isStored(threadId, id).catch(() => false);
  deps.setStatus(deps.account, threadId, id, stored ? 'confirmed' : 'forgotten');
}

async function deliver(deps: DmRecoveryDeps, record: DmSendRecord): Promise<void> {
  const { account } = deps;
  const { rumor, peerPubkeyHex, threadId } = record;
  const msg = toRow(record);
  try {
    await deps.publish(rumor, peerPubkeyHex);
    // The record is gone when the thread was wiped meanwhile (block, purge, reset) or another
    // tab stored the message: storing it here would resurrect a wiped thread.
    if (!hasDmSend(account, peerPubkeyHex, rumor.id)) {
      await settleWithoutRecord(deps, threadId, rumor.id);
      return;
    }
    await deps.persist(threadId, peerPubkeyHex, msg);
  } catch {
    if (!hasDmSend(account, peerPubkeyHex, rumor.id)) {
      // No record left to retry from (another tab settled it, the thread was wiped): never an unretryable failed row.
      await settleWithoutRecord(deps, threadId, rumor.id);
      return;
    }
    // Kept as failed with its record: retry here, or republished again after the next reload.
    deps.setStatus(account, threadId, rumor.id, 'failed');
    return;
  }
  forgetDmSend(account, peerPubkeyHex, rumor.id);
  deps.setStatus(account, threadId, rumor.id, 'confirmed');
}

/** Republishes every interrupted send of the account that is not stored yet. Never throws. */
export async function recoverInterruptedDmSends(deps: DmRecoveryDeps): Promise<void> {
  const pending: DmSendRecord[] = [];
  for (const record of listDmSends(deps.account)) {
    // Sending right now (live send, another recovery pass) or already failed in this document.
    if (deps.statusOf(deps.account, record.rumor.id) !== undefined) continue;
    // Blocked or no longer an allowed peer: its thread is wiped, so must be its unsent messages.
    const peer = deps.peerStatus(record.peerPubkeyHex);
    if (peer === 'unknown') continue;
    if (peer !== 'allowed') {
      forgetDmSend(deps.account, record.peerPubkeyHex, record.rumor.id);
      continue;
    }
    let stored = false;
    try {
      stored = await deps.isStored(record.threadId, record.rumor.id);
    } catch {
      // Unreadable storage: resend rather than risk losing the message; storing is insert-if-absent.
    }
    if (stored) {
      forgetDmSend(deps.account, record.peerPubkeyHex, record.rumor.id);
      continue;
    }
    // Another pass may have claimed it while storage was read.
    if (deps.statusOf(deps.account, record.rumor.id) !== undefined) continue;
    deps.register(deps.account, toRow(record));
    pending.push(record);
  }
  await Promise.allSettled(pending.map((record) => deliver(deps, record)));
}

/**
 * Retries a failed recovered send. Throws when it fails again (the row stays failed). A send whose record is
 * gone (settled by another tab, thread wiped) is settled instead, not retried. A retry while one is running is ignored.
 */
export async function retryInterruptedDmSend(deps: DmRecoveryDeps, peerPubkeyHex: string, id: string, threadId: string): Promise<void> {
  if (deps.statusOf(deps.account, id) === 'sending') return;
  const record = getDmSend(deps.account, peerPubkeyHex, id);
  if (!record) {
    await settleWithoutRecord(deps, threadId, id);
    return;
  }
  deps.setStatus(deps.account, record.threadId, id, 'sending');
  const { rumor } = record;
  try {
    await deps.publish(rumor, peerPubkeyHex);
    if (!hasDmSend(deps.account, peerPubkeyHex, id)) {
      await settleWithoutRecord(deps, record.threadId, id);
      return;
    }
    await deps.persist(record.threadId, peerPubkeyHex, toRow(record));
  } catch (err) {
    if (hasDmSend(deps.account, peerPubkeyHex, id)) deps.setStatus(deps.account, record.threadId, id, 'failed');
    else await settleWithoutRecord(deps, record.threadId, id);
    throw err;
  }
  forgetDmSend(deps.account, peerPubkeyHex, id);
  deps.setStatus(deps.account, record.threadId, id, 'confirmed');
}
