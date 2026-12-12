import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRestorePending } from '@/src/lib/backup/relayBackup';
import { STORAGE_KEYS } from '@/src/types';
import { writeDirtyMark } from '@/src/lib/backup/dirtyMark';
import { BACKUP_STATUS_PREFIX, getRelayBackupStatus, recordBackupPhase, subscribeBackupStatus } from '@/src/lib/backup/status';
import { resetBackupSuspensionForTests, suspendBackups } from '@/src/lib/backup/suspension';
import { activateBackupScheduler, createAccountBackupScheduler, markBackupDirty, publishScheduledBackup, retryRelayBackup } from '@/src/context/BackupContext';

const { publish, lookup } = vi.hoisted(() => ({ publish: vi.fn(), lookup: vi.fn() }));
vi.mock('@/src/lib/backup/relayBackup', async importOriginal => ({
  ...await importOriginal<typeof import('@/src/lib/backup/relayBackup')>(), publishBackup: publish, lookupBackup: lookup,
}));
vi.mock('@/src/lib/ndkClient', () => ({ connectNdk: async () => ({}) }));
vi.mock('@/src/lib/marmot/signerAdapter', () => ({ createPrivateKeySigner: () => ({}) }));
vi.mock('@/src/context/NostrIdentityContext', () => ({ useNostrIdentity: () => ({}) }));

