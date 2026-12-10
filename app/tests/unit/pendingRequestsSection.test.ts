import { describe, it, expect, beforeEach } from 'vitest';

import 'fake-indexeddb/auto';
import {
  clearAllPendingJoinRequests, clearPendingJoinRequestsForGroup, deletePendingJoinRequest,
  loadAllPendingJoinRequests, loadPendingJoinRequests, putPendingJoinRequest,
} from '@/src/lib/marmot/joinRequestStorage';

const account = 'aa'.repeat(32);

describe('pendingRequests approve/deny logic', () => {
  const mockRequest = {
    pubkeyHex: 'abc123',
    nonce: 'nonce-1',
    groupId: 'group-1',
    receivedAt: Date.now(),
    nickname: 'Alice',
    eventId: 'event-1',
  };

  beforeEach(clearAllPendingJoinRequests);

  it('deletes only the addressed account copy', async () => {
    const other = 'bb'.repeat(32);
    await putPendingJoinRequest(account, mockRequest);
    await putPendingJoinRequest(other, mockRequest);
    await deletePendingJoinRequest(account, mockRequest.eventId);
    expect(await loadAllPendingJoinRequests(account)).toEqual([]);
    expect(await loadAllPendingJoinRequests(other)).toEqual([mockRequest]);
  });

  it('loads and clears only requests for the addressed group', async () => {
    const otherGroup = { ...mockRequest, eventId: 'event-2', groupId: 'other-group' };
    await putPendingJoinRequest(account, mockRequest);
    await putPendingJoinRequest(account, otherGroup);
    expect(await loadPendingJoinRequests(account, mockRequest.groupId)).toEqual([mockRequest]);
    await clearPendingJoinRequestsForGroup(account, mockRequest.groupId);
    expect(await loadAllPendingJoinRequests(account)).toEqual([otherGroup]);
  });

  it('pubkeyToNpub converts hex pubkey for invite', async () => {
    const { pubkeyToNpub } = await import('@/src/lib/nostrKeys');
    const npub = pubkeyToNpub('0000000000000000000000000000000000000000000000000000000000000001');
    expect(npub).toMatch(/^npub1/);
  });

  it('PendingJoinRequest type has required fields', async () => {
    // Type check: ensure the interface matches AC-8 requirements
    const request: import('@/src/lib/marmot/joinRequestStorage').PendingJoinRequest = {
      pubkeyHex: 'abc',
      nonce: 'n',
      groupId: 'g',
      receivedAt: 0,
      eventId: 'e',
    };
    expect(request.pubkeyHex).toBe('abc');
    expect(request.nickname).toBeUndefined();
  });

  it('markJoinRequestsRead is exported from unreadStore', async () => {
    const mod = await import('@/src/lib/unreadStore');
    expect(typeof mod.markJoinRequestsRead).toBe('function');
    // Approve/deny both call markJoinRequestsRead to decrement the bell —
    // counter arithmetic is verified in unreadStore.test.ts
  });

  it('truncateNpub shortens long npub strings', async () => {
    const { truncateNpub } = await import('@/src/lib/nostrKeys');
    const long = 'npub1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
    const truncated = truncateNpub(long);
    expect(truncated).toContain('...');
    expect(truncated.length).toBeLessThan(long.length);
  });
});
