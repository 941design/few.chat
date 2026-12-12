import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  clearAllGroupMeta,
  loadAllGroups,
  saveGroup,
  loadGroup,
  deleteGroup,
} from '@/src/lib/marmot/groupStorage';
import type { Group } from '@/src/types';

beforeEach(() => clearAllGroupMeta());

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------

const sampleGroup: Group = {
  id: 'abc123',
  name: 'Biology Study Group',
  createdAt: 1700000000000,
  memberPubkeys: ['pubkey1hex'],
  relays: ['wss://relay.damus.io'],
};

// ---------------------------------------------------------------------------
// Group metadata tests
// ---------------------------------------------------------------------------

describe('groupStorage — group metadata', () => {
  it('saves and loads a group', async () => {
    await saveGroup(sampleGroup);
    const loaded = await loadGroup('abc123');
    expect(loaded).toEqual(sampleGroup);
  });

  it('returns undefined for unknown group id', async () => {
    const result = await loadGroup('nonexistent');
    expect(result).toBeUndefined();
  });

  it('loads all groups', async () => {
    const group2: Group = { ...sampleGroup, id: 'def456', name: 'Math Group' };
    await saveGroup(sampleGroup);
    await saveGroup(group2);

    const all = await loadAllGroups();
    expect(all).toHaveLength(2);
    expect(all.map((g) => g.id)).toContain('abc123');
    expect(all.map((g) => g.id)).toContain('def456');
  });

  it('deletes a group', async () => {
    await saveGroup(sampleGroup);
    await deleteGroup('abc123');
    const loaded = await loadGroup('abc123');
    expect(loaded).toBeUndefined();
  });

  it('returns empty array when no groups exist', async () => {
    const all = await loadAllGroups();
    expect(all).toEqual([]);
  });
});
