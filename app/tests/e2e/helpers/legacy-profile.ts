/**
 * Fixture loader for the pre-adoption (legacy build 9eef568) device state: the one allowed exception to "drive
 * everything through the app" (CLAUDE.md "E2E tests"). It writes localStorage and IndexedDB rows that the DEPLOYED legacy
 * build produced (captured by scripts/legacy-fixture/capture.mjs into app/tests/fixtures/legacy-9eef568), so a browser
 * context starts exactly like a returning legacy user's. It publishes nothing and never touches the relay.
 *
 * The state is written on a blank same-origin document served by a route handler (never the app), so no app code runs
 * with half a state and no app connection blocks the database deletion/creation.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';

export const LEGACY_FIXTURE_DIR = path.join(__dirname, '../../fixtures/legacy-9eef568');

type StoreDump = { keyPath: unknown; autoIncrement: boolean; rows: Array<[unknown, unknown]> };
export type LegacyProfileDump = {
  build: string;
  label: string;
  nickname: string;
  pubkey: string;
  localStorage: Record<string, string>;
  indexedDB: Record<string, { version: number; stores: Record<string, StoreDump> }>;
};
export type LegacyManifest = {
  build: string;
  profiles: Record<string, { pubkey: string; file: string; groups: Array<{ id: string; name: string; creator: string; members: string[]; admins: string[] }> }>;
};

export function loadLegacyManifest(): LegacyManifest {
  return JSON.parse(readFileSync(path.join(LEGACY_FIXTURE_DIR, 'manifest.json'), 'utf8')) as LegacyManifest;
}

export function loadLegacyProfile(label: 'a' | 'b' | 'c'): LegacyProfileDump {
  return JSON.parse(readFileSync(path.join(LEGACY_FIXTURE_DIR, loadLegacyManifest().profiles[label].file), 'utf8')) as LegacyProfileDump;
}

/** Appends rows to a store of a dump (history of the same shape the legacy build wrote: chat, polls, cached media). */
export function addRows(dump: LegacyProfileDump, db: string, store: string, rows: Array<[unknown, unknown]>): LegacyProfileDump {
  const target = dump.indexedDB[db] ?? (dump.indexedDB[db] = { version: 1, stores: {} });
  const found = target.stores[store] ?? (target.stores[store] = { keyPath: null, autoIncrement: false, rows: [] });
  found.rows.push(...rows);
  return dump;
}

const SEED_PATH = '/__legacy-seed__.html';

/**
 * Wipes the origin's localStorage and IndexedDB and writes `dump` into it. Call before the app's first load of this
 * context (afterwards `page.goto('/groups/')` boots the NEW build on that legacy device).
 */
export async function seedLegacyProfile(context: BrowserContext, page: Page, dump: LegacyProfileDump): Promise<void> {
  await context.route(`**${SEED_PATH}`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>seed</title>' }));
  await page.goto(SEED_PATH);
  await page.evaluate(async (profile) => {
    const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
    const untag = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object') return value;
      if (Array.isArray(value)) return value.map(untag);
      const tagged = value as Record<string, unknown>;
      switch (tagged.$t) {
        case 'u8': return fromHex(tagged.hex as string);
        case 'ab': return fromHex(tagged.hex as string).buffer;
        case 'bigint': return BigInt(tagged.v as string);
        case 'date': return new Date(tagged.iso as string);
        case 'undef': return undefined;
        case 'map': return new Map((tagged.entries as Array<[unknown, unknown]>).map(([k, v]) => [untag(k), untag(v)]));
        case 'set': return new Set((tagged.values as unknown[]).map(untag));
        default: return Object.fromEntries(Object.entries(tagged).map(([k, v]) => [k, untag(v)]));
      }
    };
    localStorage.clear();
    for (const { name } of await indexedDB.databases()) {
      if (name) await new Promise<void>((resolve) => { const request = indexedDB.deleteDatabase(name); request.onsuccess = request.onerror = request.onblocked = () => resolve(); });
    }
    for (const [name, db] of Object.entries(profile.indexedDB)) {
      const stores = Object.keys(db.stores);
      // The app's stores are idb-keyval stores (out-of-line keys, no auto-increment): a dump that says otherwise cannot be
      // restored faithfully by this loader, so it refuses instead of silently creating different stores.
      for (const store of stores) {
        const { keyPath, autoIncrement } = db.stores[store];
        if (keyPath !== null && keyPath !== undefined || autoIncrement) throw new Error(`legacy dump store ${name}/${store} has keyPath ${JSON.stringify(keyPath)} / autoIncrement ${autoIncrement}: unsupported`);
      }
      const opened = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name, db.version || 1);
        request.onupgradeneeded = () => { for (const store of stores) request.result.createObjectStore(store); };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const store of stores) {
        await new Promise<void>((resolve, reject) => {
          const tx = opened.transaction(store, 'readwrite');
          for (const [key, value] of db.stores[store].rows) tx.objectStore(store).put(untag(value), untag(key) as IDBValidKey);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('legacy seed transaction aborted'));
        });
      }
      opened.close();
    }
    for (const [key, value] of Object.entries(profile.localStorage)) localStorage.setItem(key, value);
  }, dump);
}
