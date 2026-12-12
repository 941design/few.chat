import { STORAGE_KEYS } from '@/src/types';

/** Session fallback for backup metadata when the browser refuses localStorage access. */
type Entry = { value: string | null; durable: string | null | undefined; overridden: boolean };
const entries = new Map<string, Entry>();

function readDurable(key: string): string | null | undefined {
  try { return localStorage.getItem(key); } catch { return undefined; }
}

export function readBackupLocalState(key: string): string | null {
  const cached = entries.get(key);
  const durable = readDurable(key);
  if (durable === undefined) return cached?.value ?? null;
  // A denied write is newer than its observed predecessor. A sibling that
  // clears the predecessor cannot confirm the unsaved work on this page.
  if (cached?.overridden && (durable === cached.durable || durable === null || cached.durable === undefined)) {
    return cached.value;
  }
  entries.set(key, { value: durable, durable, overridden: false });
  return durable;
}

export function writeBackupLocalState(key: string, value: string | null): void {
  const observed = readDurable(key);
  const durable = observed === undefined ? entries.get(key)?.durable : observed;
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    entries.set(key, { value, durable: value, overridden: false });
  } catch {
    entries.set(key, { value, durable, overridden: true });
  }
}

/** Remove the confirmed dirty token, preserving changes made since its publication started. */
export function clearBackupDirtyToken(token: string): void {
  const key = STORAGE_KEYS.backupDirty;
  if (readBackupLocalState(key) !== token) return;
  const cached = entries.get(key);
  const predecessor = cached?.durable;
  const previousOwner = predecessor?.split(':')[2];
  // When the newest mark could not be persisted, its known predecessor for
  // this account was also included in the just-confirmed snapshot.
  const covered = cached?.overridden && predecessor && (!previousOwner || previousOwner === token.split(':')[2])
    ? predecessor : token;
  const durable = readDurable(key);
  if (durable === undefined) {
    entries.set(key, { value: null, durable: covered, overridden: true });
  } else if (durable === covered || durable === token) {
    writeBackupLocalState(key, null);
  } else {
    entries.delete(key);
  }
}

export function resetBackupLocalState(): void {
  entries.clear();
}
