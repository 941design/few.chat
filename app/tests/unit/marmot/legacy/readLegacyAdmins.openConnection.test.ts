// @vitest-environment node
/**
 * VQ-S2-015: the running app holds its own connection to `few-groups-state` (v1) while the
 * migration reads. The reader must neither block on it nor bump the database version.
 */
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { loadManifest, loadProfile, seedStateStore, stateRows } from './legacyFixture';

const [, profile] = Object.entries(loadManifest().profiles)[0];
const group = profile.groups[0];

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open('few-groups-state');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

describe('readLegacyAdmins while the app holds an open v1 connection', () => {
  it('resolves promptly with the manifest admins and leaves the version at 1', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    await seedStateStore(factory, stateRows(loadProfile(profile.file)));
    const appConnection = await openDb(factory);
    let versionChangeSeen = false;
    appConnection.onversionchange = () => {
      versionChangeSeen = true;
    };
    expect(appConnection.version).toBe(1);

    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    const TIMEOUT = Symbol('timeout');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const got = await Promise.race([
      readLegacyAdmins(group.id),
      new Promise<typeof TIMEOUT>((r) => {
        timer = setTimeout(() => r(TIMEOUT), 1000);
      }),
    ]);
    clearTimeout(timer);

    expect(got).not.toBe(TIMEOUT); // a blocked open would hang until READ_TIMEOUT_MS
    expect([...(got as string[])].sort()).toEqual([...group.admins].sort());
    expect(versionChangeSeen).toBe(false);
    expect(appConnection.version).toBe(1);

    appConnection.close();
    const after = await openDb(factory);
    expect(after.version).toBe(1);
    after.close();
  });
});
