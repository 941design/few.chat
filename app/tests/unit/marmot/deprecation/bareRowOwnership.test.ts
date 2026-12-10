// @vitest-environment node
/**
 * One rule for whether an unclaimed (ownerless, id-keyed) overlay row belongs to an account (AC-DEP-2): it names the
 * account in `memberPubkeys`. A bare row naming only another account is that account's legacy group and is never
 * absorbed, loaded, overwritten, deleted or counted as the purger's own by anyone else.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore, get, set } from 'idb-keyval';
import { claimLegacyGroups } from '@/src/lib/marmot/deprecation';
import {
  bareRowBelongsTo, deleteGroup, hasOtherGroupOwner, loadAllGroups, loadGroup, saveGroup,
} from '@/src/lib/marmot/groupStorage';
import type { Group } from '@/src/types';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const metaStore = createStore('few-groups-meta', 'groups');
const row = (id: string, extra: Partial<Group> = {}): Group => ({ id, name: `Name ${id}`, createdAt: 1, memberPubkeys: [A], relays: ['wss://r'], ...extra });
const noopPorts = (overrides: Record<string, unknown> = {}) => ({
  hasOtherOwner: async () => false, clearPendingDirectInvites: async () => {}, clearSponsorDirectInvites: async () => {},
  clearJoinRequests: async () => {}, clearInviteLinks: async () => {}, clearInviteContexts: async () => {}, clearLinkAdmissionState: async () => {}, ...overrides,
});

beforeEach(async () => { await clear(metaStore); await clear(createStore('few-member-profiles', 'profiles')); });

describe('bareRowBelongsTo', () => {
  it('ownerless rows belong to the accounts they name, case-insensitively; owned rows only to their owner', () => {
    expect(bareRowBelongsTo({ memberPubkeys: [A] }, A.toUpperCase())).toBe(true);
    expect(bareRowBelongsTo({ memberPubkeys: [A] }, B)).toBe(false);
    expect(bareRowBelongsTo({ memberPubkeys: [], accountPubkey: B }, B)).toBe(true);
    expect(bareRowBelongsTo({ memberPubkeys: [B], accountPubkey: A }, B)).toBe(false);
  });
});

describe('a bare row naming only account A, touched as account B', () => {
  it('is not absorbed by B saving its own live row of the same id', async () => {
    await set('g1', row('g1'), metaStore);
    await saveGroup(row('g1', { accountPubkey: B, memberPubkeys: [B] }));
    expect(await get('g1', metaStore)).toEqual(row('g1'));
    expect((await loadGroup('g1', B))?.accountPubkey).toBe(B);
  });

  it('is not loaded as B row, not deleted by B, and not counted as B own: a purge as B sees another owner', async () => {
    await set('g1', row('g1'), metaStore);
    expect(await loadGroup('g1', B)).toBeUndefined();
    await deleteGroup('g1', B);
    expect(await get('g1', metaStore)).toEqual(row('g1'));
    expect(await hasOtherGroupOwner('g1', B)).toBe(true);
    expect(await hasOtherGroupOwner('g1', A)).toBe(false);
  });

  it('keeps the id-keyed history out of the shared-state purge path of B (shared stores are cleared only without another owner)', async () => {
    await set('g1', row('g1'), metaStore);
    const cleared: string[] = [];
    await claimLegacyGroups(B, { readLegacyAdmins: async () => 'unknown', statePorts: noopPorts({ clearLegacyJoinRequests: async () => { cleared.push('joins'); } }) });
    expect(cleared).toEqual([]);
    expect(await get('g1', metaStore)).toEqual(row('g1'));
  });
});

describe('a bare row naming account B, touched as account B', () => {
  it('migrates on save, loads and deletes as before', async () => {
    await set('g1', row('g1', { memberPubkeys: [A, B] }), metaStore);
    expect((await loadGroup('g1', B))?.id).toBe('g1');
    await saveGroup(row('g1', { accountPubkey: B, memberPubkeys: [A, B] }));
    expect(await get('g1', metaStore)).toBeUndefined();
    expect((await loadAllGroups()).map((g) => g.accountPubkey)).toEqual([B]);

    await set('g2', row('g2', { memberPubkeys: [B] }), metaStore);
    await deleteGroup('g2', B);
    expect(await get('g2', metaStore)).toBeUndefined();
    expect(await hasOtherGroupOwner('g2', B)).toBe(false);
  });
});

describe('claim reads the legacy admins only for rows it will actually claim', () => {
  it('does not decode admins for a row whose state clearing fails, nor for one whose owner row appeared', async () => {
    await set('bad', row('bad'), metaStore);
    await set('live', row('live'), metaStore);
    await set(`${A}:live`, row('live', { accountPubkey: A }), metaStore);
    const readLegacyAdmins = vi.fn(async () => 'unknown' as const);
    await expect(claimLegacyGroups(A, {
      readLegacyAdmins, statePorts: noopPorts({ clearInviteContexts: async (id: string) => { if (id === 'bad') throw new Error('disk'); } }),
    })).rejects.toThrow(/could not be claimed/);
    expect(readLegacyAdmins).not.toHaveBeenCalled();
    await claimLegacyGroups(A, { readLegacyAdmins, statePorts: noopPorts() });
    expect(readLegacyAdmins).toHaveBeenCalledTimes(1);
    expect(readLegacyAdmins).toHaveBeenCalledWith('bad');
  });

  it('resolves the session per row inside the run', async () => {
    await set('g1', row('g1'), metaStore);
    const lookups = vi.fn(() => undefined);
    await claimLegacyGroups(A, { readLegacyAdmins: async () => 'unknown', statePorts: noopPorts(), session: lookups });
    expect(lookups).toHaveBeenCalledTimes(1);
  });
});
