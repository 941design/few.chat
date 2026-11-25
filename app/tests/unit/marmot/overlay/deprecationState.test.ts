// @vitest-environment node
/**
 * overlay-state (S1): deprecation fields, helpers and the merge-preserving overlay write,
 * against a real (fake-indexeddb) overlay store and real history collaborators.
 */
import 'fake-indexeddb/auto';
import { createStore, get, set } from 'idb-keyval';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadAllGroups } from '@/src/lib/marmot/groupStorage';
import {
  deprecateStoredGroup, isDeprecated, loadGroup, markDeprecated, mergeMemberProfile, loadMemberProfiles,
  reviveGroup, reviveStoredGroup, saveGroup,
} from '@/src/lib/marmot/groupStorage';
import { appendMessage, loadMessages } from '@/src/lib/marmot/chatPersistence';
import { loadPolls, savePoll } from '@/src/lib/marmot/pollPersistence';
import { applyOptimistic, loadReactions, refreshReactionsFromStorage } from '@/src/lib/reactions/api';
import { applyDeleteEditSignal, snapshotMessageEditsState } from '@/src/lib/messageEdits/api';
import { addMessageRef, getBlob, getMessageRefs, setBlob } from '@/src/lib/marmot/mediaPersistence';
import type { Group } from '@/src/types';

const OWNER = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
// Fresh group id per test: open idb-keyval connections make wiping databases unreliable.
let ID = 'legacy-group-0';
let counter = 0;
const ownRows = async () => (await loadAllGroups()).filter((g) => g.id === ID);

const base = (over: Partial<Group> = {}): Group => ({
  id: ID, accountPubkey: OWNER, name: 'G', createdAt: 5, memberPubkeys: [OWNER, OTHER], relays: ['wss://r'], ...over,
});
const deprecatedFields: Partial<Group> = {
  deprecated: { reason: 'legacy', at: 111 }, adminPubkeys: [OWNER], successor: { groupId: 'next', inviter: OTHER },
  recreatedFrom: 'older', recreatedTo: 'newer', waitingMemberPubkeys: [OTHER],
};

/** Dumps every object store of every database except the group overlay store. */
async function dumpHistory(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const info of await indexedDB.databases()) {
    if (!info.name || info.name === 'few-groups-meta') continue;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(info.name!);
      req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
    });
    for (const store of Array.from(db.objectStoreNames)) {
      const tx = db.transaction(store, 'readonly');
      const os = tx.objectStore(store);
      const [k, v] = await Promise.all([
        new Promise<IDBValidKey[]>((r) => { const q = os.getAllKeys(); q.onsuccess = () => r(q.result); }),
        new Promise<unknown[]>((r) => { const q = os.getAll(); q.onsuccess = () => r(q.result); }),
      ]);
      const mine = k.map((key, i) => [key, v[i]] as const).filter(([key]) => JSON.stringify(key).includes(ID));
      out[`${info.name}/${store}`] = mine;
    }
    db.close();
  }
  return out;
}

beforeEach(() => { ID = `legacy-group-${++counter}`; });

