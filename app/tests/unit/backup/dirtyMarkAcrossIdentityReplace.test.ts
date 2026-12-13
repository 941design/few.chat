/**
 * Bug: backup-dirty-mark-lost-on-identity-replace.
 *
 * A backup-relevant change made just before or during an identity replace
 * (restore from phrase: profile saved, then replaceIdentity) belongs to the
 * identity that will own the state, and is replayed by that identity's
 * scheduler. A mark for an account that is genuinely no longer local (another
 * account in storage, no replace announced) is still not written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'few-backup-dirty';
const IDENTITY_KEY = 'lp_nostrIdentity_v1';

vi.mock('@/src/lib/ndkClient', () => ({ connectNdk: vi.fn() }));
vi.mock('@/src/lib/marmot/signerAdapter', () => ({ createPrivateKeySigner: () => ({}) }));
vi.mock('@/src/lib/backup/relayBackup', () => ({
  BackupScheduler: class {},
  publishBackup: vi.fn(),
  lookupBackup: vi.fn(),
  isRestorePending: (pk: string) => pendingFor === pk,
  settleRestoreGuard: vi.fn(),
}));
vi.mock('@/src/context/NostrIdentityContext', () => ({ useNostrIdentity: () => ({}) }));

type Backup = typeof import('@/src/context/BackupContext');
type SchedulerArg = Parameters<Backup['activateBackupScheduler']>[0];

let store: Map<string, string>;
let pendingFor: string | null = null;

function fakeScheduler() {
  const markDirty = vi.fn();
  return { markDirty, scheduler: { markDirty, dispose: vi.fn() } as unknown as SchedulerArg };
}

const storeIdentity = (pubkeyHex: string) =>
  store.set(IDENTITY_KEY, JSON.stringify({ pubkeyHex, privateKeyHex: 'x' }));

async function load() {
  vi.resetModules();
  const backup = await import('@/src/context/BackupContext');
  const suspension = await import('@/src/lib/backup/suspension');
  const dirty = await import('@/src/lib/backup/dirtyMark');
  const status = await import('@/src/lib/backup/status');
  return { backup, suspension, dirty, status };
}

beforeEach(() => {
  store = new Map();
  pendingFor = null;
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('a mark around an identity replace', () => {
  it('made just before the replace is replayed by the new identity (restore, Skip)', async () => {
    const { backup, suspension, dirty } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');
    backup.markBackupDirty();            // restore flow saves the recovered profile

    suspension.detachBackupForReplace('new');
    storeIdentity('new');
    const next = fakeScheduler();
    backup.activateBackupScheduler(next.scheduler, 'new');

    expect(dirty.readDirtyMark('new')).not.toBeNull();
    expect(next.markDirty).toHaveBeenCalled();
  });

  it('made inside the replace window is attributed to the incoming identity', async () => {
    const { backup, suspension, dirty } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');

    suspension.detachBackupForReplace('new');
    storeIdentity('new');
    backup.markBackupDirty(true);
    const next = fakeScheduler();
    backup.activateBackupScheduler(next.scheduler, 'new');

    expect(dirty.readDirtyMark('new')).toEqual({ immediate: true });
    expect(next.markDirty).toHaveBeenCalledWith(true);
  });

  it('still writes nothing for an account that is no longer local and no replace is underway', async () => {
    const { backup } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');
    storeIdentity('other');              // wiped / replaced by another tab
    backup.markBackupDirty(true);
    expect(store.has(KEY)).toBe(false);
  });

  it('is not written inside the window when storage holds a different account', async () => {
    const { backup, suspension } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');
    suspension.detachBackupForReplace('new');
    storeIdentity('other');
    backup.markBackupDirty(true);
    expect(store.has(KEY)).toBe(false);
  });

  it('attribution to the incoming identity ends once its scheduler is active', async () => {
    const { backup, suspension } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');
    suspension.detachBackupForReplace('new');
    storeIdentity('new');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'new');
    storeIdentity('other');
    backup.markBackupDirty(true);
    expect(store.has(KEY)).toBe(false);
  });

  it('attribution ends when backups are suspended', async () => {
    const { backup, suspension } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');
    suspension.detachBackupForReplace('new');
    storeIdentity('new');
    suspension.suspendBackups();
    backup.markBackupDirty(true);
    expect(store.has(KEY)).toBe(false);
  });

  it('chained replaces carry the mark to the last incoming identity', async () => {
    const { backup, suspension, dirty } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');
    backup.markBackupDirty();
    suspension.detachBackupForReplace('mid');
    suspension.detachBackupForReplace('last');
    storeIdentity('last');
    expect(dirty.readDirtyMark('last')).not.toBeNull();
  });

  it('Skip path: the retagged mark is replayed when the restore guard clears', async () => {
    const { backup, suspension, status } = await load();
    storeIdentity('old');
    backup.activateBackupScheduler(fakeScheduler().scheduler, 'old');
    backup.markBackupDirty();
    pendingFor = 'new';
    suspension.detachBackupForReplace('new');
    storeIdentity('new');
    const next = fakeScheduler();
    backup.activateBackupScheduler(next.scheduler, 'new');
    next.markDirty.mockClear();

    pendingFor = null;
    status.notifyRestoreGuardChanged('new');

    expect(next.markDirty).toHaveBeenCalledWith(true);
  });
});

describe('retagDirtyMark', () => {
  it('moves only a mark owned by the outgoing identity', async () => {
    const { dirty } = await load();
    store.set(KEY, 'debounced:tok:old');
    expect(dirty.retagDirtyMark('old', 'new')).toBe(true);
    expect(store.get(KEY)).toBe('debounced:tok:new');
    store.set(KEY, 'debounced:tok:foreign');
    expect(dirty.retagDirtyMark('old', 'new')).toBe(false);
    expect(store.get(KEY)).toBe('debounced:tok:foreign');
    store.set(KEY, 'debounced:tok');
    expect(dirty.retagDirtyMark('old', 'new')).toBe(false);
    expect(store.get(KEY)).toBe('debounced:tok');
    store.delete(KEY);
    expect(dirty.retagDirtyMark('old', 'new')).toBe(false);
    expect(store.has(KEY)).toBe(false);
  });
});

describe('onBackupReplace', () => {
  it('is notified for a different identity, not for a same-identity detach', async () => {
    const { suspension } = await load();
    const listener = vi.fn();
    suspension.onBackupReplace(listener);
    suspension.bindBackupIdentity('aa');
    suspension.detachBackupForReplace('aa');
    expect(listener).not.toHaveBeenCalled();
    suspension.detachBackupForReplace('bb');
    expect(listener).toHaveBeenCalledWith('aa', 'bb');
  });
});