const values = new Map<string, string>();
const owner = 'aa'.repeat(32);
const other = 'bb'.repeat(32);
let deactivate: () => void;
function start() {
  const scheduler = createAccountBackupScheduler('test-key', owner);
  const stop = activateBackupScheduler(scheduler, owner);
  deactivate = () => { stop(); scheduler.dispose(); };
}
const status = () => getRelayBackupStatus(owner);
beforeEach(async () => {
  await import('@/src/lib/marmot/signerAdapter');
  await import('@/src/lib/ndkClient');
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01'));
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal('window', new EventTarget());
  values.clear();
  resetBackupSuspensionForTests();
  publish.mockReset().mockResolvedValue({ ok: false });
  lookup.mockReset();
  start();
});
afterEach(() => { deactivate(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('local account relay backup status', () => {
  it('keeps exhausted work through scheduler restart and records only acceptance on a guarded manual retry', async () => {
    markBackupDirty(true);
    await vi.waitFor(() => expect(status().phase).toBe('retrying'));
    expect(status()).toEqual({ phase: 'retrying', lastAcceptedAt: null });
    await vi.runAllTimersAsync();
    expect(status()).toEqual({ phase: 'exhausted', lastAcceptedAt: null });
    deactivate();
    start();
    expect(vi.getTimerCount()).toBe(0);
    expect(getRelayBackupStatus(other)).toEqual({ phase: 'idle', lastAcceptedAt: null });
    const attempts = publish.mock.calls.length;
    retryRelayBackup(other);
    expect(publish).toHaveBeenCalledTimes(attempts);
    publish.mockResolvedValue({ ok: true });
    retryRelayBackup(owner);
    retryRelayBackup(owner);
    await vi.advanceTimersByTimeAsync(1);
    expect(publish).toHaveBeenCalledTimes(attempts + 1);
    expect(status()).toEqual({ phase: 'idle', lastAcceptedAt: expect.any(Number) });
  });

  it('allows a new lookup after exhausted unreachable checks and pauses if the protected backup is found', async () => {
    values.set(STORAGE_KEYS.backupRestorePending, owner);
    lookup.mockResolvedValue({ status: 'unreachable' });
    markBackupDirty(true);
    await vi.runAllTimersAsync();
    expect(status().phase).toBe('exhausted');
    lookup.mockResolvedValue({ status: 'found', payload: {} });
    retryRelayBackup(owner);
    await vi.advanceTimersByTimeAsync(1);
    expect(status()).toEqual({ phase: 'paused', lastAcceptedAt: null });
    expect(publish).not.toHaveBeenCalled();
    retryRelayBackup(owner);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['external signer', 'replacement', 'suspension', 'wipe intent', 'A to B to A'])('ignores a late acknowledgement after %s', async change => {
    let finish!: (value: { ok: boolean }) => void;
    publish.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    writeDirtyMark(true, owner);
    const done = publishScheduledBackup('test-key', owner);
    await vi.advanceTimersByTimeAsync(1);
    expect(publish).toHaveBeenCalledOnce();
    if (change === 'external signer') values.set(STORAGE_KEYS.signerMode, 'nip07');
    if (change === 'replacement') values.set(STORAGE_KEYS.nostrIdentity, JSON.stringify({ pubkeyHex: other }));
    if (change === 'suspension') suspendBackups();
    if (change === 'A to B to A') {
      deactivate();
      const different = createAccountBackupScheduler('other-key', other);
      activateBackupScheduler(different, other)();
      different.dispose();
      start();
    }
    if (change === 'wipe intent') values.set('lp_deviceWipe_v1', '{}');
    finish({ ok: true });
    await done;
    expect(status()).toEqual({ phase: 'pending', lastAcceptedAt: null });
  });

  it('observes a sibling dirty mark without starting a second publisher and keeps its mark after a late success', async () => {
    let finish!: (value: { ok: boolean }) => void;
    publish.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue({ ok: true });
    const notified = vi.fn();
    const unsubscribe = subscribeBackupStatus(notified);
    const storageEvent = () => window.dispatchEvent(Object.assign(new Event('storage'), { key: STORAGE_KEYS.backupDirty }));
    markBackupDirty(true);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    writeDirtyMark(true, owner);
    storageEvent();
    finish({ ok: true });
    await vi.advanceTimersByTimeAsync(1);
    expect(status()).toEqual({ phase: 'pending', lastAcceptedAt: expect.any(Number) });
    await vi.runAllTimersAsync();
    expect(publish).toHaveBeenCalledOnce();
    expect(notified).toHaveBeenCalled();
    unsubscribe();
  });

  it('preserves a foreign token already present when an eligible local attempt begins', async () => {
    writeDirtyMark(true, other);
    publish.mockResolvedValue({ ok: true });
    await publishScheduledBackup('test-key', owner);
    expect(getRelayBackupStatus(other)).toEqual({ phase: 'pending', lastAcceptedAt: null });
    expect(status()).toEqual({ phase: 'idle', lastAcceptedAt: expect.any(Number) });
  });

  it.each(['same tab', 'other tab'])('resumes pending work when the restore decision is released in the %s', async origin => {
    values.set(STORAGE_KEYS.backupRestorePending, owner);
    lookup.mockResolvedValue({ status: 'found' });
    markBackupDirty(true);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(1);
    expect(status().phase).toBe('paused');
    publish.mockResolvedValue({ ok: true });
    if (origin === 'same tab') clearRestorePending(owner);
    else {
      values.delete(STORAGE_KEYS.backupRestorePending);
      window.dispatchEvent(Object.assign(new Event('storage'), { key: STORAGE_KEYS.backupRestorePending, oldValue: owner }));
    }
    await vi.runAllTimersAsync();
    expect(publish).toHaveBeenCalledOnce();
    expect(status()).toEqual({ phase: 'idle', lastAcceptedAt: expect.any(Number) });
  });

  it.each(['identity removed', 'reset generation changed'])('fences a formerly bound local key before network access after %s', async cause => {
    deactivate();
    values.set(STORAGE_KEYS.nostrIdentity, JSON.stringify({ pubkeyHex: owner }));
    start();
    if (cause === 'identity removed') values.delete(STORAGE_KEYS.nostrIdentity);
    else values.set('lp_deviceResetGeneration_v1', 'new-generation');
    await publishScheduledBackup('test-key', owner);
    expect(publish).not.toHaveBeenCalled();
    expect(status().lastAcceptedAt).toBeNull();
  });

  it('leaves a newer token pending when an older attempt fails', async () => {
    let finish!: (value: { ok: boolean }) => void;
    publish.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    markBackupDirty(true);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
    writeDirtyMark(true, owner);
    finish({ ok: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(status().phase).toBe('pending');
  });

  it('does not expose malformed dates or retries from a previous dirty token', () => {
    values.set(BACKUP_STATUS_PREFIX + owner + ':accepted', String(9e15));
    writeDirtyMark(true, owner);
    recordBackupPhase(owner, 'exhausted');
    writeDirtyMark(false, owner);
    expect(status()).toEqual({ phase: 'pending', lastAcceptedAt: null });
  });
});
