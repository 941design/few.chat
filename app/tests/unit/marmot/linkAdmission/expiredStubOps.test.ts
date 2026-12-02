/**
 * S9 additions to the link-records module (D-S8): the exported functions through which the tombstone store lists,
 * evicts and prunes expired-record stubs. They must only ever touch a record still flagged `expiredStub`.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DAY_MS,
  EXPIRED_STUB_RETENTION_MS,
  buildExpiredStub,
  buildNewInviteLink,
  clearAllInviteLinks,
  expireLinkToStub,
  getInviteLink,
  incrementInviteLinkUsage,
  updateInviteLinkLabel,
  insertExpiredStubIfAbsent,
  listExpiredStubs,
  pruneExpiredStubs,
  removeExpiredStub,
  saveInviteLink,
} from '@/src/lib/marmot/inviteLinkStorage';
import { TOMBSTONE_RETENTION_MS } from '@/src/lib/marmot/linkAdmission/tombstoneStore';

const T0 = 1_000_000_000;
const KEY = 'ab'.repeat(32);

const stub = (nonce: string, groupId: string, expiresAt: number) =>
  insertExpiredStubIfAbsent(buildExpiredStub({ nonce, groupId, createdAt: expiresAt - DAY_MS, expiresAt }));
const live = (nonce: string, groupId: string, createdAt: number) =>
  saveInviteLink(buildNewInviteLink({ nonce, groupId, createdAt, privateKey: KEY, relays: ['wss://r.example'] }));

beforeEach(async () => {
  await clearAllInviteLinks();
});

describe('listExpiredStubs', () => {
  it('lists stubs only (never live records), optionally for one group', async () => {
    await stub('s1', 'g1', T0 + 1);
    await stub('s2', 'g2', T0 + 2);
    await live('l1', 'g1', T0);
    expect((await listExpiredStubs()).map((s) => s.nonce).sort()).toEqual(['s1', 's2']);
    expect(await listExpiredStubs('g1')).toEqual([{ nonce: 's1', groupId: 'g1', expiresAt: T0 + 1 }]);
    expect(await listExpiredStubs('none')).toEqual([]);
  });

  it('exposes no key material', async () => {
    await stub('s1', 'g1', T0);
    expect(JSON.stringify(await listExpiredStubs())).not.toContain(KEY);
  });
});

describe('removeExpiredStub', () => {
  it('removes a stub and reports it', async () => {
    await stub('s1', 'g1', T0);
    expect(await removeExpiredStub('s1')).toBe(true);
    expect(await getInviteLink('s1')).toBeUndefined();
  });

  it('refuses a live record: it stays, key and all', async () => {
    await live('l1', 'g1', T0);
    expect(await removeExpiredStub('l1')).toBe(false);
    expect(await getInviteLink('l1')).toMatchObject({ nonce: 'l1', privateKey: KEY });
  });

  it('resolves false for an unknown nonce', async () => {
    expect(await removeExpiredStub('nope')).toBe(false);
  });
});

describe('pruneExpiredStubs', () => {
  it('the stub lifetime is the tombstone lifetime: one constant, 2 days', () => {
    expect(EXPIRED_STUB_RETENTION_MS).toBe(2 * DAY_MS);
    expect(TOMBSTONE_RETENTION_MS).toBe(EXPIRED_STUB_RETENTION_MS);
  });

  it('removes a stub at exactly expiresAt + 2 d, not before; leaves live records alone however old', async () => {
    await stub('s1', 'g1', T0);
    await stub('s2', 'g2', T0 + 1000);
    await live('old-live', 'g1', T0 - 30 * DAY_MS);
    expect(await pruneExpiredStubs(T0 + EXPIRED_STUB_RETENTION_MS - 1)).toBe(0);
    expect(await pruneExpiredStubs(T0 + EXPIRED_STUB_RETENTION_MS)).toBe(1);
    expect(await getInviteLink('s1')).toBeUndefined();
    expect(await getInviteLink('s2')).toBeDefined();
    expect(await getInviteLink('old-live')).toBeDefined();
    expect(await pruneExpiredStubs(T0 + 1000 + EXPIRED_STUB_RETENTION_MS)).toBe(1);
  });
});

describe('expireLinkToStub (AC-ADM-8, D-S8): the locked live-record -> stub conversion', () => {
  it('drops the private key and relays, keeps expiresAt, usageCount and label, and flags the record a stub', async () => {
    await live('n1', 'g1', T0);
    await incrementInviteLinkUsage('n1');
    await incrementInviteLinkUsage('n1');
    await updateInviteLinkLabel('n1', 'Team');
    const before = (await getInviteLink('n1'))!;
    const result = await expireLinkToStub('n1', T0 + DAY_MS);
    expect(result).toEqual({ groupId: 'g1', nonce: 'n1', expiresAt: T0 + DAY_MS });
    const after = (await getInviteLink('n1'))!;
    expect(after.expiredStub).toBe(true);
    expect(after.privateKey).toBeUndefined();
    expect(after.relays).toBeUndefined();
    expect(after).toMatchObject({ expiresAt: before.expiresAt, usageCount: 2, label: 'Team', groupId: 'g1', nonce: 'n1' });
    expect(JSON.stringify(after)).not.toContain(KEY);
    expect((await listExpiredStubs('g1')).map((s) => s.nonce)).toEqual(['n1']);
  });

  it('leaves a link that has not expired yet, a stub, and a missing record untouched', async () => {
    await live('n1', 'g1', T0);
    expect(await expireLinkToStub('n1', T0 + DAY_MS - 1)).toBeUndefined();
    expect((await getInviteLink('n1'))!.privateKey).toBe(KEY);
    await stub('s1', 'g1', T0);
    const before = await getInviteLink('s1');
    expect(await expireLinkToStub('s1', T0 + 10 * DAY_MS)).toBeUndefined();
    expect(await getInviteLink('s1')).toEqual(before);
    expect(await expireLinkToStub('missing', T0 + 10 * DAY_MS)).toBeUndefined();
  });

  it('is idempotent and never re-dates the stub', async () => {
    await live('n1', 'g1', T0);
    expect(await expireLinkToStub('n1', T0 + DAY_MS)).toBeDefined();
    const first = await getInviteLink('n1');
    expect(await expireLinkToStub('n1', T0 + 5 * DAY_MS)).toBeUndefined();
    expect(await getInviteLink('n1')).toEqual(first);
  });

  it('refuses (writes nothing) when allowed() says the session is gone', async () => {
    await live('n1', 'g1', T0);
    expect(await expireLinkToStub('n1', T0 + DAY_MS, () => false)).toBeUndefined();
    expect((await getInviteLink('n1'))!.privateKey).toBe(KEY);
  });

  it('runs under the per-nonce lock: a concurrent usage increment is not lost', async () => {
    await live('n1', 'g1', T0);
    await Promise.all([incrementInviteLinkUsage('n1'), expireLinkToStub('n1', T0 + DAY_MS), incrementInviteLinkUsage('n1')]);
    const after = (await getInviteLink('n1'))!;
    expect(after.expiredStub).toBe(true);
    expect(after.usageCount).toBe(2);
  });
});
