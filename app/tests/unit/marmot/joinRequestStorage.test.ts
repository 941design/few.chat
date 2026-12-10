import { describe, it, expect, beforeEach } from 'vitest';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';

import 'fake-indexeddb/auto';
import { createStore, set } from 'idb-keyval';
import {
  claimLegacyPendingJoinRequests, clearAccountPendingJoinRequests, clearAllPendingJoinRequests,
  clearPendingJoinRequestsForGroup, deletePendingJoinRequest, loadAllPendingJoinRequests,
  loadPendingJoinRequests, savePendingJoinRequest,
} from '@/src/lib/marmot/joinRequestStorage';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const ids = async () => (await loadAllPendingJoinRequests(A)).map(({ eventId }) => eventId);

function makeRequest(overrides: Partial<PendingJoinRequest> = {}): PendingJoinRequest {
  return {
    pubkeyHex: 'pk-requester-1',
    nonce: 'nonce-1',
    groupId: 'group-1',
    receivedAt: Date.now(),
    nickname: undefined,
    eventId: 'evt-1',
    ...overrides,
  };
}

describe('joinRequestStorage', () => {
  beforeEach(clearAllPendingJoinRequests);

  describe('savePendingJoinRequest', () => {
    it('persists a join request keyed by eventId', async () => {
      const req = makeRequest();
      await savePendingJoinRequest(A, req);
      expect(await ids()).toContain(req.eventId);
      expect(await loadAllPendingJoinRequests(A)).toEqual([req]);
    });
  });

  describe('savePendingJoinRequest deduplication', () => {
    it('is a no-op if same pubkeyHex + groupId already exists', async () => {
      await savePendingJoinRequest(A, makeRequest({ eventId: 'evt-1', pubkeyHex: 'pk-1', groupId: 'g-1' }));
      await savePendingJoinRequest(A, makeRequest({ eventId: 'evt-2', pubkeyHex: 'pk-1', groupId: 'g-1' }));

      // Only the first one should be stored
      expect(await ids()).toContain('evt-1');
      expect(await ids()).not.toContain('evt-2');
    });

    it('allows same pubkey in different groups', async () => {
      await savePendingJoinRequest(A, makeRequest({ eventId: 'evt-1', pubkeyHex: 'pk-1', groupId: 'g-1' }));
      await savePendingJoinRequest(A, makeRequest({ eventId: 'evt-2', pubkeyHex: 'pk-1', groupId: 'g-2' }));

      expect(await ids()).toContain('evt-1');
      expect(await ids()).toContain('evt-2');
    });

    it('allows different pubkeys in same group', async () => {
      await savePendingJoinRequest(A, makeRequest({ eventId: 'evt-1', pubkeyHex: 'pk-1', groupId: 'g-1' }));
      await savePendingJoinRequest(A, makeRequest({ eventId: 'evt-2', pubkeyHex: 'pk-2', groupId: 'g-1' }));

      expect(await ids()).toContain('evt-1');
      expect(await ids()).toContain('evt-2');
    });
  });

  describe('loadPendingJoinRequests', () => {
    it('returns empty array when no requests exist', async () => {
      const result = await loadPendingJoinRequests(A, 'group-1');
      expect(result).toEqual([]);
    });

    it('returns only requests for the specified group', async () => {
      await savePendingJoinRequest(A, makeRequest({ eventId: 'e1', pubkeyHex: 'pk-1', groupId: 'group-1' }));
      await savePendingJoinRequest(A, makeRequest({ eventId: 'e2', pubkeyHex: 'pk-2', groupId: 'group-2' }));
      await savePendingJoinRequest(A, makeRequest({ eventId: 'e3', pubkeyHex: 'pk-3', groupId: 'group-1' }));

      const result = await loadPendingJoinRequests(A, 'group-1');
      expect(result).toHaveLength(2);
      expect(result.map((r) => r.eventId).sort()).toEqual(['e1', 'e3']);
    });
  });

  describe('deletePendingJoinRequest', () => {
    it('removes an existing request by eventId', async () => {
      await savePendingJoinRequest(A, makeRequest());
      await deletePendingJoinRequest(A, 'evt-1');
      expect(await ids()).not.toContain('evt-1');
    });

    it('is a no-op for non-existent eventId', async () => {
      await deletePendingJoinRequest(A, 'nonexistent');
      // No error thrown
    });
  });

  describe('clearPendingJoinRequestsForGroup', () => {
    it('removes all requests for the specified group', async () => {
      await savePendingJoinRequest(A, makeRequest({ eventId: 'e1', pubkeyHex: 'pk-1', groupId: 'group-1' }));
      await savePendingJoinRequest(A, makeRequest({ eventId: 'e2', pubkeyHex: 'pk-2', groupId: 'group-2' }));
      await savePendingJoinRequest(A, makeRequest({ eventId: 'e3', pubkeyHex: 'pk-3', groupId: 'group-1' }));

      await clearPendingJoinRequestsForGroup(A, 'group-1');

      expect(await ids()).not.toContain('e1');
      expect(await ids()).not.toContain('e3');
      expect(await ids()).toContain('e2'); // group-2 untouched
    });

    it('is a no-op for group with no requests', async () => {
      await clearPendingJoinRequestsForGroup(A, 'nonexistent');
      // No error thrown
    });
  });
});

it('claims a bare request exactly once and preserves its age and the other account on reset', async () => {
  const request = makeRequest({ receivedAt: Date.now() - 20_000 });
  await set(request.eventId, request, createStore('few-join-requests', 'requests'));
  await claimLegacyPendingJoinRequests(B, request.groupId, () => false);
  expect(await loadAllPendingJoinRequests(B)).toEqual([]);
  await Promise.all([
    claimLegacyPendingJoinRequests(A, request.groupId, () => true),
    claimLegacyPendingJoinRequests(B, request.groupId, () => true),
  ]);
  expect(await loadAllPendingJoinRequests(A)).toEqual([request]);
  expect(await loadAllPendingJoinRequests(B)).toEqual([]);
  await savePendingJoinRequest(B, request);
  await clearAccountPendingJoinRequests(A);
  expect(await loadAllPendingJoinRequests(A)).toEqual([]);
  expect(await loadAllPendingJoinRequests(B)).toEqual([request]);
});
