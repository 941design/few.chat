import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type {
  LanguageCode,
  Settings,
  UserProfile,
} from '@/src/types';
import { INTERRUPTED_TEXT_PREFIX } from './marmot/send/interruptedText';
import { DM_SEND_PREFIX } from './dmInterruptedSend';
import { DEVICE_WIPE_KEY, RESET_GENERATION_KEY, isDeviceWipeFenced, withDeviceWipeLock } from './deviceWipeLock';
import { BACKUP_STATUS_PREFIX } from './backup/status';
import { suspendBackups } from '@/src/lib/backup/suspension';
import { STORAGE_KEYS } from '@/src/types';
import { DEVICE_LOCAL_KEYS } from '@/src/lib/deviceLocalKeys';
import { DEFAULT_THEME_NAME, normalizeThemeName } from '@/src/lib/theme';
import { AVATAR_BROWSER_CONFIG, capNickname } from '@/src/config/profile';
import { postAccountChanged } from '@/src/lib/crossTab';
import { FOREIGN_INBOX_RELAY_LIST_PREFIX, LEGACY_DISCOVERY_PREFIX } from '@/src/lib/marmot/client/inboxRelayOwnership';
import { KEY_PACKAGE_COVERAGE_PREFIX } from '@/src/lib/marmot/client/keyPackageCoverage';

// ============================
// localStorage availability check
// ============================

let _storageAvailable: boolean | null = null;

export function isStorageAvailable(): boolean {
  if (_storageAvailable !== null) return _storageAvailable;

  try {
    const testKey = '__lp_test__';
    localStorage.setItem(testKey, 'test');
    localStorage.removeItem(testKey);
    _storageAvailable = true;
  } catch {
    _storageAvailable = false;
  }

  return _storageAvailable;
}

// ============================
// Generic read/write helpers
// ============================

function readItem<T>(key: string, defaultValue: T): T {
  if (!isStorageAvailable()) return defaultValue;
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return defaultValue;
    return JSON.parse(raw) as T;
  } catch {
    return defaultValue;
  }
}

function writeItem<T>(key: string, value: T): void {
  if (!isStorageAvailable()) return;
  try {
    if (isDeviceWipeFenced()) return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Silent fail — storage may be full or restricted
  }
}

// ============================
// Settings
// ============================

const DEFAULT_SETTINGS: Settings = { theme: DEFAULT_THEME_NAME, language: 'en' };
const DEFAULT_USER_PROFILE: UserProfile = { nickname: '', avatar: null };

export function readSettings(): Settings {
  const stored = readItem<Partial<Settings> | null>(STORAGE_KEYS.settings, DEFAULT_SETTINGS);
  const storedTheme = normalizeThemeName(stored?.theme ?? stored?.mood);
  return {
    ...DEFAULT_SETTINGS,
    ...(stored ?? {}),
    theme: storedTheme,
  };
}

// Returns the language the user has explicitly stored, or `undefined` when no
// preference has been persisted yet. Unlike `readSettings().language`, this does
// NOT fall back to a default — callers need to tell "unset" apart from a real
// choice so browser-language detection can run on a first visit.
export function readStoredLanguage(): LanguageCode | undefined {
  const stored = readItem<Partial<Settings> | null>(STORAGE_KEYS.settings, null);
  return stored?.language;
}

export function writeSettings(settings: Settings): void {
  writeItem(STORAGE_KEYS.settings, {
    theme: normalizeThemeName(settings.theme ?? settings.mood),
    language: settings.language,
  });
}

// ============================
// User Profile
// ============================

function normalizeUserProfile(raw: Partial<UserProfile> | null | undefined): UserProfile {
  // Byte-cap (not char-slice) so a restored/legacy profile carrying a
  // multi-byte nickname over the card's 32-UTF-8-byte budget is contained at
  // the persistence boundary too, matching the save-time cap. (AC-CARD-7)
  const nickname = typeof raw?.nickname === 'string'
    ? capNickname(raw.nickname.trim()).value
    : '';

  // Canonical shape carries only imageUrl. Legacy profiles (and restored legacy
  // backups) stored an `id` instead — reconstruct the imageUrl from it.
  const rawAvatar = raw?.avatar as { imageUrl?: unknown; id?: unknown } | null | undefined;
  let avatar: UserProfile['avatar'] = null;
  if (rawAvatar && typeof rawAvatar.imageUrl === 'string') {
    avatar = { imageUrl: rawAvatar.imageUrl };
  } else if (rawAvatar && typeof rawAvatar.id === 'string') {
    avatar = { imageUrl: `${AVATAR_BROWSER_CONFIG.endpointBaseUrl}/${rawAvatar.id}.png` };
  }

  return {
    nickname,
    avatar,
  };
}

export function readUserProfile(): UserProfile {
  const stored = readItem<Partial<UserProfile> | null>(STORAGE_KEYS.userProfile, DEFAULT_USER_PROFILE);
  return normalizeUserProfile(stored);
}

export function writeUserProfile(profile: UserProfile): void {
  writeItem(STORAGE_KEYS.userProfile, normalizeUserProfile(profile));
}

