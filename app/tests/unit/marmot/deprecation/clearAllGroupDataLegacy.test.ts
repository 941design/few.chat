// @vitest-environment node
/**
 * AC-DEP-9 / AC-DEP-2 / AC-DEP-13: an explicit wipe removes the wiping account's groups (owned rows and
 * unclaimed legacy rows naming it) but never another local account's unclaimed legacy rows.
 * Real storage on fake-indexeddb.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { clear, createStore, get, set } from 'idb-keyval';
import { clearAllGroupData } from '@/src/lib/marmot/groupSessionStores';
import { loadAllGroups, saveGroup } from '@/src/lib/marmot/groupStorage';
import type { Group } from '@/src/types';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const C = 'cc'.repeat(32);
const meta = createStore('few-groups-meta', 'groups');
const group = (id: string, members: string[], extra: Partial<Group> = {}): Group => ({ id, name: id, createdAt: 1, memberPubkeys: members, relays: [], ...extra });
const ids = async () => (await loadAllGroups()).map((g) => `${g.accountPubkey ?? 'bare'}/${g.id}`).sort();

beforeEach(async () => { await clear(meta); });

describe('clearAllGroupData with unclaimed legacy rows of another account', () => {
  it('per-row branch: bare rows not naming the wiping account persist; bare rows naming it go', async () => {
    await saveGroup(group('own', [A, C], { accountPubkey: A }));
    await saveGroup(group('other-owned', [B, C], { accountPubkey: B }));
    await set('names-a', group('names-a', [A, C]), meta);
    await set('names-b', group('names-b', [B, C]), meta);

    await clearAllGroupData(A);

    expect(await ids()).toEqual(['bare/names-b', `${B}/other-owned`]);
  });

  it('no other owner row, but an unclaimed legacy row of another account: it is not destroyed by the wholesale clear', async () => {
    await saveGroup(group('own', [A, C], { accountPubkey: A }));
    await set('names-a', group('names-a', [A, C]), meta);
    await set('names-b', group('names-b', [B, C]), meta);

    await clearAllGroupData(A);

    expect(await ids()).toEqual(['bare/names-b']);
    expect(await get('names-b', meta)).toMatchObject({ id: 'names-b' });
  });

  it('with only this account\'s rows the wholesale clear still empties the overlay', async () => {
    await saveGroup(group('own', [A], { accountPubkey: A }));
    await set('names-a', group('names-a', [A, C]), meta);

    await clearAllGroupData(A);

    expect(await ids()).toEqual([]);
  });
});

describe('clearAllGroupData with an owned row sharing its id with a foreign unclaimed row', () => {
  it('removes the owned row but keeps the id-keyed history and the bare row of the other account', async () => {
    const profiles = createStore('few-member-profiles', 'profiles');
    await saveGroup(group('X', [A, B], { accountPubkey: A }));
    await set('X', group('X', [B, C]), meta);
    await set('group:X', [{ pubkey: B }], profiles);
    const before = await entriesOf(profiles);

    await clearAllGroupData(A);

    expect(await ids()).toEqual(['bare/X']);
    expect(await get('X', meta)).toMatchObject({ id: 'X', memberPubkeys: [B, C] });
    expect(await entriesOf(profiles)).toEqual(before);
    expect(before.length).toBeGreaterThan(0);
  });
});

async function entriesOf(store: ReturnType<typeof createStore>): Promise<Array<[unknown, unknown]>> {
  const { entries } = await import('idb-keyval');
  return entries(store);
}
