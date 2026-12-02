/**
 * AC-CHAN-6: link private keys, link records and tombstones never enter the
 * relay backup. BackupPayload is pinned to a fixed whitelist of fields.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';

vi.mock('@/src/lib/ndkClient', () => ({ connectNdk: vi.fn(), fetchEventsWithTimeout: vi.fn() }));

import type { BackupPayload } from '@/src/lib/backup/relayBackup';
import { collectBackupPayload, parseBackupPayload } from '@/src/lib/backup/relayBackup';
import { buildNewInviteLink, saveInviteLink } from '@/src/lib/marmot/inviteLinkStorage';

// Compile-time pin: adding or removing a BackupPayload key breaks tsc.
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const typePinned: Exact<keyof BackupPayload, 'version' | 'createdAt' | 'settings' | 'userProfile'> = true;

describe('BackupPayload whitelist', () => {
  it('keys are exactly {version, createdAt, settings, userProfile}', async () => {
    expect(typePinned).toBe(true);
    const payload = await collectBackupPayload();
    expect(Object.keys(payload).sort()).toEqual(['createdAt', 'settings', 'userProfile', 'version']);
  });

  it('a stored link record with a private key does not appear in the payload', async () => {
    const secret = '9f'.repeat(32);
    await saveInviteLink(buildNewInviteLink({
      nonce: 'b'.repeat(32), groupId: 'g1', createdAt: 1, ownerPubkey: 'ab'.repeat(32),
      privateKey: secret, relays: ['wss://r.example'],
    }));
    const json = JSON.stringify(await collectBackupPayload());
    expect(json).not.toContain(secret);
    expect(json).not.toContain('wss://r.example');
  });

  it('parseBackupPayload drops unknown fields such as link records', () => {
    const parsed = parseBackupPayload({
      version: 1, createdAt: 1, settings: null, userProfile: null,
      inviteLinks: [{ privateKey: 'x' }], privateKey: 'x',
    });
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed!).sort()).toEqual(['createdAt', 'settings', 'userProfile', 'version']);
  });
});
