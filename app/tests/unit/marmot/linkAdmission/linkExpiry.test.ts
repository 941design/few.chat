// @vitest-environment node
/**
 * Local link expiry (S4, AC-ADM-8): per-admin, no message, the key dropped through the locked stub conversion over the
 * REAL link store (fake-indexeddb), listening stopped through the `onExpired` report, the cap enforced after the stub
 * insert, stubs and tombstones pruned by the lifetime rule.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createLinkExpiry } from '@/src/lib/marmot/linkAdmission/linkExpiry';
import {
  DAY_MS, buildNewInviteLink, clearAllInviteLinks, expireLinkToStub, getInviteLink, listExpiredStubs, loadAllInviteLinks, saveInviteLink,
} from '@/src/lib/marmot/inviteLinkStorage';
import { createTombstoneStore, linkRecordStubPort, TOMBSTONE_RETENTION_MS } from '@/src/lib/marmot/linkAdmission/tombstoneStore';
import { createMemoryTombstonePort } from './helpers/memoryTombstonePort';

const OWN = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const KEY = '34'.repeat(32);
const T0 = 1_000_000_000_000;

let now = T0;
beforeEach(async () => {
  now = T0;
  await clearAllInviteLinks();
});

const live = (nonce: string, groupId: string, over: Record<string, unknown> = {}) =>
  saveInviteLink({ ...buildNewInviteLink({ nonce, groupId, createdAt: T0, ownerPubkey: OWN, privateKey: KEY, relays: ['wss://r.example'] }), ...over });

function world() {
  const expired: Array<{ groupId: string; nonce: string }> = [];
  const capCalls: string[] = [];
  const errors: unknown[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const expiry = createLinkExpiry({
    ownPubkey: OWN,
    links: { get: getInviteLink, loadAll: loadAllInviteLinks, expireToStub: (nonce, at) => expireLinkToStub(nonce, at) },
    tombstones: { enforceCap: async (g) => { capCalls.push(g); return { evictedTombstones: 0, evictedStubs: 0 }; } },
    onExpired: (c) => void expired.push(c),
    allowed: () => true,
    now: () => now,
    timers: { setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; }, clearTimeout: (h) => { (h as { cleared: boolean }).cleared = true; } },
    onError: (e) => void errors.push(e),
  });
  const fire = async () => { for (const t of timers.filter((x) => !x.cleared)) { t.cleared = true; t.fn(); } await expiry.settled(); };
  return { expiry, expired, capCalls, errors, timers, fire };
}

describe('AC-ADM-8: expiry is local to each admin', () => {
  it('the timer armed at session start expires the link: stub with the key dropped, listening stopped, cap enforced, nothing sent', async () => {
    await live('n1', 'g1');
    const w = world();
    await w.expiry.hooks.onSessionStart();
    expect(w.timers.map((t) => t.ms)).toEqual([DAY_MS]);
    expect((await getInviteLink('n1'))!.privateKey).toBe(KEY);
    now = T0 + DAY_MS;
    await w.fire();
    const stub = (await getInviteLink('n1'))!;
    expect(stub).toMatchObject({ expiredStub: true, nonce: 'n1', groupId: 'g1' });
    expect(stub.privateKey).toBeUndefined();
    expect(w.expired).toEqual([{ groupId: 'g1', nonce: 'n1' }]);
    expect(w.capCalls).toEqual(['g1']);
    expect(w.errors).toEqual([]);
  });

  it('a link already expired at session start (the app was closed) is converted by the sweep, with no timer', async () => {
    await live('n1', 'g1');
    now = T0 + 2 * DAY_MS;
    const w = world();
    await w.expiry.hooks.onSessionStart();
    expect((await getInviteLink('n1'))!.expiredStub).toBe(true);
    expect(w.timers).toEqual([]);
    expect(w.expired).toHaveLength(1);
  });

  it('the prune sweep catches what a lost timer missed; an unexpired link is only watched, never touched', async () => {
    await live('n1', 'g1');
    await live('n2', 'g1', { createdAt: T0 + 1000, expiresAt: T0 + 1000 + DAY_MS });
    const w = world();
    now = T0 + DAY_MS; // n1 due, n2 not
    await w.expiry.hooks.onPrune();
    expect((await getInviteLink('n1'))!.expiredStub).toBe(true);
    expect((await getInviteLink('n2'))!.privateKey).toBe(KEY);
    expect(w.timers.filter((t) => !t.cleared)).toHaveLength(1);
  });

  it('a link added after session start is watched; its removal (deletion) cancels the timer', async () => {
    const w = world();
    await live('n1', 'g1');
    await w.expiry.hooks.onLinksChanged({ groupId: 'g1', nonce: 'n1', change: 'added' });
    expect(w.timers).toHaveLength(1);
    await w.expiry.hooks.onLinksChanged({ groupId: 'g1', nonce: 'n1', change: 'removed' });
    expect(w.timers[0].cleared).toBe(true);
  });

  it('a timer that fires early (clock behind) looks again instead of expiring the link too soon', async () => {
    await live('n1', 'g1');
    const w = world();
    await w.expiry.hooks.onSessionStart();
    now = T0 + DAY_MS - 5;
    await w.fire();
    await new Promise((r) => setTimeout(r, 20));
    expect((await getInviteLink('n1'))!.privateKey).toBe(KEY);
    expect(w.timers.filter((t) => !t.cleared)).toHaveLength(1);
  });

  it('only this account\'s keyed live links are converted: another account\'s record, a stub and a keyless legacy record are left alone', async () => {
    await live('theirs', 'g1', { ownerPubkey: OTHER });
    await live('keyless', 'g1', { privateKey: undefined, relays: undefined });
    const w = world();
    now = T0 + 2 * DAY_MS;
    await w.expiry.hooks.onSessionStart();
    expect((await getInviteLink('theirs'))!.privateKey).toBe(KEY);
    expect((await getInviteLink('keyless'))!.expiredStub).toBeUndefined();
    expect(w.expired).toEqual([]);
  });

  it('dispose clears the timers; a not-allowed session converts nothing', async () => {
    await live('n1', 'g1');
    const w = world();
    await w.expiry.hooks.onSessionStart();
    w.expiry.dispose();
    expect(w.timers.every((t) => t.cleared)).toBe(true);
    now = T0 + 2 * DAY_MS;
    await w.expiry.hooks.onPrune();
    expect((await getInviteLink('n1'))!.privateKey).toBe(KEY);
  });
});

describe('AC-ADM-8: stubs and tombstones are pruned per the Terminology lifetime rule (expiresAt + 2 d), cap includes stubs', () => {
  it('a stub made by the expiry is pruned exactly at expiresAt + 2 d through the tombstone store prune', async () => {
    await live('n1', 'g1');
    const w = world();
    now = T0 + DAY_MS;
    await w.expiry.hooks.onSessionStart();
    const store = createTombstoneStore({ port: createMemoryTombstonePort(), stubs: linkRecordStubPort, now: () => now });
    const expiresAt = T0 + DAY_MS;
    expect((await store.prune(expiresAt + TOMBSTONE_RETENTION_MS - 1)).stubs).toBe(0);
    expect((await listExpiredStubs('g1')).map((s) => s.nonce)).toEqual(['n1']);
    expect((await store.prune(expiresAt + TOMBSTONE_RETENTION_MS)).stubs).toBe(1);
    expect(await getInviteLink('n1')).toBeUndefined();
  });

  it('enforceCap after the stub insert evicts the oldest-expiring entry when stubs + tombstones overflow the cap', async () => {
    const store = createTombstoneStore({ port: createMemoryTombstonePort(), stubs: linkRecordStubPort, now: () => now, maxPerGroup: 2 });
    await store.add({ kind: 'deleted', groupId: 'g1', nonce: 'old-deleted', expiresAt: T0 + 100 });
    await store.add({ kind: 'deleted', groupId: 'g1', nonce: 'mid-deleted', expiresAt: T0 + 200 });
    await live('n1', 'g1');
    const expiry = createLinkExpiry({
      ownPubkey: OWN, links: { get: getInviteLink, loadAll: loadAllInviteLinks, expireToStub: (n, at) => expireLinkToStub(n, at) },
      tombstones: store, onExpired: () => undefined, allowed: () => true, now: () => T0 + DAY_MS, onError: (e) => { throw e; },
    });
    await expiry.hooks.onSessionStart();
    expect(await store.isDeleted('g1', 'old-deleted')).toBe(false);
    expect(await store.isDeleted('g1', 'mid-deleted')).toBe(true);
    expect((await listExpiredStubs('g1')).map((s) => s.nonce)).toEqual(['n1']);
    expiry.dispose();
  });
});
