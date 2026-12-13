/**
 * Page hide flushes what is owed and invents nothing (bug:
 * backup-status-pending-after-tab-switch). A tab switch with nothing changed
 * must leave the status "saved" and publish nothing; a pending mark is flushed
 * immediately; a settings change (no writer marks dirty) is still backed up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const OWNER = 'a'.repeat(64);
const DIRTY = 'few-backup-dirty';

let settings: { theme: string; language: string } | null;
const collect = vi.fn();
let relays: string[] = ['wss://a', 'wss://b'];

vi.mock('@/src/lib/backup/relayBackup', () => ({
  BackupScheduler: class {},
  publishBackup: vi.fn(),
  lookupBackup: vi.fn(),
  isRestorePending: () => false,
  settleRestoreGuard: vi.fn(),
  collectBackupPayload: () => collect(),
  getBackupRelays: () => relays,
}));
vi.mock('@/src/context/NostrIdentityContext', () => ({ useNostrIdentity: () => ({}) }));

type Backup = typeof import('@/src/context/BackupContext');
type Fp = typeof import('@/src/lib/backup/acceptedFingerprint');
let store: Map<string, string>;

async function setup() {
  vi.resetModules();
  const backup: Backup = await import('@/src/context/BackupContext');
  const fp: Fp = await import('@/src/lib/backup/acceptedFingerprint');
  const markDirty = vi.fn();
  backup.activateBackupScheduler({ markDirty, dispose: vi.fn() } as never, OWNER);
  markDirty.mockClear();
  store.delete(DIRTY);
  return { backup, fp, markDirty };
}

const payload = () => ({ version: 1 as const, createdAt: Date.now(), settings, userProfile: null });

beforeEach(() => {
  store = new Map();
  settings = { theme: 'light', language: 'en' };
  relays = ['wss://a', 'wss://b'];
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  collect.mockReset().mockImplementation(async () => payload());
});
afterEach(() => vi.unstubAllGlobals());

describe('flushOnPageHide', () => {
  it('does nothing when the payload equals the last accepted one (status stays saved)', async () => {
    const { backup, fp, markDirty } = await setup();
    fp.recordAcceptedFingerprint(OWNER, fp.payloadFingerprint(payload(), relays));
    await backup.flushOnPageHide(OWNER);
    expect(markDirty).not.toHaveBeenCalled();
    expect(store.has(DIRTY)).toBe(false);
  });

  it('flushes an existing pending mark immediately', async () => {
    const { backup, fp, markDirty } = await setup();
    fp.recordAcceptedFingerprint(OWNER, fp.payloadFingerprint(payload(), relays));
    store.set(DIRTY, `debounced:tok:${OWNER}`);
    await backup.flushOnPageHide(OWNER);
    expect(markDirty).toHaveBeenCalledWith(true);
  });

  it('still backs up a changed payload that no writer marked dirty', async () => {
    const { backup, fp, markDirty } = await setup();
    fp.recordAcceptedFingerprint(OWNER, fp.payloadFingerprint(payload(), relays));
    settings = { theme: 'dark', language: 'en' };
    await backup.flushOnPageHide(OWNER);
    expect(markDirty).toHaveBeenCalledWith(true);
  });

  it('backs up when nothing was ever accepted from this device', async () => {
    const { backup, markDirty } = await setup();
    await backup.flushOnPageHide(OWNER);
    expect(markDirty).toHaveBeenCalledWith(true);
  });

  it('backs up the same payload when the relay list changed', async () => {
    const { backup, fp, markDirty } = await setup();
    fp.recordAcceptedFingerprint(OWNER, fp.payloadFingerprint(payload(), relays));
    relays = ['wss://a', 'wss://c'];
    await backup.flushOnPageHide(OWNER);
    expect(markDirty).toHaveBeenCalledWith(true);
  });

  it('marks dirty when the payload cannot be read, so the failure surfaces', async () => {
    const { backup, fp, markDirty } = await setup();
    fp.recordAcceptedFingerprint(OWNER, fp.payloadFingerprint(payload(), relays));
    collect.mockRejectedValue(new Error('corrupt'));
    await backup.flushOnPageHide(OWNER);
    expect(markDirty).toHaveBeenCalledWith(true);
  });

  it('stores only a hash under the account-scoped status prefix', async () => {
    const { fp } = await setup();
    fp.recordAcceptedFingerprint(OWNER, fp.payloadFingerprint(payload(), relays));
    const keys = [...store.keys()].filter(k => store.get(k)!.includes('.'));
    expect(keys).toEqual([`few:relay-backup-status:${OWNER}:fingerprint`]);
    expect(store.get(keys[0])).toMatch(/^[0-9a-z]+\.[0-9a-z]+\.[0-9a-z]+$/);
  });

  it('ignores the volatile createdAt when comparing', async () => {
    const { fp } = await setup();
    expect(fp.payloadFingerprint({ ...payload(), createdAt: 1 }, relays)).toBe(fp.payloadFingerprint({ ...payload(), createdAt: 999 }, ['wss://b', 'wss://a']));
  });
});
