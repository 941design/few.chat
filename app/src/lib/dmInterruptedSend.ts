/**
 * Durable record of an own text DM from the click until its relay ack.
 *
 * An own DM is stored only after a relay acknowledges it (ContactChat.persistOwnSend), so a
 * reload or closed tab inside that window used to lose it. The record is written
 * SYNCHRONOUSLY before the send starts (the tab can close right after the click), holds the
 * full unsigned rumor so a republish carries the SAME rumor id (the recipient dedupes by it),
 * and is cleared once the message is stored, or once the user got the text back in the
 * composer. Sibling of the group marker (marmot/send/interruptedText). Device-local only.
 */
import type { UnsignedRumor } from '@/src/lib/directMessages';
import { fencedSetItem } from '@/src/lib/deviceWipeLock';

export const DM_SEND_PREFIX = 'few:dm-send:';
const prefix = (account: string, peer: string) => `${DM_SEND_PREFIX}${account.toLowerCase()}:${peer.toLowerCase()}:`;

export type DmSendRecord = { account: string; peerPubkeyHex: string; threadId: string; rumor: UnsignedRumor; createdAt: number };

/** One key per message: overlapping sends never overwrite each other's record. */
export function rememberDmSend(account: string, peerPubkeyHex: string, threadId: string, rumor: UnsignedRumor): boolean {
  try {
    return fencedSetItem(prefix(account, peerPubkeyHex) + rumor.id, JSON.stringify({ threadId, rumor, createdAt: rumor.created_at }));
  } catch {
    // Storage full or denied: the send itself still proceeds, it just is not recoverable.
    return false;
  }
}

export function forgetDmSend(account: string, peerPubkeyHex: string, id: string): void {
  try {
    localStorage.removeItem(prefix(account, peerPubkeyHex) + id);
  } catch {
    // A record that cannot be removed is recognised as stored on the next recovery and dropped then.
  }
}

export function hasDmSend(account: string, peerPubkeyHex: string, id: string): boolean {
  try {
    return localStorage.getItem(prefix(account, peerPubkeyHex) + id) !== null;
  } catch {
    return false;
  }
}

function keysStarting(start: (key: string) => boolean): string[] {
  const out: string[] = [];
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(DM_SEND_PREFIX) && start(key)) out.push(key);
    }
  } catch {
    // No storage: nothing recorded.
  }
  return out;
}

function parse(account: string, peerPubkeyHex: string, id: string, raw: string | null): DmSendRecord | null {
  try {
    const value = JSON.parse(raw ?? 'null');
    const rumor = value?.rumor;
    if (
      typeof value?.threadId !== 'string' || !rumor || rumor.id !== id || typeof rumor.content !== 'string' ||
      typeof rumor.pubkey !== 'string' || typeof rumor.kind !== 'number' || !Array.isArray(rumor.tags) ||
      !Number.isSafeInteger(rumor.created_at)
    ) return null;
    // A record must be this account's own message to the peer named in its key.
    if (rumor.pubkey.toLowerCase() !== account.toLowerCase()) return null;
    const addressed = rumor.tags.find((t: unknown) => Array.isArray(t) && t[0] === 'p')?.[1];
    if (typeof addressed !== 'string' || addressed.toLowerCase() !== peerPubkeyHex.toLowerCase()) return null;
    return { account, peerPubkeyHex, threadId: value.threadId, rumor, createdAt: rumor.created_at };
  } catch {
    // A malformed record must not block recovery of the others.
    return null;
  }
}

/** The account's recorded sends, oldest first. */
export function listDmSends(account: string): DmSendRecord[] {
  const start = `${DM_SEND_PREFIX}${account.toLowerCase()}:`;
  const records: DmSendRecord[] = [];
  for (const key of keysStarting((k) => k.startsWith(start))) {
    const [peer, id] = key.slice(start.length).split(':');
    if (!peer || !id) continue;
    const record = parse(account.toLowerCase(), peer, id, localStorage.getItem(key));
    if (record) records.push(record);
  }
  return records.sort((a, b) => a.createdAt - b.createdAt);
}

export function getDmSend(account: string, peerPubkeyHex: string, id: string): DmSendRecord | null {
  try {
    return parse(account.toLowerCase(), peerPubkeyHex.toLowerCase(), id, localStorage.getItem(prefix(account, peerPubkeyHex) + id));
  } catch {
    return null;
  }
}

/** Drops every account's records of one peer (the thread is wiped: block, stranger purge). */
export function forgetDmSendsForPeer(peerPubkeyHex: string): void {
  const peer = peerPubkeyHex.toLowerCase();
  for (const key of keysStarting((k) => k.slice(DM_SEND_PREFIX.length).split(':')[1] === peer)) {
    try { localStorage.removeItem(key); } catch { /* best effort */ }
  }
}
