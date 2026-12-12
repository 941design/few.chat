import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '@/src/types';
import { clearDirtyMarkIfUnchanged, readDirtyMark, readDirtyToken, writeDirtyMark } from '@/src/lib/backup/dirtyMark';
import {
  BACKUP_STATUS_PREFIX, getRelayBackupStatus, notifyBackupStatus, notifyRestoreGuardChanged,
  onRestoreGuardChanged, recordBackupAccepted, recordBackupPhase, resetBackupStatusMemory,
} from '@/src/lib/backup/status';

const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
const durable = new Map<string, string>();
let denyRead = false;
let denyWrite = false;

beforeEach(() => {
  durable.clear();
  denyRead = false;
  denyWrite = false;
  resetBackupStatusMemory();
  vi.stubGlobal('localStorage', {
    getItem(key: string) {
      if (denyRead) throw new Error('Storage unavailable');
      return durable.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (denyWrite) throw new Error('Quota exceeded');
      durable.set(key, value);
    },
    removeItem(key: string) {
      if (denyWrite) throw new Error('Storage unavailable');
      durable.delete(key);
    },
  });
});

afterEach(() => { resetBackupStatusMemory(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('session backup metadata when storage is unavailable', () => {
  it.each([true, false])('tracks dirty work, retry exhaustion and confirmation until session reset (reads blocked=%s)', blocked => {
    denyRead = blocked;
    denyWrite = true;
    writeDirtyMark(true, owner);
    writeDirtyMark(false, owner);
    const token = readDirtyToken(owner);
    expect(token).toBeTruthy();
    expect(readDirtyMark(owner)).toEqual({ immediate: true });
    expect(readDirtyMark(other)).toBeNull();
    recordBackupPhase(owner, 'retrying', token);
    expect(getRelayBackupStatus(owner).phase).toBe('retrying');
    recordBackupPhase(owner, 'exhausted', token);
    expect(getRelayBackupStatus(owner)).toEqual({ phase: 'exhausted', lastAcceptedAt: null });

    vi.spyOn(Date, 'now').mockReturnValue(1000);
    recordBackupAccepted(owner);
    clearDirtyMarkIfUnchanged(token);
    expect(getRelayBackupStatus(owner)).toEqual({ phase: 'idle', lastAcceptedAt: 1000 });
    expect(getRelayBackupStatus(other)).toEqual({ phase: 'idle', lastAcceptedAt: null });

    writeDirtyMark(false, owner);
    resetBackupStatusMemory();
    expect(readDirtyToken(owner)).toBeNull();
    expect(getRelayBackupStatus(owner)).toEqual({ phase: 'idle', lastAcceptedAt: null });
    expect(durable.size).toBe(0);
  });

  it('keeps the previous confirmation and protects a newer token from stale callbacks', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    recordBackupAccepted(owner);
    writeDirtyMark(true, owner);
    const first = readDirtyToken(owner);
    denyWrite = true;
    writeDirtyMark(false, owner);
    const second = readDirtyToken(owner);
    expect(second).not.toBe(first);
    clearDirtyMarkIfUnchanged(first);
    recordBackupPhase(owner, 'exhausted', first);
    expect(getRelayBackupStatus(owner)).toEqual({ phase: 'pending', lastAcceptedAt: 1234 });
    recordBackupPhase(owner, 'exhausted', second);
    denyRead = true;
    expect(getRelayBackupStatus(owner)).toEqual({ phase: 'exhausted', lastAcceptedAt: 1234 });
    denyRead = false;
    durable.set(STORAGE_KEYS.backupDirty, 'immediate:newer:' + owner);
    clearDirtyMarkIfUnchanged(second);
    expect(readDirtyToken(owner)).toBe('immediate:newer:' + owner);
    expect(getRelayBackupStatus(owner).phase).toBe('pending');
  });

  it.each([owner, other])('clears only a covered predecessor after a denied write (persisted owner %s)', persistedOwner => {
    writeDirtyMark(true, persistedOwner);
    denyWrite = true;
    writeDirtyMark(false, owner);
    const latest = readDirtyToken(owner);
    clearDirtyMarkIfUnchanged(latest);
    expect(readDirtyMark(owner)).toBeNull();
    if (persistedOwner === other) expect(readDirtyMark(other)).toEqual({ immediate: true });
  });

  it('does not resurrect a confirmed token when removal is temporarily denied', () => {
    writeDirtyMark(true, owner);
    const token = readDirtyToken(owner);
    denyWrite = true;
    clearDirtyMarkIfUnchanged(token);
    expect(readDirtyMark(owner)).toBeNull();
    durable.set(STORAGE_KEYS.backupDirty, 'debounced:sibling:' + owner);
    expect(readDirtyToken(owner)).toBe('debounced:sibling:' + owner);
  });

  it('keeps persisted information when the in-memory fallback is reset', () => {
    vi.spyOn(Date, 'now').mockReturnValue(4321);
    recordBackupAccepted(owner);
    resetBackupStatusMemory();
    expect(getRelayBackupStatus(owner).lastAcceptedAt).toBe(4321);
    expect(durable.get(BACKUP_STATUS_PREFIX + owner + ':accepted')).toBe('4321');
  });

  it('notifies only the prior owner on explicit restore-guard changes', () => {
    const listener = vi.fn();
    const off = onRestoreGuardChanged(listener);
    notifyBackupStatus();
    expect(listener).not.toHaveBeenCalled();
    notifyRestoreGuardChanged(owner);
    expect(listener).toHaveBeenCalledExactlyOnceWith(owner);
    off();
    notifyRestoreGuardChanged(other);
    expect(listener).toHaveBeenCalledOnce();
  });
});
