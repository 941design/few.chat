/** The browser wiring of dmSendRecovery: the real store, relay publish and pending-send registry. */
import { appendMessage, loadMessages, type ChatMessage } from '@/src/lib/marmot/chatPersistence';
import { resolvePendingSignalsForSlot } from '@/src/lib/messageEdits/api';
import { connectNdk } from '@/src/lib/ndkClient';
import { publishPrebuiltRumor } from '@/src/lib/directMessages';
import { isAllowedDmSender } from '@/src/lib/walledGarden';
import { isBlockedPeer, loadBlockedPeers } from '@/src/lib/blockedPeers';
import { loadKnownPeers } from '@/src/lib/knownPeers';
import type { Group } from '@/src/types';
import { createLogger } from '@/src/lib/logger';
import { ownRowStatusOf, registerPendingOwnSend, setOwnRowStatus, updatePendingOwnSend } from '@/src/lib/pendingOwnSends';
import { recoverInterruptedDmSends, retryInterruptedDmSend, type DmRecoveryDeps } from '@/src/lib/dmSendRecovery';

const dmLogger = createLogger('dm');

/**
 * Stores an acknowledged own send, then applies a delete or edit made while it was
 * unacked: those signals wait for a stored row (AC-ORDER-1) and no echo of an own
 * send ever arrives to resolve them. Resolving is best effort; the row is stored
 * either way, and a throw means it was not.
 */
export async function persistOwnSend(threadId: string, peerPubkeyHex: string, msg: ChatMessage): Promise<void> {
  await appendMessage(threadId, msg);
  try {
    await resolvePendingSignalsForSlot({ kind: 'dm', peerPubkeyHex }, msg.id, msg.senderPubkey);
  } catch (err) {
    dmLogger.info('dm:own-send-resolve-failed', { id: msg.id.slice(0, 8), error: String(err) });
  }
}

/**
 * The allow-list a send may still target. With neither groups nor known peers loaded nothing can be judged, so
 * the answer is `unknown` (a record is kept then); a loaded list without the peer is final.
 */
export function browserPeerStatus(account: string, groups: ReadonlyArray<Pick<Group, 'memberPubkeys'>>) {
  return (peer: string): 'allowed' | 'blocked' | 'disallowed' | 'unknown' => {
    if (isBlockedPeer(peer, loadBlockedPeers())) return 'blocked';
    const known = loadKnownPeers();
    if (isAllowedDmSender(peer, groups, known, account)) return 'allowed';
    return groups.length === 0 ? 'unknown' : 'disallowed';
  };
}

export function browserDmRecoveryDeps(account: string, privateKeyHex: string, groups: ReadonlyArray<Pick<Group, 'memberPubkeys'>> = []): DmRecoveryDeps {
  return {
    account,
    isStored: async (threadId, id) => (await loadMessages(threadId, undefined, 'raw')).messages.some((m) => m.id === id),
    publish: async (rumor, peerPubkeyHex) => {
      const ndk = await connectNdk(privateKeyHex);
      await publishPrebuiltRumor({ ndk, privateKeyHex, peerPubkeyHex, rumor });
    },
    persist: persistOwnSend,
    statusOf: ownRowStatusOf,
    peerStatus: browserPeerStatus(account, groups),
    register: (owner, msg) => {
      registerPendingOwnSend(owner, msg);
      // A thread view that is already open picks the row up now.
      updatePendingOwnSend(owner, msg);
    },
    setStatus: setOwnRowStatus,
  };
}

export const recoverBrowserDmSends = (account: string, privateKeyHex: string, groups: ReadonlyArray<Pick<Group, 'memberPubkeys'>> = []) =>
  recoverInterruptedDmSends(browserDmRecoveryDeps(account, privateKeyHex, groups));

export const retryBrowserDmSend = (account: string, privateKeyHex: string, peerPubkeyHex: string, id: string, threadId: string) =>
  retryInterruptedDmSend(browserDmRecoveryDeps(account, privateKeyHex), peerPubkeyHex, id, threadId);
