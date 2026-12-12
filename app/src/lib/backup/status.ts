import { STORAGE_KEYS } from '@/src/types';
import { readDirtyToken } from './dirtyMark';
import { readBackupLocalState, resetBackupLocalState, writeBackupLocalState } from './localState';

export const BACKUP_STATUS_PREFIX = 'few:relay-backup-status:';
export type BackupPhase = 'idle' | 'pending' | 'retrying' | 'exhausted' | 'paused';
export type RelayBackupStatus = { phase: BackupPhase; lastAcceptedAt: number | null };
const listeners = new Set<() => void>();

const restoreListeners = new Set<(previousOwner: string | null) => void>();

export function onRestoreGuardChanged(listener: (previousOwner: string | null) => void): () => void {
  restoreListeners.add(listener);
  return () => { restoreListeners.delete(listener); };
}

export function notifyRestoreGuardChanged(previousOwner: string | null): void {
  for (const listener of restoreListeners) listener(previousOwner);
  notifyBackupStatus();
}

export function resetBackupStatusMemory(): void {
  resetBackupLocalState();
  notifyBackupStatus();
}

export function notifyBackupStatus(): void {
  for (const listener of listeners) listener();
}

export function subscribeBackupStatus(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = ({ key }: StorageEvent) => {
    if (key === null || key === STORAGE_KEYS.backupDirty || key === STORAGE_KEYS.backupRestorePending ||
        key.startsWith(BACKUP_STATUS_PREFIX)) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => { listeners.delete(listener); window.removeEventListener('storage', onStorage); };
}

// Separate keys so a sibling tab recording a retry can never overwrite an acknowledgement.
export function recordBackupAccepted(owner: string): void {
  writeBackupLocalState(BACKUP_STATUS_PREFIX + owner + ':accepted', String(Date.now()));
  notifyBackupStatus();
}

export function recordBackupPhase(owner: string, phase: 'pending' | 'retrying' | 'exhausted', expectedToken?: string | null): void {
  const token = readDirtyToken(owner);
  if (!token || (expectedToken !== undefined && token !== expectedToken)) return;
  writeBackupLocalState(BACKUP_STATUS_PREFIX + owner, JSON.stringify({ token, phase }));
  notifyBackupStatus();
}

export function getRelayBackupStatus(owner: string | null): RelayBackupStatus {
  if (!owner) return { phase: 'idle', lastAcceptedAt: null };
  const time = Number(readBackupLocalState(BACKUP_STATUS_PREFIX + owner + ':accepted'));
  const lastAcceptedAt = Number.isSafeInteger(time) && time > 0 && time <= 8.64e15 ? time : null;
  let phase: BackupPhase = 'idle';
  const token = readDirtyToken(owner);
  if (token) {
    phase = 'pending';
    try {
      const row = JSON.parse(readBackupLocalState(BACKUP_STATUS_PREFIX + owner) ?? 'null');
      if (row?.token === token && (row.phase === 'retrying' || row.phase === 'exhausted')) phase = row.phase;
    } catch { /* Keep the pending mark visible even with corrupt progress metadata. */ }
  }
  if (readBackupLocalState(STORAGE_KEYS.backupRestorePending) === owner && phase !== 'exhausted' && phase !== 'retrying') phase = 'paused';
  return { phase, lastAcceptedAt };
}
