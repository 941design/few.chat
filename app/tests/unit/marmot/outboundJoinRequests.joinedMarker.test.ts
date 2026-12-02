// @vitest-environment node
/**
 * S13 hardening: the joined-via-request marker of the competing-Welcome path. Consuming a claimed request leaves
 * `{ groupId, expiresAt = sentAt + TTL }` in the SAME IndexedDB transaction as the delete; it is persisted (survives a
 * module reload, i.e. a restart), lapses with the consumed request, is dropped with the group (leave / purge fan-out) and is
 * invisible to every request reader and to the reactive snapshot.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OUTBOUND_JOIN_REQUEST_CAP, OUTBOUND_JOIN_REQUEST_TTL_MS, claimOutboundJoinRequest, associateOutboundJoinRequestGroup, clearAllOutboundJoinRequests, consumeOutboundJoinRequestClaim,
  getSnapshot, hasJoinedGroupMarker, loadOutboundJoinRequest, pruneJoinedGroupMarkers, saveOutboundJoinRequest, loadBoundOutboundJoinRequests,
  loadUnexpiredLinkedOutboundJoinRequests, type OutboundJoinRequestConsent,
} from '@/src/lib/marmot/outboundJoinRequests';
import { clearLinkAdmissionStateForAccount, clearLinkAdmissionStateForGroup, clearAllLinkAdmissionState } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';

const ACCOUNT = 'b2'.repeat(32);
const GROUP = 'cd'.repeat(32);
const NONCE = '0123456789abcdef0123456789abcdef';

beforeEach(async () => { await clearAllOutboundJoinRequests(); await clearAllLinkAdmissionState(); });

async function consumed(sentAt = Date.now() - 1000, groupId: string | null = GROUP) {
  const record = { nonce: NONCE, accountPubkey: ACCOUNT, adminPubkeyHex: 'd4'.repeat(32), linkPubkey: 'e5'.repeat(32), groupName: 'Club', sentAt };
  expect(await saveOutboundJoinRequest(record)).toBe(true);
  const loaded = (await loadOutboundJoinRequest(ACCOUNT, NONCE))!;
  expect(await claimOutboundJoinRequest(ACCOUNT, loaded, 'inv-1')).toMatchObject({ kind: 'acquired' });
  const bound = (await loadBoundOutboundJoinRequests(ACCOUNT))[0] as OutboundJoinRequestConsent;
  if (groupId) await associateOutboundJoinRequestGroup(ACCOUNT, bound, 'inv-1', groupId);
  const withGroup = (await loadBoundOutboundJoinRequests(ACCOUNT))[0];
  await consumeOutboundJoinRequestClaim(ACCOUNT, withGroup, 'inv-1');
}

describe('joined-via-request marker', () => {
  it('consume deletes the request and leaves the marker; no reader or snapshot sees the marker as a request', async () => {
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(false);
    await consumed();
    expect(await loadOutboundJoinRequest(ACCOUNT, NONCE)).toBeUndefined();
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(true);
    expect(await hasJoinedGroupMarker(ACCOUNT, 'ee'.repeat(32))).toBe(false);
    expect(await hasJoinedGroupMarker('a1'.repeat(32), GROUP)).toBe(false);
    expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toEqual([]);
    expect(await loadUnexpiredLinkedOutboundJoinRequests(ACCOUNT)).toEqual([]);
    expect(getSnapshot()).toEqual([]);
  });

  it('survives a restart (module reload over the same database)', async () => {
    await consumed();
    vi.resetModules();
    const reloaded = await import('@/src/lib/marmot/outboundJoinRequests');
    expect(await reloaded.hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(true);
  });

  it('lasts exactly as long as the consumed request: sentAt + TTL; an expired marker is absent and pruned', async () => {
    await consumed(Date.now() - OUTBOUND_JOIN_REQUEST_TTL_MS + 5_000);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(true);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP, Date.now() + 10_000)).toBe(false);
    await consumed(Date.now() - 1000);
    expect(await pruneJoinedGroupMarkers(Date.now() + OUTBOUND_JOIN_REQUEST_TTL_MS)).toBe(1);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(false);
  });

  it('a claim that never learned its group leaves no marker', async () => {
    await consumed(Date.now() - 1000, null);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(false);
  });

  it('leaving or purging the group clears it; so do the account and the full wipe', async () => {
    await consumed();
    await clearLinkAdmissionStateForGroup(ACCOUNT, GROUP);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(false);
    await consumed();
    await clearLinkAdmissionStateForAccount(ACCOUNT);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(false);
    await consumed();
    await clearAllLinkAdmissionState();
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(false);
  });

  it('markers do not count toward the send cap: a full set of sends plus markers still accepts one more send (evicting the oldest SEND)', async () => {
    const { createStore, set } = await import('idb-keyval');
    const raw = createStore('few-outbound-join-requests', 'requests');
    for (let i = 0; i < 40; i++) await set([ACCOUNT, `\u0000joined:g${i}`], { joinedGroupMarker: true, accountPubkey: ACCOUNT, groupId: `g${i}`, expiresAt: Date.now() + 60_000 }, raw);
    for (let i = 0; i < OUTBOUND_JOIN_REQUEST_CAP - 1; i++) {
      expect(await saveOutboundJoinRequest({ nonce: `n${i}`, accountPubkey: ACCOUNT, adminPubkeyHex: 'd4'.repeat(32), groupName: 'Club', sentAt: Date.now() - 10_000 + i })).toBe(true);
    }
    // 255 sends + 40 markers = 295 rows >= cap, yet only 255 sends: the next send is stored without evicting anyone
    expect(await saveOutboundJoinRequest({ nonce: 'extra', accountPubkey: ACCOUNT, adminPubkeyHex: 'd4'.repeat(32), groupName: 'Club', sentAt: Date.now() })).toBe(true);
    expect(await loadOutboundJoinRequest(ACCOUNT, 'n0')).toBeDefined();
    expect(await loadOutboundJoinRequest(ACCOUNT, 'extra')).toBeDefined();
    // now 256 sends: one more evicts the oldest SEND, never a marker
    expect(await saveOutboundJoinRequest({ nonce: 'extra2', accountPubkey: ACCOUNT, adminPubkeyHex: 'd4'.repeat(32), groupName: 'Club', sentAt: Date.now() })).toBe(true);
    expect(await loadOutboundJoinRequest(ACCOUNT, 'n0')).toBeUndefined();
    expect(await hasJoinedGroupMarker(ACCOUNT, 'g0')).toBe(true);
  }, 60_000);

  it('is ATOMIC: a failure between the delete and the marker put aborts the whole transaction (record kept, no marker); without a failure both happen', async () => {
    const record = { nonce: NONCE, accountPubkey: ACCOUNT, adminPubkeyHex: 'd4'.repeat(32), linkPubkey: 'e5'.repeat(32), groupName: 'Club', sentAt: Date.now() - 1000 };
    expect(await saveOutboundJoinRequest(record)).toBe(true);
    const loaded = (await loadOutboundJoinRequest(ACCOUNT, NONCE))!;
    expect(await claimOutboundJoinRequest(ACCOUNT, loaded, 'inv-1')).toMatchObject({ kind: 'acquired' });
    await associateOutboundJoinRequestGroup(ACCOUNT, (await loadBoundOutboundJoinRequests(ACCOUNT))[0], 'inv-1', GROUP);
    const bound = (await loadBoundOutboundJoinRequests(ACCOUNT))[0];

    const realPut = IDBObjectStore.prototype.put;
    const failMarker = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (value && typeof value === 'object' && (value as { joinedGroupMarker?: boolean }).joinedGroupMarker) throw new Error('injected: marker write failed');
      return realPut.call(this, value, key);
    });
    try {
      await consumeOutboundJoinRequestClaim(ACCOUNT, bound, 'inv-1').catch(() => undefined);
    } finally {
      failMarker.mockRestore();
    }
    // neither happened: the delete was rolled back with the failed marker write
    expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toHaveLength(1);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(false);

    await consumeOutboundJoinRequestClaim(ACCOUNT, bound, 'inv-1');
    expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toEqual([]);
    expect(await hasJoinedGroupMarker(ACCOUNT, GROUP)).toBe(true);
  });
});
