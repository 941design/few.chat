/**
 * AC-CHAN-6 for S9: tombstones and parked admin messages are never part of the relay-backup payload. The payload is a
 * fixed whitelist; this pins it again with both new stores populated, including a parked message that carries a link
 * private key.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/src/lib/ndkClient', () => ({ connectNdk: vi.fn(), fetchEventsWithTimeout: vi.fn() }));

import { collectBackupPayload } from '@/src/lib/backup/relayBackup';
import { clearAllParked, createIdbParkingPort } from '@/src/lib/marmot/linkAdmission/parkingIdbPort';
import { createParkingStore } from '@/src/lib/marmot/linkAdmission/parkingStore';
import { clearAllTombstones, createIdbTombstonePort } from '@/src/lib/marmot/linkAdmission/tombstoneIdbPort';
import { createTombstoneStore } from '@/src/lib/marmot/linkAdmission/tombstoneStore';

const ACCOUNT = 'aa'.repeat(32);
const REQUESTER = '7c'.repeat(32);
const SECRET = '9e'.repeat(32);

beforeEach(async () => {
  await clearAllTombstones();
  await clearAllParked();
});

describe('backup payload excludes tombstones and parked messages', () => {
  it('keys stay exactly {version, createdAt, settings, userProfile} and no stored value leaks into the JSON', async () => {
    const tombstones = createTombstoneStore({ port: createIdbTombstonePort(ACCOUNT) });
    await tombstones.add({ kind: 'denied', groupId: 'group-secret-id', nonce: 'nonce-secret-id', requester: REQUESTER, expiresAt: Date.now() + 86_400_000 });
    const parking = createParkingStore({ account: ACCOUNT, port: createIdbParkingPort(ACCOUNT) });
    await parking.park({
      author: REQUESTER,
      groupId: 'group-secret-id',
      sourceId: 'wrap-secret-id',
      message: {
        type: 'link-created',
        groupId: 'group-secret-id',
        link: { nonce: 'nonce-secret-id', createdAt: 1, expiresAt: 2, privateKey: SECRET, relays: ['wss://parked.example'], makerPubkey: REQUESTER },
      },
    });
    expect(await tombstones.has('group-secret-id', 'nonce-secret-id', REQUESTER)).toBe(true);
    expect(await parking.listForGroup('group-secret-id')).toHaveLength(1);

    const payload = await collectBackupPayload();
    expect(Object.keys(payload).sort()).toEqual(['createdAt', 'settings', 'userProfile', 'version']);
    const json = JSON.stringify(payload);
    for (const leaked of [SECRET, REQUESTER, 'group-secret-id', 'nonce-secret-id', 'wrap-secret-id', 'wss://parked.example']) {
      expect(json).not.toContain(leaked);
    }
  });
});
