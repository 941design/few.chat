/**
 * S8 link-records store: LinkRecord seam (AC-KEY-4, AC-CHAN-6).
 * Runs against REAL IndexedDB (fake-indexeddb), not a mocked idb-keyval, so
 * persistence-across-reload and wipe behaviour are exercised for real.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fc from 'fast-check';
import { createStore, set as idbSet, get as idbGet } from 'idb-keyval';
import { EXPIRED_STUB_RETENTION_MS } from '@/src/lib/marmot/inviteLinkStorage';
import type { LinkRecord, ExpiredLinkStub } from '@/src/lib/marmot/inviteLinkStorage';

type Mod = typeof import('@/src/lib/marmot/inviteLinkStorage');
let m: Mod;

const NONCE = 'a'.repeat(32);
const KEY = 'ab'.repeat(32);
const MAKER = 'cd'.repeat(32);
const RECEIVER = 'ef'.repeat(32);
const RELAYS = ['wss://r1.example', 'wss://r2.example'];

async function load(): Promise<Mod> {
  vi.resetModules(); // simulates a page reload: fresh module state, same IndexedDB
  return import('@/src/lib/marmot/inviteLinkStorage');
}

beforeEach(async () => {
  m = await load();
  await m.clearAllInviteLinks();
});

describe('AC-KEY-4: maker record fields persist across reload', () => {
  it('stores groupId, nonce, createdAt, expiresAt, privateKey, relays, makerPubkey (lowercase)', async () => {
    const link = m.buildNewInviteLink({
      nonce: NONCE, groupId: 'g1', createdAt: 5_000, ownerPubkey: MAKER.toUpperCase(),
      privateKey: KEY.toUpperCase(), relays: RELAYS,
    });
    await m.saveInviteLink(link);

    const reloaded = await load();
    const got = await reloaded.getInviteLink(NONCE);
    expect(got).toMatchObject({
      groupId: 'g1', nonce: NONCE, createdAt: 5_000, expiresAt: 5_000 + m.DAY_MS,
      privateKey: KEY, relays: RELAYS, makerPubkey: MAKER,
    });
  });

  it('a legacy record without the new fields still loads and evaluates expiry', async () => {
    const legacy = { nonce: 'legacy', groupId: 'g1', ownerPubkey: MAKER, createdAt: 1_000, muted: false };
    await idbSet('legacy', legacy, createStore('few-invite-links', 'links'));
    const reloaded = await load();
    const got = await reloaded.getInviteLink('legacy');
    expect(got).toEqual(legacy);
    expect(got?.privateKey).toBeUndefined();
    expect(reloaded.isExpired(got!, 1_000 + m.DAY_MS)).toBe(true);
    expect((await reloaded.loadInviteLinks('g1')).map((l) => l.nonce)).toEqual(['legacy']);
  });
});

const numLike = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 4e12 }) },
  { weight: 1, arbitrary: fc.constantFrom(NaN, Infinity, -Infinity, -1, 1.5, '1000' as unknown as number) },
);

describe('replicated record (co-admin side)', () => {
  const base = {
    nonce: NONCE, groupId: 'g1', createdAt: 10_000, expiresAt: 10_000 + 86_400_000,
    privateKey: KEY, relays: RELAYS, makerPubkey: MAKER.toUpperCase(), receiverPubkey: RECEIVER,
  };

  it('keeps ownerPubkey as the receiving account so ownerPubkey-scoped readers show it', () => {
    const rec = m.buildReplicatedLinkRecord({ ...base, receivedAt: 20_000 })!;
    expect(rec.ownerPubkey).toBe(RECEIVER);
    expect(rec.makerPubkey).toBe(MAKER);
    expect(rec).toMatchObject({ usageCount: 0, muted: false, expiryNotified: true, expiryAcknowledged: true });
    expect(rec.label).toBeUndefined();
  });

  it('is visible to the unreadStore owner scope on the co-admin', async () => {
    const unread = await import('@/src/lib/unreadStore');
    const rec = m.buildReplicatedLinkRecord({ ...base, receivedAt: 20_000 })!;
    await m.insertLinkRecordIfAbsent(rec);
    unread.scopeInviteExpiriesToOwner(RECEIVER, ['g1']);
    const scope = unread.captureInviteExpiryScope()!;
    const stored = (await m.getInviteLink(NONCE))!;
    expect(scope.accepts(stored)).toBe(true);
    // a record owned by the maker would NOT be visible to the co-admin scope
    expect(scope.accepts({ groupId: 'g1', ownerPubkey: MAKER })).toBe(false);
    unread.scopeInviteExpiriesToOwner(null, []);
  });

  it('rejects when the clamped expiry is already past', () => {
    expect(m.buildReplicatedLinkRecord({ ...base, receivedAt: base.createdAt + m.DAY_MS })).toBeNull();
  });

  it('rejects NaN, Infinity, numeric strings and negative timestamps', () => {
    const bad: unknown[] = [NaN, Infinity, -Infinity, '30000', 1.5, -1];
    for (const field of ['createdAt', 'expiresAt', 'receivedAt'] as const) {
      for (const v of bad) {
        const params = { ...base, receivedAt: 20_000, [field]: v } as Parameters<Mod['buildReplicatedLinkRecord']>[0];
        expect(m.buildReplicatedLinkRecord(params), `${field}=${String(v)}`).toBeNull();
      }
    }
    // negative but safe integers: clamp keeps expiry <= receivedAt, so rejected too
    expect(m.buildReplicatedLinkRecord({ ...base, createdAt: -5_000_000_000, expiresAt: -1, receivedAt: 20_000 })).toBeNull();
  });

  it('property: replicated expiresAt <= min(createdAt, receivedAt) + 24h, and never extended', () => {
    fc.assert(fc.property(
      numLike, numLike, numLike,
      (createdAt, expiresAt, receivedAt) => {
        const allSafe = [createdAt, expiresAt, receivedAt].every((v) => Number.isSafeInteger(v) && (v as number) >= 0);
        if (!allSafe) {
          expect(m.buildReplicatedLinkRecord({ ...base, createdAt, expiresAt, receivedAt } as never)).toBeNull();
          return;
        }
        const rec = m.buildReplicatedLinkRecord({ ...base, createdAt: createdAt as number, expiresAt: expiresAt as number, receivedAt: receivedAt as number });
        const bound = Math.min(createdAt as number, receivedAt as number) + m.DAY_MS;
        if (rec) {
          expect(rec.expiresAt).toBeLessThanOrEqual(bound);
          expect(rec.expiresAt).toBeLessThanOrEqual(expiresAt as number);
          expect(rec.expiresAt).toBeGreaterThan(receivedAt);
        } else {
          expect(Math.min(expiresAt as number, bound)).toBeLessThanOrEqual(receivedAt as number);
        }
      },
    ));
  });
});

describe('replicated builders treat every wire field as untrusted (null, never throw)', () => {
  const base = {
    nonce: NONCE, groupId: 'g1', createdAt: 10_000, expiresAt: 10_000 + 86_400_000,
    privateKey: KEY, relays: RELAYS, makerPubkey: MAKER, receiverPubkey: RECEIVER, receivedAt: 20_000,
  };
  const build = (over: Record<string, unknown>) => m.buildReplicatedLinkRecord({ ...base, ...over } as never);
  const badHex: unknown[] = [undefined, null, 5, {}, '', 'ab', 'zz'.repeat(32), KEY + 'a', ` ${KEY}`];

  it('lowercases valid hex fields', () => {
    const rec = build({ privateKey: KEY.toUpperCase(), makerPubkey: MAKER.toUpperCase(), receiverPubkey: RECEIVER.toUpperCase() })!;
    expect(rec).toMatchObject({ privateKey: KEY, makerPubkey: MAKER, ownerPubkey: RECEIVER });
  });

  for (const field of ['privateKey', 'makerPubkey', 'receiverPubkey'] as const) {
    it(`rejects a malformed ${field}`, () => {
      for (const v of badHex) expect(build({ [field]: v }), `${field}=${String(v)}`).toBeNull();
    });
  }

  for (const field of ['groupId', 'nonce'] as const) {
    it(`rejects an empty or non-string ${field}`, () => {
      for (const v of ['', undefined, null, 7, {}]) expect(build({ [field]: v }), `${field}=${String(v)}`).toBeNull();
    });
  }

  it('rejects malformed relays and accepts a bounded ws/wss list', () => {
    const tooMany = Array.from({ length: m.MAX_REPLICATED_RELAYS + 1 }, (_, i) => `wss://r${i}.example`);
    const tooLong = `wss://${'a'.repeat(m.MAX_REPLICATED_RELAY_URL_LENGTH)}.example`;
    const bad: unknown[] = [
      undefined, null, 'wss://r.example', {}, [1], [null], [''], ['https://r.example'], ['http://r.example'],
      ['not a url'], ['wss://'], ['javascript:alert(1)'], [...RELAYS, 5], tooMany, [tooLong],
    ];
    for (const v of bad) expect(build({ relays: v }), JSON.stringify(v)?.slice(0, 60)).toBeNull();
    expect(build({ relays: [] })?.relays).toEqual([]);
    expect(build({ relays: ['ws://localhost:7777', 'wss://r.example'] })?.relays).toEqual(['ws://localhost:7777', 'wss://r.example']);
    expect(build({ relays: tooMany.slice(0, m.MAX_REPLICATED_RELAYS) })).not.toBeNull();
  });

  describe('buildReplicatedExpiredStub', () => {
    const sbase = { nonce: NONCE, groupId: 'g1', createdAt: 10_000, expiresAt: 10_000 + 86_400_000, makerPubkey: MAKER, receiverPubkey: RECEIVER, receivedAt: 20_000 };
    const sbuild = (over: Record<string, unknown>) => m.buildReplicatedExpiredStub({ ...sbase, ...over } as never);

    it('builds a keyless, relay-less stub owned by the receiver', () => {
      const stub = sbuild({ makerPubkey: MAKER.toUpperCase() })!;
      expect(stub).toMatchObject({ expiredStub: true, ownerPubkey: RECEIVER, makerPubkey: MAKER, groupId: 'g1', nonce: NONCE });
      expect(stub.privateKey).toBeUndefined();
      expect(stub.relays).toBeUndefined();
    });

    it('accepts an already-past clamped expiry (a stub is expired by definition) but still clamps it', () => {
      const stub = sbuild({ receivedAt: sbase.createdAt + m.DAY_MS * 5, expiresAt: sbase.createdAt + m.DAY_MS * 9 })!;
      expect(stub.expiresAt).toBe(sbase.createdAt + m.DAY_MS);
    });

    it('rejects non-safe-integer and negative timestamps', () => {
      for (const field of ['createdAt', 'expiresAt', 'receivedAt']) {
        for (const v of [NaN, Infinity, -Infinity, '30000', 1.5, -1]) expect(sbuild({ [field]: v }), `${field}=${String(v)}`).toBeNull();
      }
    });

    it('rejects malformed identity fields; makerPubkey is optional but validated if present', () => {
      for (const field of ['groupId', 'nonce']) for (const v of ['', undefined, 7]) expect(sbuild({ [field]: v })).toBeNull();
      for (const v of badHex) expect(sbuild({ receiverPubkey: v }), String(v)).toBeNull();
      for (const v of badHex) expect(sbuild({ makerPubkey: v }) === null, String(v)).toBe(v !== undefined);
      expect(sbuild({ makerPubkey: undefined })).not.toBeNull();
    });

    it('property: stub expiresAt <= min(createdAt, receivedAt) + 24h and never extended; invalid timestamps give null', () => {
      fc.assert(fc.property(numLike, numLike, numLike, (createdAt, expiresAt, receivedAt) => {
        const allSafe = [createdAt, expiresAt, receivedAt].every((v) => Number.isSafeInteger(v) && (v as number) >= 0);
        const stub = sbuild({ createdAt, expiresAt, receivedAt });
        if (!allSafe) {
          expect(stub).toBeNull();
          return;
        }
        expect(stub).not.toBeNull();
        expect(stub!.expiresAt).toBeLessThanOrEqual(Math.min(createdAt as number, receivedAt as number) + m.DAY_MS);
        expect(stub!.expiresAt).toBeLessThanOrEqual(expiresAt as number);
      }));
    });
  });
});

describe('expired stubs are expired whatever their expiresAt (D-S8)', () => {
  it('a stub with a future expiresAt is still expired; a live record with it is not', () => {
    const stub = m.buildExpiredStub({ nonce: NONCE, groupId: 'g1', createdAt: 1, expiresAt: 10_000_000 });
    expect(m.isExpired(stub, 5)).toBe(true);
    const live = m.buildNewInviteLink({ nonce: 'n3', groupId: 'g1', createdAt: 1 });
    expect(m.isExpired(live, 5)).toBe(false);
  });
});

describe('insert-only (never re-insert or re-date a nonce)', () => {
  it('second insert of a live record is a no-op and leaves the first byte-identical', async () => {
    const first = m.buildNewInviteLink({ nonce: NONCE, groupId: 'g1', createdAt: 1, privateKey: KEY, relays: RELAYS, makerPubkey: MAKER });
    const later = { ...first, groupId: 'g2', createdAt: 999, expiresAt: 999 + m.DAY_MS, privateKey: 'ff'.repeat(32) };
    expect(await m.insertLinkRecordIfAbsent(first)).toBe('inserted');
    expect(await m.insertLinkRecordIfAbsent(later)).toBe('exists-conflict');
    expect(await m.insertLinkRecordIfAbsent({ ...first, createdAt: 999 })).toBe('exists-same');
    expect(await m.getInviteLink(NONCE)).toEqual(first);
  });

  it('a stub is never re-dated and never replaces a live record', async () => {
    const stub = m.buildExpiredStub({ nonce: NONCE, groupId: 'g1', createdAt: 1, expiresAt: 100 });
    expect(m.isExpiredStub(stub)).toBe(true);
    expect(stub.privateKey).toBeUndefined();
    expect(await m.insertExpiredStubIfAbsent(stub)).toBe('inserted');
    const redated = m.buildExpiredStub({ nonce: NONCE, groupId: 'g1', createdAt: 5_000, expiresAt: 9_999 });
    expect(await m.insertExpiredStubIfAbsent(redated)).toBe('exists-same');
    expect(await m.insertLinkRecordIfAbsent(m.buildNewInviteLink({ nonce: NONCE, groupId: 'g1', createdAt: 7, privateKey: KEY }))).toBe('exists-same');
    expect(await m.insertLinkRecordIfAbsent(m.buildNewInviteLink({ nonce: NONCE, groupId: 'g9', createdAt: 7, privateKey: KEY }))).toBe('exists-conflict');
    expect(await m.getInviteLink(NONCE)).toEqual(stub);

    const live = m.buildNewInviteLink({ nonce: 'n2', groupId: 'g1', createdAt: 1, privateKey: KEY });
    await m.insertLinkRecordIfAbsent(live);
    expect(await m.insertExpiredStubIfAbsent(m.buildExpiredStub({ nonce: 'n2', groupId: 'g1', createdAt: 1, expiresAt: 2 }))).toBe('exists-same');
    expect(await m.insertExpiredStubIfAbsent(m.buildExpiredStub({ nonce: 'n2', groupId: 'g2', createdAt: 1, expiresAt: 2 }))).toBe('exists-conflict');
    expect((await m.getInviteLink('n2'))?.privateKey).toBe(KEY);
  });

  it('concurrent inserts of one nonce yield exactly one winner', async () => {
    const mk = (createdAt: number) => m.buildNewInviteLink({ nonce: NONCE, groupId: 'g1', createdAt });
    const outcomes = await Promise.all([1, 2, 3, 4].map((t) => m.insertLinkRecordIfAbsent(mk(t))));
    expect(outcomes.filter((o) => o === 'inserted')).toHaveLength(1);
  });

  it('an allowed() predicate returning false writes nothing, including behind a queued clear', async () => {
    const link = m.buildNewInviteLink({ nonce: NONCE, groupId: 'g1', createdAt: 1, privateKey: KEY });
    expect(await m.insertLinkRecordIfAbsent(link, () => false)).toBe('not-allowed');
    expect(await m.getInviteLink(NONCE)).toBeUndefined();

    // Session-generation guard: the insert is queued behind a clear; the session ends before the lock body runs.
    let live = true;
    const clearing = m.clearAllInviteLinks();
    const queued = m.insertLinkRecordIfAbsent(link, () => live);
    live = false;
    expect(await queued).toBe('not-allowed');
    await clearing;
    expect(await m.getInviteLink(NONCE)).toBeUndefined();
    expect(await m.insertExpiredStubIfAbsent(m.buildExpiredStub({ nonce: 'n5', groupId: 'g1', createdAt: 1, expiresAt: 2 }), () => false)).toBe('not-allowed');
    expect(await m.getInviteLink('n5')).toBeUndefined();
  });

  it('cross-tab: two module instances racing on one nonce still yield exactly one winner', async () => {
    const other = await load(); // second module instance: separate nonceLocks, same IndexedDB (a second tab)
    const mk = (createdAt: number) => m.buildNewInviteLink({ nonce: 'xtab', groupId: 'g1', createdAt, privateKey: KEY });
    const outcomes = await Promise.all([
      m.insertLinkRecordIfAbsent(mk(1)), other.insertLinkRecordIfAbsent(mk(2)),
      m.insertLinkRecordIfAbsent(mk(3)), other.insertLinkRecordIfAbsent(mk(4)),
    ]);
    expect(outcomes.filter((o) => o === 'inserted')).toHaveLength(1);
    const stored = await m.getInviteLink('xtab');
    expect([1, 2, 3, 4]).toContain(stored!.createdAt);
  });

  it('stub retention is expiresAt + 2 days and the seam types line up', () => {
    expect(EXPIRED_STUB_RETENTION_MS).toBe(2 * 86_400_000);
    const stub: ExpiredLinkStub = m.buildExpiredStub({ nonce: NONCE, groupId: 'g1', createdAt: 1, expiresAt: 100 });
    const asRecord: LinkRecord = stub;
    expect(asRecord.expiredStub).toBe(true);
  });

  it('stub persists across reload', async () => {
    await m.insertExpiredStubIfAbsent(m.buildExpiredStub({ nonce: NONCE, groupId: 'g1', createdAt: 1, expiresAt: 100 }));
    const reloaded = await load();
    expect((await reloaded.getInviteLink(NONCE))?.expiredStub).toBe(true);
  });
});

describe('wipe fan-out: the private key does not survive a wipe', () => {
  async function seed() {
    await m.saveInviteLink(m.buildNewInviteLink({ nonce: 'n1', groupId: 'g1', createdAt: 1, privateKey: KEY, relays: RELAYS, makerPubkey: MAKER }));
    await m.saveInviteLink(m.buildNewInviteLink({ nonce: 'n2', groupId: 'g2', createdAt: 1, privateKey: KEY, relays: RELAYS, makerPubkey: MAKER }));
  }
  const raw = (n: string) => idbGet(n, createStore('few-invite-links', 'links'));

  it('clearAllInviteLinks (account wipe site) removes keyed records', async () => {
    await seed();
    await m.clearAllInviteLinks();
    expect(await raw('n1')).toBeUndefined();
    expect(await raw('n2')).toBeUndefined();
  });

  it('clearInviteLinksForGroup (group purge site) removes only that group', async () => {
    await seed();
    await m.clearInviteLinksForGroup('g1');
    expect(await raw('n1')).toBeUndefined();
    expect((await raw('n2') as { privateKey: string }).privateKey).toBe(KEY);
  });

  it('the session purge (groupSessionStores.clearAllGroupData) removes link records and private keys', async () => {
    await seed();
    const { clearAllGroupData } = await import('@/src/lib/marmot/groupSessionStores');
    await clearAllGroupData(RECEIVER);
    expect(await raw('n1')).toBeUndefined();
    expect(await raw('n2')).toBeUndefined();
  });
});
