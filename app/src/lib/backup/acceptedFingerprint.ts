/**
 * acceptedFingerprint.ts — what the last relay-accepted backup contained.
 *
 * Page-hide is the catch-all trigger for backup-relevant state whose writers do
 * not call markBackupDirty (settings, the relay list). It must publish only when
 * the payload or its target relays differ from the last accepted publish,
 * otherwise every tab switch would invent a change. We keep a hash of payload +
 * sorted relay list (never the payload itself), per account, next to the other
 * backup status keys so a wipe clears it with them.
 */

import { BACKUP_STATUS_PREFIX } from './status';
import { readBackupLocalState, writeBackupLocalState } from './localState';
import type { BackupPayload } from './relayBackup';

const key = (owner: string) => `${BACKUP_STATUS_PREFIX}${owner}:fingerprint`;

/**
 * Two 32-bit FNV-style hashes plus the length over the stable payload (no
 * volatile `createdAt`) and the sorted relay list it is published to: a changed
 * relay list owes a backup to the new relays even when the payload is unchanged.
 * Not cryptographic; it only detects change.
 */
export function payloadFingerprint(payload: BackupPayload, relays: readonly string[]): string {
  const { createdAt: _createdAt, ...stable } = payload;
  const text = JSON.stringify([stable, [...relays].sort()]);
  let h1 = 0x811c9dc5, h2 = 0xcbf29ce4;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000197) >>> 0;
  }
  return [h1.toString(36), h2.toString(36), text.length.toString(36)].join('.');
}

export function recordAcceptedFingerprint(owner: string, fingerprint: string): void {
  writeBackupLocalState(key(owner), fingerprint);
}

export function readAcceptedFingerprint(owner: string): string | null {
  return readBackupLocalState(key(owner));
}
