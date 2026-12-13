/**
 * BackupContext — provides BackupScheduler lifecycle and markDirty to the app.
 *
 * Wraps a BackupScheduler that calls publishBackup when state changes.
 * Other contexts (MarmotContext, ProfileContext) call markDirty to trigger
 * a debounced backup publish.
 *
 * markDirty is routed through module-level state rather than React context:
 * ProfileProvider sits above NostrIdentityProvider (and so above this
 * provider), and providers' mount effects run child-first, so a context-only
 * hand-off silently dropped changes marked before the scheduler existed.
 */

import React, { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import {
  BackupScheduler,
  isRestorePending,
  collectBackupPayload,
  getBackupRelays,
  lookupBackup,
  publishBackup,
  settleRestoreGuard,
} from '@/src/lib/backup/relayBackup';
import { DEVICE_WIPE_KEY, RESET_GENERATION_KEY } from '@/src/lib/deviceWipeLock';
import { STORAGE_KEYS } from '@/src/types';
import { getRelayBackupStatus, notifyBackupStatus, onRestoreGuardChanged, resetBackupStatusMemory, recordBackupAccepted, recordBackupPhase, subscribeBackupStatus, type RelayBackupStatus } from '@/src/lib/backup/status';
import { payloadFingerprint, readAcceptedFingerprint, recordAcceptedFingerprint } from '@/src/lib/backup/acceptedFingerprint';
import { clearDirtyMarkIfUnchanged, readDirtyMark, readDirtyToken, retagDirtyMark, writeDirtyMark } from '@/src/lib/backup/dirtyMark';
import {
  bindBackupIdentity,
  isBackupIdentityCurrent,
  isBackupsSuspended,
  onBackupReplace,
  onBackupsSuspended,
} from '@/src/lib/backup/suspension';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';

let boundGeneration: string | null = null;
let bindingRevision = 0;
let hadStoredIdentity = false;
let lastOwner: string | null = null;
let settlingGuardFor: string | null = null;

/** Storage (not the scheduler binding) confirms `pubkey` as the local-signer account on this device. */
function storageConfirmsLocalAccount(pubkey: string): boolean {
  if (isBackupsSuspended()) return false;
  try {
    const mode = localStorage.getItem(STORAGE_KEYS.signerMode);
    if ((mode && mode !== 'local') || localStorage.getItem(DEVICE_WIPE_KEY) !== null) return false;
    const identity = localStorage.getItem(STORAGE_KEYS.nostrIdentity);
    return !!identity && JSON.parse(identity)?.pubkeyHex === pubkey;
  } catch { return false; }
}

function currentLocalAccount(pubkey: string): boolean {
  if (isBackupsSuspended() || !isBackupIdentityCurrent(pubkey)) return false;
  try {
    const mode = localStorage.getItem(STORAGE_KEYS.signerMode);
    const identity = localStorage.getItem(STORAGE_KEYS.nostrIdentity);
    if ((mode && mode !== 'local') || localStorage.getItem(DEVICE_WIPE_KEY) !== null) return false;
    if (activeOwner === pubkey && localStorage.getItem(RESET_GENERATION_KEY) !== boundGeneration) return false;
    if (!identity) return activeOwner !== pubkey || !hadStoredIdentity;
    if (JSON.parse(identity)?.pubkeyHex !== pubkey) return false;
    if (activeOwner === pubkey) hadStoredIdentity = true;
    return true;
  } catch { return typeof localStorage === 'undefined'; }
}

type BackupContextValue = {
  markDirty: (immediate?: boolean) => void;
};

const BackupContext = createContext<BackupContextValue | null>(null);

/**
 * One scheduled backup attempt. Resolves `false` when the backup was not
 * published (no NDK instance yet, or every relay refused it) so the scheduler
 * retries instead of treating a skipped backup as done.
 *
 * While a restore decision is pending for this identity, the relay backup is
 * looked up first and never overwritten while it may still be restored; the
 * attempt then resolves `true` (paused, not failed — nothing to retry).
 */
export async function publishScheduledBackup(
  privateKeyHex: string,
  pubkeyHex: string,
): Promise<boolean> {
  return (await runBackupAttempt(privateKeyHex, pubkeyHex)) !== false;
}

async function runBackupAttempt(privateKeyHex: string, pubkeyHex: string): Promise<boolean | 'paused'> {
  // Suspended (local data wiped / account switching away) or no longer the
  // scheduler's identity: nothing to publish or retry, and no connectNdk(old
  // key) that would rebind the shared NDK signer away from the new identity.
  const startedWith = bindingRevision;
  const stale = () => bindingRevision !== startedWith || !currentLocalAccount(pubkeyHex);
  if (stale()) return 'paused';
  // A change marked after this point (by this tab or another: the key is
  // shared) is not guaranteed to be in the snapshot this attempt publishes, so
  // only the mark that existed now may be cleared by a success.
  const dirtyTokenAtStart = readDirtyToken(pubkeyHex);
  if (isRestorePending(pubkeyHex)) {
    const lookup = await lookupBackup(privateKeyHex, pubkeyHex, () => !stale());
    if (stale()) return 'paused';
    if (lookup.status === 'unreachable') return false;
    settlingGuardFor = pubkeyHex;
    try { settleRestoreGuard(lookup, pubkeyHex); } finally { settlingGuardFor = null; }
    if (isRestorePending(pubkeyHex)) {
      recordBackupPhase(pubkeyHex, 'pending');
      return 'paused';
    }
  }
  const { createPrivateKeySigner } = await import('@/src/lib/marmot/signerAdapter');
  if (stale()) return 'paused';
  const signer = createPrivateKeySigner(privateKeyHex);
  // Connect first: right after start-up the shared client may not be connected
  // yet, and an unconnected publish reaches no relay.
  const { connectNdk } = await import('@/src/lib/ndkClient');
  if (stale()) return 'paused';
  let ndk;
  try {
    ndk = await connectNdk(privateKeyHex);
  } catch (err) {
    console.warn('[Backup] relay connection failed:', err);
    return false;
  }
  if (stale()) return 'paused';
  // Re-checked by publishBackup as its last step, right before the network
  // publish: the wipe or identity switch may have happened meanwhile.
  const result = await publishBackup(
    signer,
    pubkeyHex,
    ndk,
    () => !stale() && !isRestorePending(pubkeyHex) && readDirtyToken(pubkeyHex) === dirtyTokenAtStart,
  );
  // Dropped by the guard: not a failure (nothing to retry), and the mark stays.
  if (result.skipped || stale() || isRestorePending(pubkeyHex)) return 'paused';
  if (!result.ok) console.warn('[Backup] publish failed:', result.error);
  // The persisted mark is cleared only by a publish that really happened (not
  // by a failure, nor by the restore-pending pause above) and only if nothing
  // was marked (re-tokened) since the attempt began.
  if (result.ok) {
    clearDirtyMarkIfUnchanged(dirtyTokenAtStart);
    recordBackupAccepted(pubkeyHex);
    if (result.fingerprint) recordAcceptedFingerprint(pubkeyHex, result.fingerprint);
  }
  return result.ok;
}

let activeScheduler: BackupScheduler | null = null;
let activeOwner: string | null = null;
let pendingDirty: { immediate: boolean } | null = null;
// The identity an announced replace is moving to, until its scheduler activates.
// Module state: tests that exercise it reset the module registry (vi.resetModules).
let incomingOwner: string | null = null;

// A replace hands the local state (and so any unsent mark) to the incoming identity.
onBackupReplace((previous, next) => {
  if (isBackupsSuspended()) return;
  // A chained replace (no scheduler bound in between) hands over from the earlier incoming owner.
  const from = previous ?? incomingOwner;
  incomingOwner = next;
  if (from) retagDirtyMark(from, next);
});

/**
 * Mark backup state dirty. The mark is persisted (localStorage) until a
 * publish succeeds, so an early reload cannot lose it; it is forwarded to the
 * active scheduler, or remembered until one starts (identity not yet
 * hydrated, or being switched).
 */
export function markBackupDirty(immediate?: boolean): void {
  if (isBackupsSuspended()) return;
  // During a replace the old owner is stale by design: attribute to the incoming
  // one, but only while storage confirms it is the local account.
  if (incomingOwner ? !storageConfirmsLocalAccount(incomingOwner) : activeOwner && !currentLocalAccount(activeOwner)) return;
  writeDirtyMark(!!immediate, incomingOwner ?? activeOwner ?? undefined);
  notifyBackupStatus();
  if (activeScheduler) {
    activeScheduler.markDirty(immediate);
  } else {
    pendingDirty = { immediate: !!immediate || !!pendingDirty?.immediate };
  }
}

/**
 * Install a scheduler as the active one, replaying any mark made before it
 * existed — in this page load, or persisted by an earlier one that ended
 * before its backup was published.
 */
export function activateBackupScheduler(scheduler: BackupScheduler, pubkeyHex: string): () => void {
  if (isBackupsSuspended()) {
    scheduler.dispose();
    return () => {};
  }
  if (lastOwner && lastOwner !== pubkeyHex) resetBackupStatusMemory();
  lastOwner = pubkeyHex;
  bindingRevision++;
  incomingOwner = null;
  activeScheduler = scheduler;
  activeOwner = pubkeyHex;
  try {
    hadStoredIdentity = localStorage.getItem(STORAGE_KEYS.nostrIdentity) !== null;
    boundGeneration = localStorage.getItem(RESET_GENERATION_KEY);
  } catch { hadStoredIdentity = false; boundGeneration = null; }
  bindBackupIdentity(pubkeyHex);
  const persisted = readDirtyMark(pubkeyHex);
  const pending = pendingDirty || persisted
    ? { immediate: !!pendingDirty?.immediate || !!persisted?.immediate }
    : null;
  pendingDirty = null;
  if (pending && getRelayBackupStatus(pubkeyHex).phase !== 'exhausted') scheduler.markDirty(pending.immediate);

  const resumeAfterRestore = (previous: string | null) => {
    if (previous !== pubkeyHex || settlingGuardFor === pubkeyHex || !currentLocalAccount(pubkeyHex) || isRestorePending(pubkeyHex)) return;
    if (readDirtyMark(pubkeyHex)) scheduler.markDirty(true);
  };
  const unsubscribe = onRestoreGuardChanged(resumeAfterRestore);
  const onStorage = ({ key, oldValue }: StorageEvent) => {
    if (key === STORAGE_KEYS.backupRestorePending) resumeAfterRestore(oldValue);
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
    if (activeScheduler === scheduler) {
      bindingRevision++;
      activeOwner = null;
      activeScheduler = null;
      bindBackupIdentity(null);
    }
  };
}

// Suspension (wipe / account-changed reload) tears the running scheduler down
// and forgets any mark made before it, so nothing replays in this page life.
onBackupsSuspended(() => {
  resetBackupStatusMemory();
  activeScheduler?.dispose();
  activeScheduler = null;
  activeOwner = null;
  pendingDirty = null;
  incomingOwner = null;
  bindBackupIdentity(null);
});

/**
 * Automatic backups run only in local signer mode. With an external signer the
 * stored local key is still in memory, but backing up with it would publish under
 * that key and connectNdk(privateKeyHex) would rebind the NDK signer away from the
 * external one. Settings tells the user backup is off (externalSignerBackupOff).
 */
export function shouldScheduleBackups(identity: {
  privateKeyHex: string | null;
  pubkeyHex: string | null;
  isLocalMode: boolean;
}): boolean {
  return identity.isLocalMode && !!identity.privateKeyHex && !!identity.pubkeyHex;
}

export function createAccountBackupScheduler(privateKeyHex: string, pubkeyHex: string): BackupScheduler {
  let markedToken: string | null = null;
  let attemptedToken: string | null = null;
  return new BackupScheduler(
    async () => {
      attemptedToken = readDirtyToken(pubkeyHex);
      // A sibling may have acknowledged the change while this tab's retry was queued.
      if (!attemptedToken || attemptedToken !== markedToken) return 'paused';
      const result = await runBackupAttempt(privateKeyHex, pubkeyHex);
      return result === false && readDirtyToken(pubkeyHex) !== attemptedToken ? 'paused' : result;
    },
    phase => { if (currentLocalAccount(pubkeyHex)) recordBackupPhase(pubkeyHex, phase, attemptedToken); },
    () => { markedToken = readDirtyToken(pubkeyHex); },
  );
}

/**
 * Page hide flushes what is owed, and invents nothing. A persisted dirty mark
 * is upgraded to an immediate publish. Without one, a backup is owed only if
 * the payload or the relay list differs from what was last confirmed: settings
 * and relay-list changes have no writer that marks dirty, so this is their only
 * trigger. An unreadable payload is marked too, so it surfaces as a failing
 * save instead of silently owing nothing.
 *
 * Unload-safety: this runs on the hide event, so the compare path must stay
 * free of real I/O (collectBackupPayload reads localStorage only); anything
 * awaiting the network here could be cut off by the page going away.
 */
export async function flushOnPageHide(pubkeyHex: string): Promise<void> {
  if (getRelayBackupStatus(pubkeyHex).phase === 'exhausted') return;
  if (!readDirtyMark(pubkeyHex)) {
    try {
      const confirmed = readAcceptedFingerprint(pubkeyHex);
      if (confirmed !== null && confirmed === payloadFingerprint(await collectBackupPayload(true), getBackupRelays())) return;
    } catch { /* unreadable: owe a backup so the failure is visible */ }
  }
  markBackupDirty(true);
}

export function BackupProvider({ children }: { children: React.ReactNode }) {
  const { privateKeyHex, pubkeyHex, isLocalMode } = useNostrIdentity();

  useEffect(() => {
    if (!privateKeyHex || !pubkeyHex || !shouldScheduleBackups({ privateKeyHex, pubkeyHex, isLocalMode })) return;

    const scheduler = createAccountBackupScheduler(privateKeyHex, pubkeyHex);
    const deactivate = activateBackupScheduler(scheduler, pubkeyHex);

    // Visibility change listener — backup on page hide
    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') void flushOnPageHide(pubkeyHex!);
    }
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      deactivate();
      scheduler.dispose();
    };
  }, [privateKeyHex, pubkeyHex, isLocalMode]);

  return (
    <BackupContext.Provider value={BACKUP_CONTEXT_VALUE}>
      {children}
    </BackupContext.Provider>
  );
}

const BACKUP_CONTEXT_VALUE: BackupContextValue = { markDirty: markBackupDirty };

export function useBackup(): BackupContextValue {
  // Outside the provider (ProfileProvider, tests) the module-level hand-off
  // still reaches the scheduler once one is running.
  return useContext(BackupContext) ?? BACKUP_CONTEXT_VALUE;
}

/** Retry only the active local account's exhausted backup; every attempt still runs the restore guard. */
export function retryRelayBackup(pubkeyHex: string): void {
  if (!activeScheduler || !currentLocalAccount(pubkeyHex) ||
      getRelayBackupStatus(pubkeyHex).phase !== 'exhausted') return;
  markBackupDirty(true);
}

const EMPTY_STATUS = JSON.stringify({ phase: 'idle', lastAcceptedAt: null });

export function useRelayBackupStatus(pubkeyHex: string | null): RelayBackupStatus {
  // A primitive snapshot stays referentially stable between notifications.
  const snapshot = useSyncExternalStore(subscribeBackupStatus,
    () => JSON.stringify(getRelayBackupStatus(pubkeyHex)), () => EMPTY_STATUS);
  return JSON.parse(snapshot) as RelayBackupStatus;
}