describe('markDeprecated / reviveGroup / isDeprecated (pure)', () => {
  it('markDeprecated sets {reason, at} and is idempotent keeping the FIRST reason and at', () => {
    const once = markDeprecated(base(), 'legacy', 100);
    expect(once.deprecated).toEqual({ reason: 'legacy', at: 100 });
    const twice = markDeprecated(once, 'incompatible', 200);
    expect(twice).toBe(once);
    expect(twice.deprecated).toEqual({ reason: 'legacy', at: 100 });
  });

  it('markDeprecated uses a real clock by default (no constant stand-in)', () => {
    const before = Date.now();
    const at = markDeprecated(base(), 'incompatible').deprecated!.at;
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it('isDeprecated is true only for rows carrying deprecated', () => {
    expect(isDeprecated(base())).toBe(false);
    expect(isDeprecated(undefined)).toBe(false);
    expect(isDeprecated(markDeprecated(base(), 'legacy', 1))).toBe(true);
  });

  it('reviveGroup removes only deprecated and successor', () => {
    const revived = reviveGroup(base(deprecatedFields));
    expect(revived).toEqual(base({
      adminPubkeys: [OWNER], recreatedFrom: 'older', recreatedTo: 'newer', waitingMemberPubkeys: [OTHER],
    }));
    expect('deprecated' in revived).toBe(false);
    expect('successor' in revived).toBe(false);
  });
});

describe('deprecateStoredGroup (AC-STATE-1)', () => {
  it('persists deprecated and leaves chat, poll and profile rows byte-identical', async () => {
    await saveGroup(base());
    await appendMessage(ID, { id: 'm1', content: 'hello', senderPubkey: OTHER, groupId: ID, createdAt: 1 });
    await savePoll({ id: 'p1', groupId: ID, title: 'Q', options: [], pollType: 'singlechoice', creatorPubkey: OTHER, createdAt: 1, closed: false } as never);
    await mergeMemberProfile(ID, { pubkeyHex: OTHER, nickname: 'Bo', avatar: null, updatedAt: '2026-01-01T00:00:00.000Z' });
    const history = await dumpHistory();
    const loaded = { m: await loadMessages(ID), p: await loadPolls(ID), pr: await loadMemberProfiles(ID) };
    expect(Object.values(history).flat().length).toBeGreaterThanOrEqual(3);
    expect(loaded.m.messages).toHaveLength(1);
    expect(loaded.p).toHaveLength(1);
    expect(loaded.pr).toHaveLength(1);

    const marked = await deprecateStoredGroup(ID, OWNER, 'legacy', 42);

    expect(marked?.deprecated).toEqual({ reason: 'legacy', at: 42 });
    expect((await loadGroup(ID, OWNER))?.deprecated).toEqual({ reason: 'legacy', at: 42 });
    expect(await dumpHistory()).toEqual(history);
    expect({ m: await loadMessages(ID), p: await loadPolls(ID), pr: await loadMemberProfiles(ID) }).toEqual(loaded);
  });

  it('returns reaction, message-edit/delete and media rows unchanged through their real load APIs', async () => {
    await saveGroup(base());
    const thread = { kind: 'group', groupId: ID } as const;
    // A reaction (real persistence API; optimistic rows are written to IndexedDB).
    await applyOptimistic(thread, { id: 'r1', messageId: 'm-del', reactorPubkey: OWNER, emoji: '👍', eventId: '', createdAt: 5, removed: false });
    // A delete: a stored message plus its author's kind-5 delete signal (tombstoned row + slot meta).
    await appendMessage(ID, { id: 'm-del', content: 'bye', senderPubkey: OTHER, groupId: ID, createdAt: 2 });
    await applyDeleteEditSignal(thread, { id: 'd1', pubkey: OTHER, created_at: 10, kind: 5, tags: [['e', 'm-del']], content: '' }, { pubkey: OTHER, authenticity: 'mls' });
    // A media row: blob plus its message reference.
    await setBlob(ID, 'fp1', { bytes: new Uint8Array([1, 2, 3]), type: 'image/png' });
    await addMessageRef(ID, 'fp1', 'm-del');

    const readAll = async () => {
      // loadReactions is cache-first: re-read storage into the cache so the assertion reads the stored rows.
      await refreshReactionsFromStorage(`few:reactions:group:${ID}`);
      return {
        reactions: await loadReactions(thread), messages: (await loadMessages(ID)).messages,
        edits: await snapshotMessageEditsState(ID), blob: await getBlob(ID, 'fp1'), refs: await getMessageRefs(ID, 'fp1'),
      };
    };
    const before = await readAll();
    // The seeded rows exist (the comparison below is not over empty results).
    expect(before.reactions).toHaveLength(1);
    expect(before.messages).toHaveLength(1);
    expect(before.messages[0]).toMatchObject({ id: 'm-del', tombstoned: true });
    expect((before.edits as { slotMeta: unknown[] }).slotMeta).toHaveLength(1);
    expect(before.blob?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(before.refs).toEqual(['m-del']);

    await deprecateStoredGroup(ID, OWNER, 'legacy', 42);

    expect(await readAll()).toEqual(before);
  });

  it('is idempotent in storage: a second marking keeps the first reason and at', async () => {
    await saveGroup(base());
    await deprecateStoredGroup(ID, OWNER, 'legacy', 10);
    await deprecateStoredGroup(ID, OWNER, 'incompatible', 20);
    expect((await loadGroup(ID, OWNER))?.deprecated).toEqual({ reason: 'legacy', at: 10 });
  });

  it('returns undefined for an unknown group and writes nothing', async () => {
    expect(await deprecateStoredGroup('nope', OWNER, 'legacy')).toBeUndefined();
    expect(await ownRows()).toEqual([]);
  });

  it('marks a pre-adoption (ownerless) row and re-keys it to the owner', async () => {
    await saveGroup(base({ accountPubkey: undefined }));
    await deprecateStoredGroup(ID, OWNER, 'legacy', 7);
    const all = await ownRows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ accountPubkey: OWNER, deprecated: { reason: 'legacy', at: 7 } });
  });
});

describe('merge-preserving overlay write', () => {
  it('a writer without the fields keeps every deprecation/recreation field of an owned row', async () => {
    await saveGroup(base(deprecatedFields));
    await saveGroup(base({ name: 'Renamed', unloadable: true }));
    expect(await loadGroup(ID, OWNER)).toEqual(base({ ...deprecatedFields, name: 'Renamed', unloadable: true }));
  });

  it('an owner write migrating a bare legacy row carries the bare row\'s fields over and removes the bare key', async () => {
    await saveGroup(base({ ...deprecatedFields, accountPubkey: undefined }));
    await saveGroup(base({ name: 'adopted' }));
    const all = await ownRows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ accountPubkey: OWNER, name: 'adopted', ...deprecatedFields });
  });

  it('a stale pre-adoption tab writing the BARE key leaves the owner row byte-identical (AC-STATE-5)', async () => {
    await saveGroup(base(deprecatedFields));
    const ownerKey = `${OWNER}:${ID}`;
    const store = createStore('few-groups-meta', 'groups');
    const before = JSON.stringify(await get(ownerKey, store));

    // The old build writes `set(group.id, group)` straight into the overlay store, ownerless.
    await set(ID, { id: ID, name: 'stale tab', createdAt: 1, memberPubkeys: [OWNER], relays: [] }, store);

    expect(JSON.stringify(await get(ownerKey, store))).toBe(before);
    expect(await loadGroup(ID, OWNER)).toEqual(base(deprecatedFields));
    expect((await loadGroup(ID, OWNER))?.deprecated).toEqual({ reason: 'legacy', at: 111 });

    // The next owner write must not adopt the stale bare row's values, and must drop the bare key.
    await saveGroup(base({ name: 'renamed' }));
    const all = await ownRows();
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual(base({ ...deprecatedFields, name: 'renamed' }));
    expect(await get(ID, store)).toBeUndefined();
  });

  it('a present value in the incoming row wins over the stored one', async () => {
    await saveGroup(base(deprecatedFields));
    await saveGroup(base({ adminPubkeys: [OTHER], waitingMemberPubkeys: [] }));
    expect(await loadGroup(ID, OWNER)).toMatchObject({ adminPubkeys: [OTHER], waitingMemberPubkeys: [], deprecated: { at: 111 } });
  });

  it('does not carry fields across different owners', async () => {
    await saveGroup(base(deprecatedFields));
    await saveGroup(base({ accountPubkey: OTHER }));
    expect(await loadGroup(ID, OTHER)).toEqual(base({ accountPubkey: OTHER }));
    expect(await loadGroup(ID, OWNER)).toEqual(base(deprecatedFields));
  });
});

