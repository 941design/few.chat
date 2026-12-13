/**
 * publishScheduledBackup — the BackupProvider's scheduled publish attempt
 * (epic: backup-restore-reliability, AC-BRR-8 and AC-BRR-12). It must report a
 * backup that was not published as a failure so BackupScheduler retries it, and
 * must never overwrite a relay backup the user has not yet restored or skipped.
 */
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

const connectNdk = vi.fn();
const publishBackup = vi.fn();
const lookupBackup = vi.fn();
let pendingFor: string | null = null;

vi.mock('@/src/lib/ndkClient', () => ({ connectNdk: () => connectNdk() }));
vi.mock('@/src/lib/marmot/signerAdapter', () => ({ createPrivateKeySigner: () => ({ signer: true }) }));
vi.mock('@/src/lib/backup/relayBackup', () => ({
  BackupScheduler: class {},
  publishBackup: (...args: unknown[]) => publishBackup(...args),
  lookupBackup: (...args: unknown[]) => lookupBackup(...args),
  isRestorePending: (pk: string) => pendingFor === pk,
  collectBackupPayload: async () => ({ version: 1, createdAt: 1, settings: null, userProfile: { nickname: 'n', avatar: null } }),
  getBackupRelays: () => ['wss://r'],
  settleRestoreGuard: (lookup: { status: string }) => {
    if (lookup.status === 'none') pendingFor = null;
  },
}));
vi.mock('@/src/context/NostrIdentityContext', () => ({ useNostrIdentity: () => ({}) }));

import {
  publishScheduledBackup,
  markBackupDirty,
  activateBackupScheduler,
} from '@/src/context/BackupContext';
import { resetBackupStatusMemory } from '@/src/lib/backup/status';
import { bindBackupIdentity } from '@/src/lib/backup/suspension';
import type { BackupScheduler } from '@/src/lib/backup/relayBackup';

beforeEach(() => {
  // As BackupProvider does: the attempt's identity is the active scheduler's.
  resetBackupStatusMemory();
  bindBackupIdentity('bb');
  connectNdk.mockReset();
  publishBackup.mockReset();
  lookupBackup.mockReset();
  pendingFor = null;
  connectNdk.mockResolvedValue({ ndk: true });
  publishBackup.mockResolvedValue({ ok: true });
});

describe('publishScheduledBackup', () => {
  it('reports success when the backup was published', async () => {
    expect(await publishScheduledBackup('aa', 'bb')).toBe(true);
    expect(lookupBackup).not.toHaveBeenCalled();
  });

  it('reports failure when every relay refused the backup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    publishBackup.mockResolvedValue({ ok: false, error: 'Not enough relays received the event' });
    expect(await publishScheduledBackup('aa', 'bb')).toBe(false);
    warn.mockRestore();
  });

  it('reports failure when the relays cannot be connected', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    connectNdk.mockRejectedValue(new Error('connect timeout'));
    expect(await publishScheduledBackup('aa', 'bb')).toBe(false);
    expect(publishBackup).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('publishScheduledBackup — restore decision pending (AC-BRR-12)', () => {
  it('never overwrites a backup that may still be restored', async () => {
    pendingFor = 'bb';
    lookupBackup.mockResolvedValue({ status: 'found', payload: {} });

    expect(await publishScheduledBackup('aa', 'bb')).toBe(true);
    expect(publishBackup).not.toHaveBeenCalled();
  });

  it('retries later when relays cannot confirm whether a backup exists', async () => {
    pendingFor = 'bb';
    lookupBackup.mockResolvedValue({ status: 'unreachable' });

    expect(await publishScheduledBackup('aa', 'bb')).toBe(false);
    expect(publishBackup).not.toHaveBeenCalled();
  });

  it('publishes once the lookup shows there is no backup to protect', async () => {
    pendingFor = 'bb';
    lookupBackup.mockResolvedValue({ status: 'none' });

    expect(await publishScheduledBackup('aa', 'bb')).toBe(true);
    expect(publishBackup).toHaveBeenCalledTimes(1);
    expect(pendingFor).toBeNull();
  });

  it('does not consult the guard of another identity', async () => {
    pendingFor = 'someone-else';
    expect(await publishScheduledBackup('aa', 'bb')).toBe(true);
    expect(lookupBackup).not.toHaveBeenCalled();
    expect(publishBackup).toHaveBeenCalledTimes(1);
  });
});

describe('markBackupDirty — changes are never dropped for want of a scheduler', () => {
  const fakeScheduler = () => ({ markDirty: vi.fn() });

  it('replays a change marked before any scheduler exists', () => {
    markBackupDirty();
    markBackupDirty(true);
    const scheduler = fakeScheduler();
    const deactivate = activateBackupScheduler(scheduler as unknown as BackupScheduler, 'bb');

    expect(scheduler.markDirty).toHaveBeenCalledTimes(1);
    expect(scheduler.markDirty).toHaveBeenCalledWith(true);
    deactivate();
  });

  it('forwards directly to the active scheduler and queues again once it is gone', () => {
    const first = fakeScheduler();
    const deactivate = activateBackupScheduler(first as unknown as BackupScheduler, 'bb');
    markBackupDirty(false);
    expect(first.markDirty).toHaveBeenCalledWith(false);

    deactivate();
    markBackupDirty();
    const second = fakeScheduler();
    activateBackupScheduler(second as unknown as BackupScheduler, 'bb')();
    expect(second.markDirty).toHaveBeenCalledWith(false);
    expect(first.markDirty).toHaveBeenCalledTimes(1);
  });

  it('replays an unacknowledged change after the scheduler is replaced', () => {
    markBackupDirty(true);
    const a = fakeScheduler();
    activateBackupScheduler(a as unknown as BackupScheduler, 'bb')();
    const b = fakeScheduler();
    activateBackupScheduler(b as unknown as BackupScheduler, 'bb')();
    expect(a.markDirty).toHaveBeenCalledTimes(1);
    expect(b.markDirty).toHaveBeenCalledOnce();
  });
});

describe('accepted fingerprint recording', () => {
  const key = 'few:relay-backup-status:bb:fingerprint';
  const stored = () => localStorage.getItem(key);
  beforeEach(() => {
    const mem = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('persists the fingerprint of a successful publish, so an unchanged hide marks nothing', async () => {
    const { payloadFingerprint } = await import('@/src/lib/backup/acceptedFingerprint');
    const fp = payloadFingerprint({ version: 1, createdAt: 9, settings: null, userProfile: { nickname: 'n', avatar: null } }, ['wss://r']);
    publishBackup.mockResolvedValue({ ok: true, fingerprint: fp });
    expect(await publishScheduledBackup('aa', 'bb')).toBe(true);
    expect(stored()).toBe(fp);
    const { flushOnPageHide } = await import('@/src/context/BackupContext');
    await flushOnPageHide('bb');
    expect(localStorage.getItem('few-backup-dirty')).toBeNull();
  });

  it.each([
    ['refused', { ok: false, error: 'no relay' }],
    ['skipped', { ok: false, skipped: true, fingerprint: 'x' }],
  ])('records nothing for a %s attempt', async (_n, result) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    publishBackup.mockResolvedValue(result);
    await publishScheduledBackup('aa', 'bb');
    expect(stored()).toBeNull();
  });

  it('records nothing for a stale attempt', async () => {
    publishBackup.mockImplementation(async () => { bindBackupIdentity('other'); return { ok: true, fingerprint: 'x' }; });
    await publishScheduledBackup('aa', 'bb');
    expect(stored()).toBeNull();
  });
});
