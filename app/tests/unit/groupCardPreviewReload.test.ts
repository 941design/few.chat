/**
 * A chat change in group G must refresh G's list preview without every other
 * group card re-reading its whole stored history (bug: group-card-preview-
 * reloads-all-groups). The per-thread `messageRevision` is the change signal;
 * `shouldReloadPreview` is the card's decision on top of it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const idbStore = new Map<string, unknown>();
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => idbStore.get(key) ?? undefined),
  set: vi.fn(async (key: string, value: unknown) => { idbStore.set(key, value); }),
  del: vi.fn(async (key: string) => { idbStore.delete(key); }),
  delMany: vi.fn(async (ks: string[]) => { ks.forEach((k) => idbStore.delete(k)); }),
  keys: vi.fn(async () => [...idbStore.keys()]),
}));
vi.stubGlobal('localStorage', {
  getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {}, length: 0, key: () => null,
});

const chat = await import('@/src/lib/marmot/chatPersistence');
const { shouldReloadPreview } = await import('@/src/lib/messageEdits/messageActionUi');
const { createPreviewReader } = await import('@/src/lib/marmot/previewReader');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const msg = (groupId: string, id: string, createdAt = 1) =>
  ({ id, content: id, groupId, senderPubkey: A, createdAt });

beforeEach(() => idbStore.clear());

describe('messageRevision: only the written thread changes', () => {
  it('appending to G leaves every other thread unchanged', async () => {
    const before = chat.messageRevision(B);
    const beforeG = chat.messageRevision('g1');
    await chat.appendMessage('g1', msg('g1', 'm1'));
    expect(chat.messageRevision('g1')).not.toBe(beforeG);
    expect(chat.messageRevision(B)).toBe(before);
  });

  it('a read does not change the revision', async () => {
    await chat.appendMessage('g2', msg('g2', 'm1'));
    const rev = chat.messageRevision('g2');
    await chat.loadMessages('g2');
    expect(chat.messageRevision('g2')).toBe(rev);
  });

  it.each([
    ['edit in place', (g: string) => chat.updateMessageInPlace(g, 'm1', { content: 'x', edited: true } as never)],
    ['delete', (g: string) => chat.removeMessages(g, ['m1'])],
    ['tombstone', (g: string) => chat.tombstoneMessage(g, 'm1', 1 as never, A as never)],
    ['clear (purge)', (g: string) => chat.clearMessages(g)],
  ])('%s of the latest message changes the thread revision', async (_n, mutate) => {
    const g = `g-${_n}`;
    await chat.appendMessage(g, msg(g, 'm1'));
    const rev = chat.messageRevision(g);
    await mutate(g);
    expect(chat.messageRevision(g)).not.toBe(rev);
  });

  it('wiping all messages changes every wiped thread revision', async () => {
    await chat.appendMessage('w1', msg('w1', 'm1'));
    await chat.appendMessage('w2', msg('w2', 'm1'));
    const [r1, r2] = [chat.messageRevision('w1'), chat.messageRevision('w2')];
    await chat.clearAllMessages();
    expect(chat.messageRevision('w1')).not.toBe(r1);
    expect(chat.messageRevision('w2')).not.toBe(r2);
  });
});

describe('shouldReloadPreview', () => {
  const strings = { emptyText: 'e', photoText: 'p', structuredText: 's' };
  const ready = true;
  it('reads when never read, when the thread revision moved, or when the language changed', () => {
    expect(shouldReloadPreview(null, { revision: 0, strings, ready })).toBe(true);
    expect(shouldReloadPreview({ revision: 1, strings, ready }, { revision: 2, strings, ready })).toBe(true);
    expect(shouldReloadPreview({ revision: 1, strings, ready }, { revision: 1, strings: { ...strings, photoText: 'Foto' }, ready })).toBe(true);
  });
  it('reads again when session readiness flips (lease takeover)', () => {
    expect(shouldReloadPreview({ revision: 1, strings, ready: false }, { revision: 1, strings, ready: true })).toBe(true);
  });
  it('skips when nothing about this thread changed', () => {
    expect(shouldReloadPreview({ revision: 3, strings, ready }, { revision: 3, strings: { ...strings }, ready })).toBe(false);
  });
});

describe('every write path bumps the revision', () => {
  it('raw idb writes appear only inside the three wrappers', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../src/lib/marmot/chatPersistence.ts', import.meta.url), 'utf8');
    const uses = src.split('\n').filter((l) => /\b(idbSet|idbDel|idbDelMany)\(/.test(l));
    expect(uses.map((l) => l.trim())).toEqual([
      'await idbSet(key, value);',
      'await idbDel(key);',
      'await idbDelMany(deleted);',
    ]);
  });

  it('carrier add/retract changes the thread revision', async () => {
    const g = 'carrier-g';
    await chat.appendOrAddCarrier(g, msg(g, 'c1'), 'ev1');
    const rev = chat.messageRevision(g);
    await chat.retractMessageCarrier(g, 'c1', 'ev1', A);
    expect(chat.messageRevision(g)).not.toBe(rev);

  });
});

describe('createPreviewReader', () => {
  const strings = { emptyText: 'empty', photoText: 'p', structuredText: 's' };
  const setup = () => {
    const revs = new Map<string, number>();
    const pending: Array<{ id: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
    const load = vi.fn((id: string) => new Promise<{ messages: never[] }>((resolve, reject) => {
      pending.push({ id, resolve: resolve as never, reject });
    }));
    const make = () => createPreviewReader({ loadMessages: load as never, messageRevision: (id) => revs.get(id) ?? 0 });
    return { revs, pending, load, reader: make(), make };
  };
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('a write to G1 re-reads G1 only; G2 stays unread across the bump', async () => {
    const { revs, pending, load, make } = setup();
    const reader1 = make(); // one reader per mounted card
    const reader2 = make();
    const t1: Array<string | null> = [];
    const t2: Array<string | null> = [];
    // bump 0: both cards mount
    let c1 = reader1.run('G1', strings, true, (t) => t1.push(t));
    let c2 = reader2.run('G2', strings, true, (t) => t2.push(t));
    pending.splice(0).forEach((p) => p.resolve({ messages: [] }));
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    // bump after a write to G1: every card's effect re-runs
    revs.set('G1', 1);
    c1(); c2();
    c1 = reader1.run('G1', strings, true, (t) => t1.push(t));
    c2 = reader2.run('G2', strings, true, (t) => t2.push(t));
    pending.splice(0).forEach((p) => p.resolve({ messages: [] }));
    await flush();
    expect(load.mock.calls.map((c) => c[0])).toEqual(['G1', 'G2', 'G1']);
    expect(t2).toHaveLength(1);
  });

  it('retries a rejected load on the next run', async () => {
    const { pending, load, reader } = setup();
    let cleanup = reader.run('G1', strings, true, () => {});
    pending.splice(0)[0].reject(new Error('idb'));
    await flush();
    cleanup();
    cleanup = reader.run('G1', strings, true, () => {});
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('re-reads a run that was cancelled before it settled', async () => {
    const { load, reader } = setup();
    const texts: Array<string | null> = [];
    reader.run('G1', strings, true, (t) => texts.push(t))();
    reader.run('G1', strings, true, (t) => texts.push(t));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a write during an in-flight read causes a second load', async () => {
    const { revs, pending, load, reader } = setup();
    const cleanup = reader.run('G1', strings, true, () => {});
    revs.set('G1', 1); // lands while the first read is in flight
    pending.splice(0)[0].resolve({ messages: [] });
    await flush();
    cleanup();
    reader.run('G1', strings, true, () => {});
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a readiness flip forces one re-read', async () => {
    const { pending, load, reader } = setup();
    reader.run('G1', strings, false, () => {})();
    pending.splice(0).forEach((p) => p.resolve({ messages: [] }));
    await flush();
    reader.run('G1', strings, true, () => {});
    expect(load).toHaveBeenCalledTimes(2);
  });
});