describe('atomic read-merge-write', () => {
  it('two tabs saving the same id concurrently never lose a preserved field', async () => {
    await saveGroup(base());
    const results = await Promise.all([
      saveGroup(base({ name: 'tab-a', waitingMemberPubkeys: [OTHER] })),
      saveGroup(base({ name: 'tab-b', recreatedTo: 'newer' })),
      saveGroup(base({ name: 'tab-c', successor: { groupId: 'next', inviter: OTHER } })),
    ]);
    const stored = await loadGroup(ID, OWNER);
    expect(stored).toMatchObject({ waitingMemberPubkeys: [OTHER], recreatedTo: 'newer', successor: { groupId: 'next', inviter: OTHER } });
    expect(await ownRows()).toHaveLength(1);
    expect(results[2]).toEqual(stored);
  });

  it('interleaved deprecate and save keep both the marker and the concurrent field', async () => {
    await saveGroup(base());
    await Promise.all([deprecateStoredGroup(ID, OWNER, 'legacy', 9), saveGroup(base({ waitingMemberPubkeys: [OTHER] }))]);
    expect(await loadGroup(ID, OWNER)).toMatchObject({ deprecated: { reason: 'legacy', at: 9 }, waitingMemberPubkeys: [OTHER] });
  });

  it('returns the merged stored row', async () => {
    await saveGroup(base(deprecatedFields));
    const merged = await saveGroup(base({ name: 'x' }));
    expect(merged).toEqual(base({ ...deprecatedFields, name: 'x' }));
  });

  it('never stores adminPubkeys: [] (normalized to not given, stored value kept)', async () => {
    await saveGroup(base({ adminPubkeys: [OWNER] }));
    await saveGroup(base({ adminPubkeys: [] }));
    expect((await loadGroup(ID, OWNER))?.adminPubkeys).toEqual([OWNER]);
    await saveGroup(base({ id: `${ID}-fresh`, adminPubkeys: [] }));
    const fresh = await loadGroup(`${ID}-fresh`, OWNER);
    expect(fresh).toBeDefined();
    expect('adminPubkeys' in fresh!).toBe(false);
  });

  it('a failing lease check aborts the write before any change', async () => {
    await saveGroup(base({ name: 'kept' }));
    await expect(saveGroup(base({ name: 'lost' }), () => { throw new Error('lease'); })).rejects.toThrow('lease');
    expect((await loadGroup(ID, OWNER))?.name).toBe('kept');
  });
});