export const INVALID_DEVICE_WIPE = 'invalid-checkpoint';
export const DEVICE_WIPE_STARTED_EVENT = 'few:device-wipe-started';
export { DEVICE_WIPE_KEY };

export const GROUP_TAB_PREFIX = '["few-groups-v1",';
export const DEVICE_WIPE_LOCAL_PREFIXES: readonly string[] = [BACKUP_STATUS_PREFIX, INTERRUPTED_TEXT_PREFIX,
  DM_SEND_PREFIX, LEGACY_DISCOVERY_PREFIX, FOREIGN_INBOX_RELAY_LIST_PREFIX, KEY_PACKAGE_COVERAGE_PREFIX, GROUP_TAB_PREFIX];

// Wipe scope: this device (every account in this browser profile), not one
// account's sign-out. What is enforced: every localStorage write call under
// app/src must name a key registered here (STORAGE_KEYS, DEVICE_LOCAL_KEYS, a
// DEVICE_WIPE_LOCAL_PREFIXES prefix) or be on the guard test's reviewed
// allowlist (tests/unit/deviceWipeLocalKeys.sourceScan.test.ts). Deliberate
// survivors:
//  - DEVICE_WIPE_KEY: the checkpoint, removed by finishWipe last.
//  - RESET_GENERATION_KEY: fences stale tabs after the wipe; no user data.
//  - chakra-ui-color-mode: written by Chakra, always 'light'; no user data.
// Theme/language live in STORAGE_KEYS.settings and are wiped; the language is
// carried across via the checkpoint.
function clearLocalData(): void {
  const prefixes = DEVICE_WIPE_LOCAL_PREFIXES;
  const scopedKeys = Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index))
    .filter((key): key is string => key !== null && prefixes.some((prefix) => key.startsWith(prefix)));
  const errors: unknown[] = [];
  for (const key of [...Object.values(STORAGE_KEYS), ...DEVICE_LOCAL_KEYS, ...scopedKeys]) {
    try {
      localStorage.removeItem(key);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Failed to remove local account data');
}

const clearStores = {
  groups: async () => (await import('@/src/lib/marmot/groupStorage')).clearAllGroupData(),
  messages: async () => (await import('@/src/lib/marmot/chatPersistence')).clearAllMessages(),
  invites: async () => (await import('@/src/lib/marmot/inviteLinkStorage')).clearAllInviteLinks(),
  admissions: async () => (await import('@/src/lib/marmot/linkAdmission/admissionStateWipe')).clearAllLinkAdmissionState(),
  requests: async () => (await import('@/src/lib/marmot/joinRequestStorage')).clearAllPendingJoinRequests(),
  polls: async () => (await import('@/src/lib/marmot/pollPersistence')).clearAllPollData(),
  media: async () => (await import('@/src/lib/marmot/mediaPersistence')).clearAllMedia(),
  reactions: async () => (await import('@/src/lib/reactions/api')).clearAllReactions(),
  edits: async () => (await import('@/src/lib/messageEdits/api')).clearAllMessageEditsState(),
};

type ClearStep = 'local' | keyof typeof clearStores;
const credentialKeys = [STORAGE_KEYS.signerMode, STORAGE_KEYS.nostrIdentity, STORAGE_KEYS.nip07Account,
  STORAGE_KEYS.nip46Account, STORAGE_KEYS.nip46Session] as const;
type CredentialBindings = Partial<Record<typeof credentialKeys[number], string>>;
type WipeCheckpoint = {
  generation: string;
  pending: ClearStep[];
  credentials: CredentialBindings;
  groupOwner?: string;
  language?: LanguageCode;
};

export class DeviceWipeAccountChangedError extends Error {
  constructor() { super('The stored account changed during device cleanup'); }
}

// A failed local clear can leave any subset of credentials behind. Compare
// only salted fingerprints so the checkpoint never becomes another key store.
function credentialBindings(generation: string): CredentialBindings {
  const values: CredentialBindings = {};
  for (const key of credentialKeys) {
    const raw = localStorage.getItem(key);
    if (raw !== null) values[key] = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([generation, key, raw]))));
  }
  return values;
}

function assertWipeCredentials(checkpoint: WipeCheckpoint): void {
  const current = credentialBindings(checkpoint.generation);
  for (const key of credentialKeys) {
    if (current[key] !== undefined && (!checkpoint.pending.includes('local') || checkpoint.credentials[key] !== current[key])) {
      throw new DeviceWipeAccountChangedError();
    }
  }
}
export type DeviceWipeGroup = { owner: string; assertCurrent: () => void; clear: () => Promise<void> };
type ResetAllDataDeps = { stores?: Partial<typeof clearStores>; group?: DeviceWipeGroup; assertCurrent?: () => void };

export function getDeviceWipeLanguage(): LanguageCode | undefined {
  try {
    const language = readCheckpoint()?.language;
    return language === 'de' || language === 'en' ? language : undefined;
  } catch { return undefined; }
}

function isHexDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function readCheckpoint(): WipeCheckpoint | null {
  const raw = localStorage.getItem(DEVICE_WIPE_KEY);
  if (raw === null) return null;
  const checkpoint = JSON.parse(raw);
  const credentials = checkpoint?.credentials;
  const validCredentials = credentials && typeof credentials === 'object' && !Array.isArray(credentials) &&
    Object.values(credentials).every(isHexDigest);
  const knownSteps = Array.isArray(checkpoint?.pending) && checkpoint.pending.every((name: unknown) =>
    name === 'local' || (typeof name === 'string' && Object.prototype.hasOwnProperty.call(clearStores, name)));
  if (!validCredentials || !knownSteps || typeof checkpoint.generation !== 'string' || !checkpoint.generation ||
    (checkpoint.groupOwner !== undefined && !isHexDigest(checkpoint.groupOwner))) {
    throw new Error('Invalid device wipe checkpoint');
  }
  return checkpoint;
}

/** Startup can show the recovery view before constructing any account providers. */
export function getPendingDeviceWipe(): string | null {
  try {
    return readCheckpoint()?.generation ?? null;
  } catch {
    // An existing but damaged marker still fences account startup.
    try { return localStorage.getItem(DEVICE_WIPE_KEY) === null ? null : INVALID_DEVICE_WIPE; }
    catch { return null; }
  }
}

export function getDeviceResetGeneration(): string | null {
  try {
    return getPendingDeviceWipe() ?? localStorage.getItem(RESET_GENERATION_KEY);
  } catch {
    return null;
  }
}

async function finishWipe(checkpoint: WipeCheckpoint, deps: ResetAllDataDeps): Promise<void> {
  const { generation, pending } = checkpoint;
  try {
    // The marker is already durable. Write the new generation before removing
    // credentials so it still fences old tab handles after the marker is cleared.
    assertWipeCredentials(checkpoint);
    localStorage.setItem(RESET_GENERATION_KEY, generation);
    if (checkpoint.groupOwner) {
      if (deps.group) await deps.group.clear();
      else {
        const { resumeDeviceWipeGroups } = await import('./marmot/groupSessionWipeCheckpoint');
        await resumeDeviceWipeGroups(checkpoint.groupOwner);
      }
      deps.assertCurrent?.();
      assertWipeCredentials(checkpoint);
      delete checkpoint.groupOwner;
      localStorage.setItem(DEVICE_WIPE_KEY, JSON.stringify(checkpoint));
    }
    const results = await Promise.allSettled(pending.map(async (name) => {
      if (name === 'local') clearLocalData();
      else await (deps.stores?.[name] ?? clearStores[name])();
    }));
    const failed = pending.filter((_, index) => results[index].status === 'rejected');
    if (failed.length) {
      localStorage.setItem(DEVICE_WIPE_KEY, JSON.stringify({ ...checkpoint, pending: failed }));
      throw new AggregateError(results.flatMap(result => result.status === 'rejected' ? [result.reason] : []),
        'Device wipe incomplete');
    }
    // A pre-existing tab can still finish a local write while IndexedDB clears.
    // Recheck identity before sweeping those keys and releasing the fence.
    const completed = { ...checkpoint, pending: [] };
    localStorage.setItem(DEVICE_WIPE_KEY, JSON.stringify(completed));
    assertWipeCredentials(completed);
    clearLocalData();
    localStorage.removeItem(DEVICE_WIPE_KEY);
  } finally {
    postAccountChanged();
  }
}

export function resetAllData(deps: ResetAllDataDeps = {}): Promise<void> {
  const before = getDeviceResetGeneration();
  return withDeviceWipeLock(async () => {
    if (getDeviceResetGeneration() !== before) throw new Error('The device reset changed in another tab');
    deps.assertCurrent?.();
    deps.group?.assertCurrent();
    if (deps.group && !isHexDigest(deps.group.owner)) throw new Error('Invalid group wipe owner');
    const pending = readCheckpoint();
    if (pending) throw new Error('The device already has a pending wipe');
    const generation = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    const stores = deps.stores ?? (typeof window !== 'undefined' ? clearStores : {});
    const checkpoint: WipeCheckpoint = {
      generation,
      pending: ['local', ...Object.keys(stores) as (keyof typeof clearStores)[]],
      credentials: credentialBindings(generation),
      groupOwner: deps.group?.owner,
      language: readStoredLanguage(),
    };
    localStorage.setItem(DEVICE_WIPE_KEY, JSON.stringify(checkpoint));
    suspendBackups();
    if (typeof window !== 'undefined') window.dispatchEvent?.(new Event(DEVICE_WIPE_STARTED_EVENT));
    await finishWipe(checkpoint, deps);
  });
}

export function resumeDeviceWipe(generation: string, deps: Pick<ResetAllDataDeps, 'stores'> = {}): Promise<void> {
  return withDeviceWipeLock(async () => {
    const checkpoint = readCheckpoint();
    if (!checkpoint) return;
    if (checkpoint.generation !== generation) throw new Error('The pending device wipe changed');
    suspendBackups();
    await finishWipe(checkpoint, deps);
  });
}
