// @vitest-environment node
/**
 * AC-LEG-1 / AC-LEG-4: readLegacyAdmins over the committed legacy fixture
 * (device data captured from the deployed legacy build 9eef568), driven through
 * a real IndexedDB implementation — no mocks of the decoder or its storage.
 */
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadManifest,
  loadProfile,
  seedStateStore,
  shapeOf,
  snapshotStateStore,
  stateRows,
  readJson,
} from './legacyFixture';

const manifest = loadManifest();
const profileFiles = Object.entries(manifest.profiles);

async function freshReader(factory: IDBFactory) {
  vi.stubGlobal('indexedDB', factory);
  const mod = await import('@/src/lib/marmot/legacy');
  return mod.readLegacyAdmins;
}

describe('legacy fixture manifest (VQ-S2-005: fixture diversity)', () => {
  const all = profileFiles.flatMap(([label, p]) => p.groups.map((g) => ({ label, profilePubkey: p.pubkey, ...g })));

  it('has at least two profiles that share a group', () => {
    const byId = new Map<string, Set<string>>();
    for (const g of all) byId.set(g.id, (byId.get(g.id) ?? new Set()).add(g.label));
    expect([...byId.values()].some((labels) => labels.size >= 2)).toBe(true);
  });

  it('manifest holds at least two distinct admin sets', () => {
    const sets = new Set(profileFiles.flatMap(([, p]) => p.groups.map((g) => g.admins.slice().sort().join(','))));
    expect(sets.size).toBeGreaterThanOrEqual(2);
  });

  it('has a group with several admins', () => {
    expect(all.some((g) => g.admins.length >= 2)).toBe(true);
  });

  it('has a group whose admin is not its creator', () => {
    expect(all.some((g) => g.admins.some((a) => a !== g.creator))).toBe(true);
  });

  it('has a group seen from a member who joined by Welcome and is not an admin', () => {
    expect(all.some((g) => g.joinedByWelcome && g.members.includes(g.profilePubkey) && !g.admins.includes(g.profilePubkey))).toBe(true);
  });

  it('has a group whose admin set changed after creation', () => {
    expect(all.some((g) => g.adminSetChangedAfterCreation && g.admins.slice().sort().join() !== g.initialAdmins.slice().sort().join())).toBe(true);
  });

  it('has a kind-30443 key-package event published by the legacy build', () => {
    const ev = readJson<{ kind: number; pubkey: string }>('keypackage-30443.json');
    expect(ev.kind).toBe(30443);
    expect(Object.values(manifest.profiles).map((p) => p.pubkey)).toContain(ev.pubkey);
  });

  it('holds only the e2e suite throwaway identities (no real user secrets)', () => {
    for (const [, p] of profileFiles) {
      const identity = JSON.parse(loadProfile(p.file).localStorage['lp_nostrIdentity_v1']) as { seedHex: string };
      expect(['aa', 'bb', 'cc'].map((b) => b.repeat(16))).toContain(identity.seedHex);
    }
  });
});

describe('AC-LEG-1: admins equal the manifest for every profile and group', () => {
  let factory: IDBFactory;
  beforeEach(() => {
    factory = new IDBFactory();
  });

  for (const [label, p] of profileFiles) {
    for (const group of p.groups) {
      it(`profile ${label} / ${group.name}: ${group.admins.length} admin(s)`, async () => {
        const read = await freshReader(factory);
        await seedStateStore(factory, stateRows(loadProfile(p.file)));
        const got = await read(group.id);
        expect(got).not.toBe('unknown');
        expect([...(got as string[])].sort()).toEqual([...group.admins].sort());
        expect(new Set(got as string[]).size).toBe((got as string[]).length);
      });
    }
  }

  it('the capture of 9eef568 stores only raw bytes (a re-capture that changes shape fails here)', () => {
    const shapes = new Set<string>();
    for (const [, p] of profileFiles) for (const [, v] of stateRows(loadProfile(p.file))) shapes.add(shapeOf(v));
    expect([...shapes]).toEqual(['bytes']);
    // Recorded for the reader of the test log: which shapes the capture contains.
    console.info(`[legacy fixture] stored shapes present: ${[...shapes].join(', ')}`);
  });

  it('the defensive {bytes} wrapper (derived by re-wrapping captured raw bytes; never written by 9eef568) decodes to the same admins', async () => {
    for (const [, p] of profileFiles) {
      for (const group of p.groups) {
        for (const wrap of [(b: Uint8Array) => b, (b: Uint8Array) => ({ bytes: b })]) {
          const f = new IDBFactory();
          const read = await freshReader(f);
          const rows = stateRows(loadProfile(p.file)).map(([k, v]) => {
            const bytes = v instanceof Uint8Array ? v : (v as { bytes: Uint8Array }).bytes;
            return [k, wrap(bytes)] as [string, unknown];
          });
          await seedStateStore(f, rows);
          const got = await read(group.id);
          expect([...(got as string[])].sort()).toEqual([...group.admins].sort());
        }
      }
    }
  });
});

describe('AC-LEG-4: decoding leaves few-groups-state byte-identical', () => {
  it('every fixture group, every profile', async () => {
    for (const [, p] of profileFiles) {
      const factory = new IDBFactory();
      const read = await freshReader(factory);
      await seedStateStore(factory, stateRows(loadProfile(p.file)));
      const before = await snapshotStateStore(factory);
      for (const group of p.groups) await read(group.id);
      await read('00'.repeat(32)); // a miss writes nothing either
      const after = await snapshotStateStore(factory);
      expect(after).toEqual(before);
      expect(before.length).toBeGreaterThan(0);
    }
  });

  it('does not create the database when it does not exist', async () => {
    const factory = new IDBFactory();
    const read = await freshReader(factory);
    expect(await read('ab'.repeat(16))).toBe('unknown');
    expect((await factory.databases()).map((d) => d.name)).not.toContain('few-groups-state');
  });
});
