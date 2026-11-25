/**
 * Seeds a captured legacy profile (app/tests/fixtures/legacy-9eef568) into the fake IndexedDB the
 * suite runs on, through idb-keyval stores of the same names the app uses, so the production
 * readers (groupStorage, readLegacyAdmins) see exactly what the deployed legacy build wrote.
 */
import { clear, createStore, entries, set } from 'idb-keyval';
import { loadManifest, loadProfile, untag, type ProfileDump } from '../legacy/legacyFixture';

export type ProfileLabel = 'a' | 'b' | 'c';

/** The databases a profile dump carries, as [database, object store] pairs. */
function storesOf(dump: ProfileDump): Array<[string, string]> {
  return Object.entries(dump.indexedDB).flatMap(([db, value]) => Object.keys(value.stores).map((name) => [db, name] as [string, string]));
}

export function profile(label: ProfileLabel) {
  const manifest = loadManifest().profiles[label];
  return { ...manifest, dump: loadProfile(manifest.file) };
}

export async function seedProfile(label: ProfileLabel): Promise<void> {
  const { dump } = profile(label);
  for (const [db, name] of storesOf(dump)) {
    const store = createStore(db, name);
    for (const [key, value] of dump.indexedDB[db].stores[name].rows) await set(untag(key) as IDBValidKey, untag(value), store);
  }
}

/** Empties every store a profile dump touches (and the bare overlay store). */
export async function clearProfileStores(): Promise<void> {
  for (const label of ['a', 'b', 'c'] as const) {
    for (const [db, name] of storesOf(profile(label).dump)) await clear(createStore(db, name));
  }
}

/** Every [key, JSON] row of the account-independent history stores a legacy group leaves behind. */
export async function snapshotHistory(): Promise<Array<[string, string]>> {
  const rows: Array<[string, string]> = [];
  for (const [db, name] of [['keyval-store', 'keyval'], ['few-member-profiles', 'profiles'], ['few-profile-request-memos', 'memos']] as const) {
    for (const [key, value] of await entries(createStore(db, name))) rows.push([`${db}/${String(key)}`, JSON.stringify(value)]);
  }
  return rows.sort(([a], [b]) => a.localeCompare(b));
}