describe('reviveStoredGroup', () => {
  it('removes deprecated and successor durably; later plain writes do not bring them back; history untouched', async () => {
    await saveGroup(base(deprecatedFields));
    await appendMessage(ID, { id: 'm1', content: 'hello', senderPubkey: OTHER, groupId: ID, createdAt: 1 });
    const history = await dumpHistory();

    const revived = await reviveStoredGroup(ID, OWNER);
    expect(revived).toBeDefined();
    const stored = await loadGroup(ID, OWNER);
    expect(stored).toEqual(base({ adminPubkeys: [OWNER], recreatedFrom: 'older', recreatedTo: 'newer', waitingMemberPubkeys: [OTHER] }));

    await saveGroup({ ...stored!, name: 'live again' });
    expect(isDeprecated(await loadGroup(ID, OWNER))).toBe(false);
    expect((await loadGroup(ID, OWNER))?.successor).toBeUndefined();
    expect(await dumpHistory()).toEqual(history);
  });

  it('returns undefined when no row exists', async () => {
    expect(await reviveStoredGroup('nope', OWNER)).toBeUndefined();
  });
});

describe('pre-epic rows (AC-STATE-3)', () => {
  it('a row without adminPubkeys/deprecated loads unchanged and is not deprecated', async () => {
    const legacy = base();
    await saveGroup(legacy);
    const loaded = await loadGroup(ID, OWNER);
    expect(loaded).toEqual(legacy);
    expect(isDeprecated(loaded)).toBe(false);
    expect('adminPubkeys' in loaded!).toBe(false);
  });

  it('a raw owner-keyed row written by the pre-epic build (accountPubkey, no new fields) reads back untouched', async () => {
    const raw = { id: ID, accountPubkey: OWNER, name: 'Old', createdAt: 5, memberPubkeys: [OWNER, OTHER], relays: ['wss://r'] };
    await set(`${OWNER}:${ID}`, raw, createStore('few-groups-meta', 'groups'));
    const loaded = await loadGroup(ID, OWNER);
    expect(loaded).toEqual(raw);
    expect(isDeprecated(loaded)).toBe(false);
    expect((await ownRows())).toEqual([raw]);
  });
});

describe('admin snapshot validation (VQ-S1-006)', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);

  it('drops malformed entries, lowercases, dedupes and sorts on every write', async () => {
    await saveGroup(base({ adminPubkeys: [B.toUpperCase(), A, B, 'abc', 'z'.repeat(64), `${A}0`, '', 42 as never] }));
    expect((await loadGroup(ID, OWNER))?.adminPubkeys).toEqual([A, B]);
  });

  it('treats a list with nothing valid as absent: no key stored, previous snapshot kept', async () => {
    await saveGroup(base({ adminPubkeys: [A] }));
    await saveGroup(base({ adminPubkeys: ['short', 'g'.repeat(64)] }));
    expect((await loadGroup(ID, OWNER))?.adminPubkeys).toEqual([A]);
    await saveGroup(base({ id: `${ID}-fresh`, adminPubkeys: ['nothex'] }));
    expect('adminPubkeys' in (await loadGroup(`${ID}-fresh`, OWNER))!).toBe(false);
  });

  it('a stored malformed snapshot is not carried over into a later write', async () => {
    await set(`${OWNER}:${ID}`, base({ adminPubkeys: ['bogus', A.toUpperCase()] }), createStore('few-groups-meta', 'groups'));
    await saveGroup(base({ name: 'next' }));
    expect((await loadGroup(ID, OWNER))?.adminPubkeys).toEqual([A]);
  });
});
