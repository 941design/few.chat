/**
 * Loader for the committed legacy fixture (app/tests/fixtures/legacy-9eef568):
 * profile dumps captured from the deployed legacy build by
 * scripts/legacy-fixture/capture.mjs. Values are tagged JSON that preserves the
 * stored shape ({$t:'u8'} typed array vs a plain object with a `bytes` field).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = path.resolve(HERE, '../../../fixtures/legacy-9eef568');

export type ManifestGroup = {
  id: string;
  name: string;
  /** Group creator, per the capture scenario. */
  creator: string;
  /** True for a profile that joined this group through a Welcome (not the creator). */
  joinedByWelcome: boolean;
  /** Admins right after creation (the creator alone). */
  initialAdmins: string[];
  adminSetChangedAfterCreation: boolean;
  /** What the legacy build's group-detail member list reported at capture time. */
  members: string[];
  pendingMembers: string[];
  admins: string[];
};
export type Manifest = {
  build: string;
  profiles: Record<string, { pubkey: string; file: string; groups: ManifestGroup[] }>;
};
export type StoreDump = { keyPath: unknown; autoIncrement: boolean; rows: Array<[unknown, unknown]> };
export type ProfileDump = {
  build: string;
  label: string;
  pubkey: string;
  localStorage: Record<string, string>;
  indexedDB: Record<string, { version: number; stores: Record<string, StoreDump> }>;
};

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, file), 'utf8')) as T;
}

export function loadManifest(): Manifest {
  return readJson<Manifest>('manifest.json');
}

export function loadProfile(file: string): ProfileDump {
  return readJson<ProfileDump>(file);
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Rebuild a stored value from its tagged-JSON form. */
export function untag(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(untag);
  const o = v as Record<string, unknown>;
  switch (o.$t) {
    case 'u8':
      return fromHex(o.hex as string);
    case 'ab':
      return fromHex(o.hex as string).buffer;
    case 'bigint':
      return BigInt(o.v as string);
    case 'date':
      return new Date(o.iso as string);
    case 'undef':
      return undefined;
    case 'map':
      return new Map((o.entries as Array<[unknown, unknown]>).map(([k, x]) => [untag(k), untag(x)]));
    case 'set':
      return new Set((o.values as unknown[]).map(untag));
    default: {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(o)) out[k] = untag(x);
      return out;
    }
  }
}

/** Describe the stored shape of a state row: 'bytes' (typed array) or 'object{bytes}'. */
export function shapeOf(value: unknown): 'bytes' | 'object{bytes}' | 'other' {
  if (value instanceof Uint8Array) return 'bytes';
  if (value && typeof value === 'object' && (value as { bytes?: unknown }).bytes instanceof Uint8Array) return 'object{bytes}';
  return 'other';
}

/** The `few-groups-state` rows of a profile as [key, stored value] pairs. */
export function stateRows(profile: ProfileDump): Array<[string, unknown]> {
  const rows = profile.indexedDB['few-groups-state']?.stores['state']?.rows ?? [];
  return rows.map(([k, v]) => [untag(k) as string, untag(v)]);
}

/** Create `few-groups-state` / `state` (out-of-line keys, as idb-keyval does) in `factory` and fill it. */
export async function seedStateStore(factory: IDBFactory, rows: Array<[string, unknown]>): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open('few-groups-state');
    req.onupgradeneeded = () => req.result.createObjectStore('state');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('state', 'readwrite');
    const store = tx.objectStore('state');
    for (const [k, v] of rows) store.put(v, k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

/** Every row of `few-groups-state` as [key, structured-clone-comparable bytes]. */
export async function snapshotStateStore(factory: IDBFactory): Promise<Array<[string, string]>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open('few-groups-state');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const out = await new Promise<Array<[string, string]>>((resolve, reject) => {
    const store = db.transaction('state', 'readonly').objectStore('state');
    const keys = store.getAllKeys();
    const vals = store.getAll();
    const tx = store.transaction;
    tx.oncomplete = () =>
      resolve(
        (keys.result as string[]).map((k, i) => {
          const v = vals.result[i] as unknown;
          const bytes = v instanceof Uint8Array ? v : (v as { bytes: Uint8Array }).bytes;
          return [k, shapeOf(v) + ':' + Buffer.from(bytes).toString('hex')] as [string, string];
        }),
      );
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return out;
}
