// @vitest-environment node
/**
 * AC-LEG-2: readLegacyAdmins answers 'unknown' — and never throws — for a
 * missing state, a truncated or corrupt blob, a state in a foreign format and a
 * state without the group-data extension. Real fixture bytes are the base of
 * every case, so each negative differs from a decodable state by one change.
 */
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';
import { TlsReader } from '@/src/lib/marmot/legacy/tlsReader';
import { loadManifest, loadProfile, seedStateStore, stateRows } from './legacyFixture';

const manifest = loadManifest();
const profile = Object.values(manifest.profiles)[0];
const group = profile.groups.find((g) => g.admins.length >= 1) ?? profile.groups[0];

function legacyBytes(): Uint8Array {
  const row = stateRows(loadProfile(profile.file)).find(([k]) => k === group.id);
  if (!row) throw new Error('fixture row missing');
  const v = row[1];
  return v instanceof Uint8Array ? v : (v as { bytes: Uint8Array }).bytes;
}

async function readWith(rows: Array<[string, unknown]>, groupId: string) {
  const factory = new IDBFactory();
  vi.stubGlobal('indexedDB', factory);
  await seedStateStore(factory, rows);
  const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
  return readLegacyAdmins(groupId);
}

/** Walk the GroupContext; returns the offset of the extensions vector and of the first byte after the ratchet tree. */
function walk(b: Uint8Array): { extStart: number; extEnd: number; end: number } {
  let p = 4; // version, cipher suite
  const varint = () => {
    const first = b[p];
    const prefix = first >> 6;
    if (prefix === 0) return [first & 0x3f, 1] as const;
    if (prefix === 1) return [((first & 0x3f) << 8) | b[p + 1], 2] as const;
    return [(((first & 0x3f) << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0, 4] as const;
  };
  const vec = () => {
    const [len, n] = varint();
    const start = p + n;
    p = start + len;
    return start;
  };
  vec(); // group id
  p += 8; // epoch
  vec(); // tree hash
  vec(); // confirmed transcript hash
  const extStart = vec();
  const extEnd = p;
  vec(); // ratchet tree
  return { extStart, extEnd, end: p };
}

/** Offset of the 0xf2ee extension type, located by walking the extension list. */
function groupDataExtensionOffset(b: Uint8Array): number {
  const { extStart, extEnd } = walk(b);
  let p = extStart;
  while (p < extEnd) {
    const type = (b[p] << 8) | b[p + 1];
    if (type === 0xf2ee) return p;
    const first = b[p + 2];
    const prefix = first >> 6;
    const n = prefix === 0 ? 1 : prefix === 1 ? 2 : 4;
    let len = first & 0x3f;
    for (let i = 1; i < n; i++) len = len * 256 + b[p + 2 + i];
    p += 2 + n + len;
  }
  throw new Error('fixture has no group-data extension');
}

/** Offset of the first byte after the public group state (GroupContext + ratchet tree). */
function publicStateEnd(b: Uint8Array): number {
  return walk(b).end;
}

/** Minimal TLS builder for synthetic states (canonical 1-, 2- or 4-byte length varints). */
function vec(b: number[]): number[] {
  const n = b.length;
  if (n >= 0x4000) return [0x80 | (n >>> 24), (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff, ...b];
  return n < 64 ? [n, ...b] : [0x40 | (n >> 8), n & 0xff, ...b];
}
function syntheticState(groupIdHex: string, adminKeys: number[][]): Uint8Array {
  return syntheticStateWithData(groupIdHex, [0, 2, ...new Array(32).fill(7), ...vec([110]), ...vec([100]), ...vec(adminKeys.flat())]);
}
/** Well-formed outer structure (extensions vector, tree, private tail) around arbitrary group-data extension bytes. */
function syntheticStateWithData(groupIdHex: string, data: number[]): Uint8Array {
  const gid = [...Buffer.from(groupIdHex, 'hex')];
  const extensions = [0xf2, 0xee, ...vec(data)];
  const state = [0, 1, 0, 1, ...vec(gid), ...new Array(8).fill(0), ...vec([1]), ...vec([2]), ...vec(extensions), ...vec([9, 9]), 0xaa];
  return Uint8Array.from(state);
}

describe('AC-LEG-2: unreadable legacy state is unknown, never an exception', () => {
  it('pins the public-state layout of the fixture row so walk() cannot drift with the decoder model', () => {
    const full = legacyBytes();
    expect({ length: full.length, publicStateEnd: publicStateEnd(full) }).toEqual({ length: 4652, publicStateEnd: 1007 });
  });

  it('synthetic builder sanity: a state with one admin decodes to that admin', async () => {
    const gid = 'ab'.repeat(16);
    const key = new Array(32).fill(0x11);
    expect(await readWith([[gid, syntheticState(gid, [key])]], gid)).toEqual(['11'.repeat(32)]);
  });

  it("a decodable state with an empty admin list is 'unknown' (not [])", async () => {
    const gid = 'ab'.repeat(16);
    expect(await readWith([[gid, syntheticState(gid, [])]], gid)).toBe('unknown');
  });

  it('a length-preserving byte change inside the ratchet tree still returns the admins', async () => {
    const full = legacyBytes();
    const end = publicStateEnd(full);
    // The ratchet tree is the last vector of the public state; flip bytes strictly inside its content.
    const { extEnd } = walk(full);
    const treeLen = end - extEnd;
    expect(treeLen).toBeGreaterThan(8);
    const varintBytes = full[extEnd] >> 6 === 0 ? 1 : full[extEnd] >> 6 === 1 ? 2 : 4;
    const contentStart = extEnd + varintBytes;
    for (const at of new Set([contentStart, Math.floor((contentStart + end) / 2), end - 1])) {
      const c = full.slice();
      c[at] ^= 0xff;
      expect(c[at]).not.toBe(full[at]);
      const got = await readWith([[group.id, c]], group.id);
      expect([...(got as string[])].sort(), `flip at ${at}`).toEqual([...group.admins].sort());
    }
  });

  it('sanity: the unmodified fixture state decodes', async () => {
    expect(await readWith([[group.id, legacyBytes()]], group.id)).toEqual(expect.any(Array));
  });

  it('missing state entry (other keys present)', async () => {
    expect(await readWith([['f'.repeat(64), legacyBytes()]], group.id)).toBe('unknown');
  });

  it('missing database', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    expect(await readLegacyAdmins(group.id)).toBe('unknown');
  });

  it('database present but without the state object store', async () => {
    const factory = new IDBFactory();
    await new Promise<void>((res, rej) => {
      const req = factory.open('few-groups-state');
      req.onupgradeneeded = () => req.result.createObjectStore('other');
      req.onsuccess = () => {
        req.result.close();
        res();
      };
      req.onerror = () => rej(req.error);
    });
    vi.stubGlobal('indexedDB', factory);
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    expect(await readLegacyAdmins(group.id)).toBe('unknown');
  });

  it('no indexedDB at all', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    expect(await readLegacyAdmins(group.id)).toBe('unknown');
  });

  it('empty group id', async () => {
    expect(await readWith([[group.id, legacyBytes()]], '')).toBe('unknown');
  });

  it('every truncation inside the public group state is unknown', async () => {
    const full = legacyBytes();
    const end = publicStateEnd(full);
    expect(end).toBeLessThan(full.length);
    for (let cut = 0; cut <= end; cut++) {
      const got = await readWith([[group.id, full.slice(0, cut)]], group.id);
      expect(got, `cut at ${cut}/${full.length}`).toBe('unknown');
    }
  });

  it('a state stored under the wrong group id is not misattributed', async () => {
    const other = profile.groups.find((g) => g.id !== group.id);
    expect(other).toBeDefined();
    if (!other) return;
    expect(await readWith([[other.id, legacyBytes()]], other.id)).toBe('unknown');
  });

  it('corrupt blobs: random bytes, zeros, wrong protocol version, garbage lengths', async () => {
    const full = legacyBytes();
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array(64),
      new Uint8Array(full.length).fill(0xff),
      Uint8Array.from(full, (_, i) => (i * 131 + 7) & 0xff),
      (() => {
        const c = full.slice();
        c[1] = 2; // protocol version 2
        return c;
      })(),
      (() => {
        const c = full.slice();
        c[4] = 0xbf; // group id length prefix: 2-byte form claiming a huge length
        return c;
      })(),
    ];
    for (const bytes of cases) expect(await readWith([[group.id, bytes]], group.id)).toBe('unknown');
  });

  it('foreign formats: a JSON string, a number, a plain object, an array, null', async () => {
    for (const v of ['{"admins":[]}', 42, { admins: [] }, [1, 2, 3], null]) {
      expect(await readWith([[group.id, v]], group.id)).toBe('unknown');
    }
  });

  it('group-data extension absent: the extension list is rewritten without type 0xf2ee', async () => {
    const full = legacyBytes();
    // Locate the GroupContext extensions vector and replace the 0xf2ee type with an unrelated one.
    const found = groupDataExtensionOffset(full);
    expect(full[found]).toBe(0xf2);
    expect(full[found + 1]).toBe(0xee);
    const c = full.slice();
    c[found] = 0xf2;
    c[found + 1] = 0xef; // another private-use type: same structure, no group data
    expect(await readWith([[group.id, c]], group.id)).toBe('unknown');
  });

  describe('a group-data extension that is itself malformed is unknown (outer extensions vector, tree and tail well-formed)', () => {
    const gid = 'ab'.repeat(16);
    const head = [0, 2, ...new Array(32).fill(7)]; // version 2 + nostr_group_id
    const cases: Array<[string, number[]]> = [
      ['name length prefix exceeds the remaining extension bytes', [...head, 50, 1, 2, 3]],
      ['description length prefix exceeds the remaining extension bytes', [...head, ...vec([110]), 50, 1, 2, 3]],
      // 32 bytes present, 63 claimed: only the varBytes bound separates this from a decodable one-admin list.
      ['admin_pubkeys length prefix exceeds the remaining extension bytes', [...head, ...vec([110]), ...vec([100]), 63, ...new Array(32).fill(5)]],
      ['extension ends before the name field', [...head]],
    ];
    it.each(cases)('%s', async (_name, data) => {
      expect(await readWith([[gid, syntheticStateWithData(gid, data)]], gid)).toBe('unknown');
    });

    it.each([31, 33, 63])('admin_pubkeys of %i bytes (not a multiple of 32) is unknown', async (n) => {
      const data = [...head, ...vec([110]), ...vec([100]), ...vec(new Array(n).fill(0x11))];
      expect(await readWith([[gid, syntheticStateWithData(gid, data)]], gid)).toBe('unknown');
    });

    it('control: the same builder with a 32- and a 64-byte admin list decodes', async () => {
      for (const n of [32, 64]) {
        const data = [...head, ...vec([110]), ...vec([100]), ...vec(new Array(n).fill(0x11))];
        expect(await readWith([[gid, syntheticStateWithData(gid, data)]], gid)).toEqual(Array.from({ length: n / 32 }, () => '11'.repeat(32)));
      }
    });
  });

  it.each([0, 1, 3])('group-data version %i (anything but 2) is unknown', async (version) => {
    const full = legacyBytes();
    const found = groupDataExtensionOffset(full);
    const lenFirst = full[found + 2];
    const lenBytes = lenFirst >> 6 === 0 ? 1 : lenFirst >> 6 === 1 ? 2 : 4;
    const dataAt = found + 2 + lenBytes;
    expect((full[dataAt] << 8) | full[dataAt + 1]).toBe(2); // the fixture is version 2
    const c = full.slice();
    c[dataAt] = 0;
    c[dataAt + 1] = version;
    expect(await readWith([[group.id, c]], group.id)).toBe('unknown');
  });

  describe('non-canonical (overlong) varint length prefixes are unknown', () => {
    const gid = 'ab'.repeat(16);
    const gidBytes = [...Buffer.from(gid, 'hex')];
    /** A decodable synthetic state whose group-id length prefix is replaced by `prefix`. */
    const withGroupIdPrefix = (prefix: number[]) => {
      const ok = [...syntheticState(gid, [new Array(32).fill(0x11)])];
      const idLenAt = 4;
      expect(ok[idLenAt]).toBe(gidBytes.length); // canonical 1-byte prefix
      return Uint8Array.from([...ok.slice(0, idLenAt), ...prefix, ...ok.slice(idLenAt + 1)]);
    };
    const len = gidBytes.length; // 16
    it('control: the canonical 1-byte prefix decodes', async () => {
      expect(await readWith([[gid, withGroupIdPrefix([len])]], gid)).toEqual(['11'.repeat(32)]);
    });
    it.each([
      ['2-byte form of 16', [0x40, len]],
      ['2-byte form of 63 (just below 64)', [0x40, 63]],
      ['2-byte form of 0', [0x40, 0]],
      ['4-byte form of 16', [0x80, 0, 0, len]],
      ['4-byte form of 16383 (just below 16384)', [0x80, 0, 0x3f, 0xff]],
    ])('%s', async (_n, prefix) => {
      expect(await readWith([[gid, withGroupIdPrefix(prefix as number[])]], gid)).toBe('unknown');
    });

    it('TlsReader.varint thresholds: 63 / 16383 rejected, 64 / 16384 accepted in the long forms', () => {
      const read = (b: number[]) => new TlsReader(Uint8Array.from(b)).varint();
      expect(() => read([0x40, 0x3f])).toThrow();
      expect(read([0x40, 0x40])).toBe(64);
      expect(read([0x7f, 0xff])).toBe(16383);
      expect(() => read([0x80, 0x00, 0x3f, 0xff])).toThrow();
      expect(read([0x80, 0x00, 0x40, 0x00])).toBe(16384);
      expect(read([0x3f])).toBe(63);
    });
  });

  describe('ratchet-tree length prefix', () => {
    /** Rewrite the ratchet-tree length prefix in place (same width) to `value`. */
    function withTreeLength(full: Uint8Array, value: (orig: number, remainingAfterPrefix: number) => number): Uint8Array {
      const { extEnd, end } = walk(full);
      const first = full[extEnd];
      const width = first >> 6 === 0 ? 1 : first >> 6 === 1 ? 2 : 4;
      const orig = end - extEnd - width;
      const v = value(orig, full.length - (extEnd + width));
      const c = full.slice();
      for (let i = 0; i < width; i++) c[extEnd + i] = (v >>> (8 * (width - 1 - i))) & 0xff;
      c[extEnd] |= first & 0xc0;
      expect(width === 1 ? v < 64 : width === 2 ? v >= 64 && v < 0x4000 : v >= 0x4000, 'canonical width').toBe(true);
      return c;
    }

    it('a length that overruns the blob is unknown', async () => {
      const full = legacyBytes();
      for (const over of [1, 100]) {
        const c = withTreeLength(full, (_o, rest) => rest + over);
        expect(await readWith([[group.id, c]], group.id), `overrun by ${over}`).toBe('unknown');
      }
    });

    it('a length that consumes the rest of the blob (no private state) is unknown', async () => {
      const c = withTreeLength(legacyBytes(), (_o, rest) => rest);
      expect(await readWith([[group.id, c]], group.id)).toBe('unknown');
    });

    it('a wrong but in-range length (under-claim) still returns the GroupContext admins', async () => {
      const full = legacyBytes();
      for (const delta of [1, 100, 500]) {
        const c = withTreeLength(full, (o) => o - delta);
        const got = await readWith([[group.id, c]], group.id);
        expect([...(got as string[])].sort(), `under-claim by ${delta}`).toEqual([...group.admins].sort());
      }
    });
  });

  describe('resource caps', () => {
    const gid = 'ab'.repeat(16);
    const adminData = (n: number) => [0, 2, ...new Array(32).fill(7), ...vec([110]), ...vec([100]), ...vec(new Array(32 * n).fill(0x11))];

    it('1024 admins decode, 1025 are unknown', async () => {
      const ok = await readWith([[gid, syntheticStateWithData(gid, adminData(1024))]], gid);
      expect(ok).toHaveLength(1024);
      expect(await readWith([[gid, syntheticStateWithData(gid, adminData(1025))]], gid)).toBe('unknown');
    });

    it('an embedded group id longer than the expected one is unknown (not hex-encoded)', async () => {
      const big = Uint8Array.from([0, 1, 0, 1, ...vec(new Array(20000).fill(0xab)), ...new Array(8).fill(0), ...vec([1]), ...vec([2]), ...vec([]), ...vec([9]), 0xaa]);
      expect(await readWith([[gid, big]], gid)).toBe('unknown');
    });
  });

  it('a blob cut inside the private-state tail still returns the manifest admins', async () => {
    const full = legacyBytes();
    const end = publicStateEnd(full);
    expect(end).toBeLessThan(full.length);
    const cuts = new Set([end + 1, Math.floor((end + full.length) / 2), full.length - 1]);
    for (const cut of cuts) {
      const got = await readWith([[group.id, full.slice(0, cut)]], group.id);
      expect([...(got as string[])].sort(), `cut at ${cut}/${full.length}`).toEqual([...group.admins].sort());
    }
  });
});

