/**
 * dirtyMark.ts — the persisted "a backup is owed" flag.
 *
 * BackupContext keeps an unsent dirty mark here (localStorage
 * `few-backup-dirty`) so a reload between "state changed" and "backup
 * published" does not silently drop the change. The value is
 * `<immediate|debounced>:<random token>[:<owner pubkey>]`. It contains no backup
 * data. The token is fresh on every write so that a publish can clear the mark
 * by compare-and-clear: the key is shared by every open tab, and a tab whose
 * publish succeeded must not erase a mark another tab wrote meanwhile. The
 * only thing the flag influences is WHEN the already-allowed, self-encrypted
 * relay backup is published.
 *
 * Every access is wrapped: localStorage can be missing (SSR / Node) or throw
 * (private mode, blocked site data), and the flag is a best-effort safety net,
 * never a reason to fail a mark or a publish.
 */

import { STORAGE_KEYS } from '@/src/types';
import { clearBackupDirtyToken, readBackupLocalState, writeBackupLocalState } from './localState';

export type DirtyMark = { immediate: boolean };

const IMMEDIATE = 'immediate';
const DEBOUNCED = 'debounced';

let tokenCounter = 0;

function freshToken(): string {
  tokenCounter += 1;
  return `${Date.now().toString(36)}${tokenCounter.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** The raw stored value (the compare-and-clear token), or null. */
export function readDirtyToken(owner?: string): string | null {
  const raw = readBackupLocalState(STORAGE_KEYS.backupDirty);
  const markedOwner = raw?.split(':')[2];
  return owner && markedOwner && markedOwner !== owner ? null : raw;
}

/** The persisted mark, or null when none is stored (or storage is unreadable). */
export function readDirtyMark(owner?: string): DirtyMark | null {
  const raw = readDirtyToken(owner);
  if (raw === null) return null;
  return { immediate: raw.startsWith(IMMEDIATE) };
}

/** Persist a mark with a fresh token. An already stored 'immediate' is never downgraded. */
export function writeDirtyMark(immediate: boolean, owner?: string): void {
  const already = readDirtyMark(owner)?.immediate;
  writeBackupLocalState(
    STORAGE_KEYS.backupDirty,
    `${immediate || already ? IMMEDIATE : DEBOUNCED}:${freshToken()}${owner ? ':' + owner : ''}`,
  );
}

/**
 * Hand a mark attributed to `from` over to `to` (an identity replace: the local
 * state the mark covers now belongs to the incoming identity). Marks of any
 * other owner, and untagged ones, are left alone. Returns whether one moved.
 */
export function retagDirtyMark(from: string, to: string): boolean {
  const raw = readBackupLocalState(STORAGE_KEYS.backupDirty);
  const [kind, token, owner] = raw?.split(':') ?? [];
  if (!kind || !token || owner !== from) return false;
  writeBackupLocalState(STORAGE_KEYS.backupDirty, `${kind}:${token}:${to}`);
  return true;
}

/** Unconditionally remove the mark (account wipe). */
export function clearDirtyMark(): void {
  writeBackupLocalState(STORAGE_KEYS.backupDirty, null);
}

/**
 * Remove the mark only if it is still exactly `token` (the value read when the
 * publish began). A mark written since — by this tab or another — survives.
 */
export function clearDirtyMarkIfUnchanged(token: string | null): void {
  if (token !== null) clearBackupDirtyToken(token);
}
