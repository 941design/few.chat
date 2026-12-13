// @vitest-environment node
/**
 * The remembered join-request rumor ids (S12, AC-JOIN-1 / AC-JOIN-5 dedupe by rumor.id) over a REAL idb surface
 * (fake-indexeddb, no idb-keyval mock): membership, idempotent first-write-wins time, the 512 cap that evicts the OLDEST
 * id by its stored time (never by key order), the just-written id surviving a tie, and the account-wide clear.
 * Also the production wiring of the inbox handler over the real idb stores (joinRequestStorePorts).
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createStore, entries, set } from 'idb-keyval';
import type { Rumor } from '@941design/nostr-events/event';
import {
  SEEN_JOIN_REQUEST_CAP,
  clearAccountPendingJoinRequests,
  clearAllPendingJoinRequests,
  clearLegacyPendingJoinRequests,
  forgetJoinRequestRumorsSeen,
  hasSeenJoinRequestRumor,
  loadPendingJoinRequests,
  markJoinRequestRumorSeen,
} from '@/src/lib/marmot/joinRequestStorage';
import { createJoinRequestInboxHandler, joinRequestStorePorts } from '@/src/lib/marmot/joinRequestHandler';
import { buildNewInviteLink, clearAllInviteLinks, saveInviteLink } from '@/src/lib/marmot/inviteLinkStorage';

const ACCOUNT = 'a1'.repeat(32);
const seenStore = () => createStore('few-join-request-seen', 'ids');

beforeEach(async () => {
  await clearAllPendingJoinRequests();
  await clearAllInviteLinks();
});

describe('seen rumor ids', () => {
  it('a rumor id is unseen until marked, then seen', async () => {
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'r1')).toBe(false);
    await markJoinRequestRumorSeen(ACCOUNT, 'r1', 10);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'r1')).toBe(true);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'r2')).toBe(false);
  });

  it('marking again keeps the first time (idempotent)', async () => {
    await markJoinRequestRumorSeen(ACCOUNT, 'r1', 10);
    await markJoinRequestRumorSeen(ACCOUNT, 'r1', 99);
    expect(await entries<string[], number>(seenStore())).toEqual([[[ACCOUNT, 'r1'], 10]]);
  });

  it('evicts the OLDEST ids by stored time when over the cap, whatever the key order', async () => {
    // Seed out of key order and out of time order: key order is a..z, time order is reversed for the first block.
    for (let i = 0; i < SEEN_JOIN_REQUEST_CAP; i++) {
      await set([ACCOUNT, `k${String(SEEN_JOIN_REQUEST_CAP - i).padStart(4, '0')}`], 1000 + i, seenStore());
    }
    // 'k0512' has time 1000 (the oldest) although it sorts LAST by key.
    const other = 'b2'.repeat(32);
    await markJoinRequestRumorSeen(other, 'k0512', 1);
    await markJoinRequestRumorSeen(ACCOUNT, 'newest', 5000);
    expect(await hasSeenJoinRequestRumor(other, 'k0512')).toBe(true);
    const left = await entries<string[], number>(seenStore());
    expect(left.filter(([key]) => key[0] === ACCOUNT)).toHaveLength(SEEN_JOIN_REQUEST_CAP);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'k0512')).toBe(false);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'k0511')).toBe(true);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'newest')).toBe(true);
  });

  it('never evicts the id just written, even when every time ties', async () => {
    for (let i = 0; i < SEEN_JOIN_REQUEST_CAP; i++) await set([ACCOUNT, `a${i}`], 7, seenStore());
    await markJoinRequestRumorSeen(ACCOUNT, 'zzz-latest', 7);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'zzz-latest')).toBe(true);
    expect(await entries(seenStore())).toHaveLength(SEEN_JOIN_REQUEST_CAP);
  });

  it('the account-wide clear forgets the seen ids as well as the pending requests', async () => {
    await markJoinRequestRumorSeen(ACCOUNT, 'r1', 1);
    await clearAllPendingJoinRequests();
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'r1')).toBe(false);
  });
});

describe('legacy (pre-account-scoping) seen ids', () => {
  const OTHER = 'b2'.repeat(32);

  it('a rumor marked seen before the upgrade is still seen for an account after it', async () => {
    await set('legacy-r1', 10, seenStore());
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'legacy-r1')).toBe(true);
    expect(await hasSeenJoinRequestRumor(OTHER, 'legacy-r1')).toBe(true);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'legacy-r2')).toBe(false);
  });

  it('forgetting a rumor also forgets its legacy mark so a later promotion can recover it', async () => {
    await set('legacy-r1', 10, seenStore());
    await markJoinRequestRumorSeen(ACCOUNT, 'scoped-r2', 11);
    await forgetJoinRequestRumorsSeen(ACCOUNT, ['legacy-r1', 'scoped-r2']);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'legacy-r1')).toBe(false);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'scoped-r2')).toBe(false);
  });

  it('a per-account wipe keeps the bare legacy mark', async () => {
    await set('legacy-r1', 10, seenStore());
    await clearAccountPendingJoinRequests(ACCOUNT);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'legacy-r1')).toBe(true);
  });

  it('the last-owner legacy wipe removes bare marks but keeps other accounts\' scoped marks', async () => {
    await set('legacy-r1', 10, seenStore());
    await markJoinRequestRumorSeen(OTHER, 'scoped-r2', 11);
    await clearLegacyPendingJoinRequests();
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'legacy-r1')).toBe(false);
    expect(await hasSeenJoinRequestRumor(OTHER, 'scoped-r2')).toBe(true);
  });

  it('legacy marks do not count toward the per-account cap', async () => {
    await set('legacy-r1', 5000, seenStore()); // newer than n0, so n0 would be evicted first if legacy keys counted
    for (let i = 0; i < SEEN_JOIN_REQUEST_CAP; i++) await markJoinRequestRumorSeen(ACCOUNT, `n${i}`, 100 + i);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'n0')).toBe(true);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'legacy-r1')).toBe(true);
  });
});

describe('production wiring of the inbox handler over the real idb stores', () => {
  const REQUESTER = 'ab'.repeat(32);
  const rumor = (id: string): Rumor => ({
    id,
    pubkey: REQUESTER,
    kind: 21059,
    created_at: 1,
    tags: [],
    content: JSON.stringify({ type: 'join_request', nonce: 'nonce-x', name: 'Club', requesterName: 'Alice' }),
  });

  it('stores one request, remembers the rumor id, and a replay after the request was deleted does not bring it back', async () => {
    await saveInviteLink(buildNewInviteLink({ groupId: 'group-x', nonce: 'nonce-x', createdAt: Date.now() }));
    const bells: string[] = [];
    const handler = createJoinRequestInboxHandler({
      denyLayer: { isBlocked: () => false },
      inviteLinks: joinRequestStorePorts.inviteLinks,
      requests: {
        loadAll: () => joinRequestStorePorts.requests.loadAll(ACCOUNT),
        save: (row) => joinRequestStorePorts.requests.save(ACCOUNT, row),
        remove: (id) => joinRequestStorePorts.requests.remove(ACCOUNT, id),
      },
      seen: {
        has: (id) => joinRequestStorePorts.seen.has(ACCOUNT, id),
        add: (id) => joinRequestStorePorts.seen.add(ACCOUNT, id),
      },
      memberPubkeys: () => [],
      tombstones: { has: async () => false },
      now: () => Date.now(),
      onReceived: (r) => void bells.push(r.eventId),
    });
    await handler(rumor('rumor-a'), {} as never);
    expect((await loadPendingJoinRequests(ACCOUNT, 'group-x')).map((r) => [r.pubkeyHex, r.nickname, r.eventId])).toEqual([[REQUESTER, 'Alice', 'rumor-a']]);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'rumor-a')).toBe(true);
    const { deletePendingJoinRequest } = await import('@/src/lib/marmot/joinRequestStorage');
    await deletePendingJoinRequest(ACCOUNT, 'rumor-a'); // approval consumed it
    await handler(rumor('rumor-a'), {} as never); // library redelivery
    expect(await loadPendingJoinRequests(ACCOUNT, 'group-x')).toEqual([]);
    expect(bells).toEqual(['rumor-a']);
  });

  it('600 duplicate requests from one requester do not evict another sender\'s remembered rumor id', async () => {
    await saveInviteLink(buildNewInviteLink({ groupId: 'group-x', nonce: 'nonce-x', createdAt: Date.now() }));
    const handler = createJoinRequestInboxHandler({
      denyLayer: { isBlocked: () => false },
      inviteLinks: joinRequestStorePorts.inviteLinks,
      requests: {
        loadAll: () => joinRequestStorePorts.requests.loadAll(ACCOUNT),
        save: (row) => joinRequestStorePorts.requests.save(ACCOUNT, row),
        remove: (id) => joinRequestStorePorts.requests.remove(ACCOUNT, id),
      },
      seen: {
        has: (id) => joinRequestStorePorts.seen.has(ACCOUNT, id),
        add: (id) => joinRequestStorePorts.seen.add(ACCOUNT, id),
      },
      memberPubkeys: () => [],
      tombstones: { has: async () => false },
      now: () => Date.now(),
      onReceived: () => undefined,
    });
    const other = { ...rumor('rumor-other'), pubkey: 'cd'.repeat(32) };
    await handler(other, {} as never);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'rumor-other')).toBe(true);
    await handler(rumor('rumor-first'), {} as never);
    for (let i = 0; i < 600; i++) await handler(rumor(`dup-${i}`), {} as never);
    expect(await hasSeenJoinRequestRumor(ACCOUNT, 'rumor-other')).toBe(true);
    expect((await entries<string[], number>(seenStore())).length).toBe(2);
  });
});

describe('TTL on load (an expired request is pruned, never listed)', () => {
  it('loadPendingJoinRequests deletes expired requests of every group and returns only the live ones of the group', async () => {
    const { putPendingJoinRequest, loadAllPendingJoinRequests } = await import('@/src/lib/marmot/joinRequestStorage');
    const { PENDING_JOIN_REQUEST_TTL_MS } = await import('@/src/lib/marmot/joinRequestTtl');
    const NOW = 1_700_000_000_000;
    const mk = (eventId: string, groupId: string, receivedAt: number) => ({ pubkeyHex: eventId.padEnd(64, '0'), nonce: 'n', groupId, receivedAt, eventId });
    await putPendingJoinRequest(ACCOUNT, mk('old-a', 'g1', NOW - PENDING_JOIN_REQUEST_TTL_MS));
    await putPendingJoinRequest(ACCOUNT, mk('live-a', 'g1', NOW - PENDING_JOIN_REQUEST_TTL_MS + 1));
    await putPendingJoinRequest(ACCOUNT, mk('old-b', 'g2', NOW - PENDING_JOIN_REQUEST_TTL_MS - 5));
    expect((await loadPendingJoinRequests(ACCOUNT, 'g1', NOW)).map((r) => r.eventId)).toEqual(['live-a']);
    expect((await loadAllPendingJoinRequests(ACCOUNT)).map((r) => r.eventId)).toEqual(['live-a']);
  });
});