describe("readLegacyAdmins separates a failed read ('unavailable') from nothing to read ('unknown')", () => {
  it("an open error that is not the missing-database abort is 'unavailable'", async () => {
    const open: Record<string, unknown> = { error: new Error('disk failure') };
    vi.stubGlobal('indexedDB', { open: () => open });
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    const p = readLegacyAdmins(group.id);
    (open.onerror as () => void)();
    expect(await p).toBe('unavailable');
  });

  it("a synchronous open failure is 'unavailable'", async () => {
    vi.stubGlobal('indexedDB', { open: () => { throw new Error('SecurityError'); } });
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    expect(await readLegacyAdmins(group.id)).toBe('unavailable');
  });
});

describe('readLegacyAdmins never hangs', () => {
  it('closes a connection that opens only after the timeout already settled', async () => {
    vi.useFakeTimers();
    try {
      const db = { transaction: vi.fn(), close: vi.fn() };
      const open: Record<string, unknown> = { result: db };
      vi.stubGlobal('indexedDB', { open: () => open });
      const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
      const { READ_TIMEOUT_MS } = await import('@/src/lib/marmot/legacy/readLegacyAdmins');
      const p = readLegacyAdmins(group.id);
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
      expect(await p).toBe('unavailable');
      expect(db.close).not.toHaveBeenCalled();
      (open.onsuccess as () => void)(); // the late open
      expect(db.close).toHaveBeenCalledTimes(1);
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles as 'unavailable' after the bounded timeout when IndexedDB never answers", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('indexedDB', { open: () => ({}) });
      const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
      const { READ_TIMEOUT_MS } = await import('@/src/lib/marmot/legacy/readLegacyAdmins');
      let result: unknown = 'pending';
      const p = readLegacyAdmins(group.id).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
      expect(result).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await p;
      expect(result).toBe('unavailable');
    } finally {
      vi.useRealTimers();
    }
  });

  it('versionchange: aborts the pending transaction, then closes the db, and settles as unavailable', async () => {
    const order: string[] = [];
    const tx: Record<string, unknown> = {
      objectStore: () => ({ get: () => ({}) }), // the get never answers
      abort: vi.fn(() => order.push('abort')),
    };
    const db: Record<string, unknown> = { transaction: () => tx, close: vi.fn(() => order.push('close')) };
    const open: Record<string, unknown> = { result: db };
    vi.stubGlobal('indexedDB', { open: () => open });
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    const p = readLegacyAdmins(group.id);
    await Promise.resolve();
    (open.onsuccess as () => void)();
    expect(typeof db.onversionchange).toBe('function');
    (db.onversionchange as () => void)();
    expect(await p).toBe('unavailable');
    expect(order).toEqual(['abort', 'close']);
  });

  it('timeout aborts the pending transaction before closing the db', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const tx: Record<string, unknown> = { objectStore: () => ({ get: () => ({}) }), abort: () => order.push('abort') };
      const db = { transaction: () => tx, close: () => order.push('close') };
      const open: Record<string, unknown> = { result: db };
      vi.stubGlobal('indexedDB', { open: () => open });
      const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
      const { READ_TIMEOUT_MS } = await import('@/src/lib/marmot/legacy/readLegacyAdmins');
      const p = readLegacyAdmins(group.id);
      await vi.advanceTimersByTimeAsync(0);
      (open.onsuccess as () => void)();
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
      expect(await p).toBe('unavailable');
      expect(order).toEqual(['abort', 'close']);
    } finally {
      vi.useRealTimers();
    }
  });

  // fake-indexeddb completes a get within the same task, so a genuinely stalled get cannot be
  // modelled; the two stub tests above pin the cancel path, this one pins that a competing
  // upgrade request is never left blocked by the reader.
  it('a second connection requesting an upgrade while the read is in flight proceeds', async () => {
    const factory = new IDBFactory();
    vi.stubGlobal('indexedDB', factory);
    await seedStateStore(factory, [[group.id, legacyBytes()]]);
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    const read = readLegacyAdmins(group.id);
    const upgraded = new Promise<number>((resolve, reject) => {
      const req = factory.open('few-groups-state', 2);
      req.onupgradeneeded = () => undefined;
      req.onsuccess = () => {
        const v = req.result.version;
        req.result.close();
        resolve(v);
      };
      req.onerror = () => reject(req.error);
    });
    expect(await upgraded).toBe(2);
    const got = await read; // either outcome is legitimate; it must settle, not hang
    expect(got === 'unknown' || got === 'unavailable' || Array.isArray(got)).toBe(true);
  });

  it("settles as 'unavailable' when the transaction aborts", async () => {
    const tx: Record<string, unknown> = {
      objectStore: () => ({ get: () => ({}) }),
    };
    const db = { transaction: () => tx, close: vi.fn() };
    const open: Record<string, unknown> = { result: db };
    vi.stubGlobal('indexedDB', { open: () => open });
    const { readLegacyAdmins } = await import('@/src/lib/marmot/legacy');
    const p = readLegacyAdmins(group.id);
    await Promise.resolve();
    (open.onsuccess as () => void)();
    (tx.onabort as () => void)();
    expect(await p).toBe('unavailable');
    expect(db.close).toHaveBeenCalled();
  });
});
