/**
 * Bug own-dm-lost-before-relay-ack: an own text DM sent before its relay ack must survive a
 * reload. The send leaves a device-local record (written before any await); the next session
 * shows the row again, republishes the SAME rumor, stores it once and clears the record. A
 * failed republish keeps the row as failed with a working retry.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '@/src/lib/marmot/chatPersistence';
import type { UnsignedRumor } from '@/src/lib/directMessages';
import {
  forgetDmSend, forgetDmSendsForPeer, getDmSend, hasDmSend, listDmSends, rememberDmSend, DM_SEND_PREFIX,
} from '@/src/lib/dmInterruptedSend';
import {
  _resetPendingOwnSends, ownRowStatusOf, ownRowStatusesFor, pendingOwnSendsFor, registerPendingOwnSend,
  setOwnRowStatus, updatePendingOwnSend, subscribePendingOwnSendSettled,
} from '@/src/lib/pendingOwnSends';
import { recoverInterruptedDmSends, retryInterruptedDmSend, type DmRecoveryDeps } from '@/src/lib/dmSendRecovery';

const ME = 'aa'.repeat(32);
const BOB = 'bb'.repeat(32);
const CAROL = 'cc'.repeat(32);
const thread = (peer: string) => `dm:${peer}`;

class MemoryStorage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

const rumor = (id: string, createdAt = 100, content = JSON.stringify({ type: 'text', text: `text ${id}` })): UnsignedRumor =>
  ({ id, kind: 14, pubkey: ME, created_at: createdAt, tags: [['p', BOB]], content });

type Harness = ReturnType<typeof harness>;
function harness(opts: { publishFails?: () => boolean; peer?: DmRecoveryDeps['peerStatus'] } = {}) {
  const stored = new Map<string, ChatMessage[]>();
  const pending = new Set<string>();
  const current = new Map<string, 'sending' | 'failed' | 'confirmed'>();
  const statuses: Array<[string, string]> = [];
  const published: UnsignedRumor[] = [];
  const deps: DmRecoveryDeps = {
    account: ME,
    isStored: async (t, id) => (stored.get(t) ?? []).some((m) => m.id === id),
    publish: async (r) => {
      if (opts.publishFails?.()) throw new Error('relay timeout');
      published.push(r);
    },
    persist: async (t, _peer, msg) => {
      const rows = stored.get(t) ?? [];
      if (!rows.some((m) => m.id === msg.id)) stored.set(t, [...rows, msg]);
    },
    statusOf: (_o, id) => (pending.has(id) ? current.get(id) ?? 'sending' : undefined),
    peerStatus: opts.peer ?? (() => 'allowed'),
    register: (_o, msg) => { pending.add(msg.id); },
    setStatus: (_o, _t, id, status) => { statuses.push([id, status]); if (status !== 'forgotten') current.set(id, status); if (status === 'confirmed' || status === 'forgotten') pending.delete(id); },
  };
  return { deps, stored, pending, statuses, published };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new MemoryStorage());
});

describe('send record', () => {
  it('round-trips the full rumor and thread, per account and peer', () => {
    const r = rumor('m1');
    expect(rememberDmSend(ME, BOB, thread(BOB), r)).toBe(true);
    expect(getDmSend(ME, BOB, 'm1')).toMatchObject({ rumor: r, threadId: thread(BOB), peerPubkeyHex: BOB });
    expect(listDmSends(ME).map((x) => x.rumor.id)).toEqual(['m1']);
    expect(listDmSends('dd'.repeat(32))).toEqual([]);
  });

  it('lists oldest first and ignores malformed records', () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('late', 300));
    rememberDmSend(ME, CAROL, thread(CAROL), { ...rumor('early', 100), tags: [['p', CAROL]] });
    localStorage.setItem(`${DM_SEND_PREFIX}${ME}:${BOB}:junk`, '{not json');
    localStorage.setItem(`${DM_SEND_PREFIX}${ME}:${BOB}:mismatch`, JSON.stringify({ threadId: 't', rumor: rumor('other') }));
    expect(listDmSends(ME).map((x) => x.rumor.id)).toEqual(['early', 'late']);
  });

  it('forget removes one record; forgetDmSendsForPeer removes the peer across accounts only', () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('a'));
    rememberDmSend(ME, BOB, thread(BOB), rumor('b'));
    rememberDmSend(ME, CAROL, thread(CAROL), { ...rumor('c'), tags: [['p', CAROL]] });
    rememberDmSend('dd'.repeat(32), BOB, thread(BOB), { ...rumor('d'), pubkey: 'dd'.repeat(32) });
    forgetDmSend(ME, BOB, 'a');
    expect(hasDmSend(ME, BOB, 'a')).toBe(false);
    forgetDmSendsForPeer(BOB);
    expect(hasDmSend(ME, BOB, 'b')).toBe(false);
    expect(hasDmSend('dd'.repeat(32), BOB, 'd')).toBe(false);
    expect(hasDmSend(ME, CAROL, 'c')).toBe(true);
  });

  it('reports false instead of throwing when storage refuses the write', () => {
    vi.stubGlobal('localStorage', { setItem() { throw new Error('quota'); }, getItem: () => null, removeItem() { throw new Error('x'); }, length: 0, key: () => null });
    expect(rememberDmSend(ME, BOB, thread(BOB), rumor('m'))).toBe(false);
    expect(() => forgetDmSend(ME, BOB, 'm')).not.toThrow();
  });
});

describe('recoverInterruptedDmSends (reload before the ack)', () => {
  it('shows the message again, republishes the same rumor, stores it once and clears the record', async () => {
    const r = rumor('m1');
    rememberDmSend(ME, BOB, thread(BOB), r);
    const h = harness();
    await recoverInterruptedDmSends(h.deps);
    expect(h.published).toEqual([r]);
    expect(h.stored.get(thread(BOB))).toEqual([
      { id: 'm1', content: 'text m1', senderPubkey: ME, groupId: thread(BOB), createdAt: 100_000 },
    ]);
    expect(hasDmSend(ME, BOB, 'm1')).toBe(false);
    expect(h.statuses).toEqual([['m1', 'confirmed']]);
  });

  it('registers the pending row before the republish settles', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness();
    let seenWhilePublishing = false;
    const publish = h.deps.publish;
    h.deps.publish = async (r, p) => { seenWhilePublishing = h.pending.has('m1'); await publish(r, p); };
    await recoverInterruptedDmSends(h.deps);
    expect(seenWhilePublishing).toBe(true);
  });

  it('does not republish or duplicate a message that was stored when the original publish landed', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness();
    h.stored.set(thread(BOB), [{ id: 'm1', content: 'text m1', senderPubkey: ME, groupId: thread(BOB), createdAt: 100_000 }]);
    await recoverInterruptedDmSends(h.deps);
    expect(h.published).toEqual([]);
    expect(h.stored.get(thread(BOB))).toHaveLength(1);
    expect(hasDmSend(ME, BOB, 'm1')).toBe(false);
  });

  it('skips a send that is already in flight in this document (live send, second pass)', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness();
    h.pending.add('m1');
    await recoverInterruptedDmSends(h.deps);
    expect(h.published).toEqual([]);
    expect(hasDmSend(ME, BOB, 'm1')).toBe(true);
  });

  it('two overlapping recovery passes publish and store the message once', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness();
    await Promise.all([recoverInterruptedDmSends(h.deps), recoverInterruptedDmSends(h.deps)]);
    expect(h.published).toHaveLength(1);
    expect(h.stored.get(thread(BOB))).toHaveLength(1);
  });

  it('keeps a failed republish as a failed row with its record, never dropping it', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness({ publishFails: () => true });
    await expect(recoverInterruptedDmSends(h.deps)).resolves.toBeUndefined();
    expect(h.statuses).toEqual([['m1', 'failed']]);
    expect(h.pending.has('m1')).toBe(true);
    expect(h.stored.get(thread(BOB))).toBeUndefined();
    expect(hasDmSend(ME, BOB, 'm1')).toBe(true);
  });

  it('does not store into a thread wiped (record removed) while the republish was running', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness();
    const publish = h.deps.publish;
    h.deps.publish = async (r, p) => { await publish(r, p); forgetDmSendsForPeer(BOB); };
    await recoverInterruptedDmSends(h.deps);
    expect(h.stored.get(thread(BOB))).toBeUndefined();
    expect(h.statuses).toEqual([['m1', 'forgotten']]);
  });

  it('is a no-op for another account\'s records', async () => {
    rememberDmSend('dd'.repeat(32), BOB, thread(BOB), { ...rumor('m1'), pubkey: 'dd'.repeat(32) });
    const h = harness();
    await recoverInterruptedDmSends(h.deps);
    expect(h.published).toEqual([]);
  });
});

describe('retryInterruptedDmSend', () => {
  it('delivers a failed row with the same rumor, then stores it and clears the record', async () => {
    const r = rumor('m1');
    rememberDmSend(ME, BOB, thread(BOB), r);
    let fail = true;
    const h = harness({ publishFails: () => fail });
    await recoverInterruptedDmSends(h.deps);
    fail = false;
    await retryInterruptedDmSend(h.deps, BOB, 'm1', thread(BOB));
    expect(h.published).toEqual([r]);
    expect(h.stored.get(thread(BOB))).toHaveLength(1);
    expect(hasDmSend(ME, BOB, 'm1')).toBe(false);
    expect(h.statuses.map(([, s]) => s)).toEqual(['failed', 'sending', 'confirmed']);
  });

  it('rejects and stays failed when the retry fails too', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness({ publishFails: () => true });
    await expect(retryInterruptedDmSend(h.deps, BOB, 'm1', thread(BOB))).rejects.toThrow('relay timeout');
    expect(h.statuses.at(-1)).toEqual(['m1', 'failed']);
    expect(hasDmSend(ME, BOB, 'm1')).toBe(true);
  });

  it('settles instead of retrying when no record is left (forgotten, or confirmed when stored)', async () => {
    await expect(retryInterruptedDmSend(harness().deps, BOB, 'gone', thread(BOB))).resolves.toBeUndefined();
  });
});

describe('record integrity and lifecycle edge cases', () => {
  it('rejects records for another account or whose p tag is not the peer in the key', () => {
    rememberDmSend(ME, BOB, thread(BOB), { ...rumor('foreign'), pubkey: 'dd'.repeat(32) });
    rememberDmSend(ME, BOB, thread(BOB), { ...rumor('wrongpeer'), tags: [['p', CAROL]] });
    rememberDmSend(ME, BOB, thread(BOB), rumor('ok'));
    expect(listDmSends(ME).map((x) => x.rumor.id)).toEqual(['ok']);
    expect(getDmSend(ME, BOB, 'wrongpeer')).toBeNull();
  });

  it('forgets a record of a blocked or disallowed peer without publishing, keeps it while the allow-list is unknown', async () => {
    for (const [peer, kept] of [['blocked', false], ['disallowed', false], ['unknown', true]] as const) {
      rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
      const h = harness({ peer: () => peer });
      await recoverInterruptedDmSends(h.deps);
      expect(h.published).toEqual([]);
      expect(hasDmSend(ME, BOB, 'm1')).toBe(kept);
      forgetDmSend(ME, BOB, 'm1');
    }
  });

  it('a failed republish whose record vanished (another tab settled it) is forgotten, not an unretryable failed row', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness({ publishFails: () => { forgetDmSend(ME, BOB, 'm1'); return true; } });
    await recoverInterruptedDmSends(h.deps);
    expect(h.statuses).toEqual([['m1', 'forgotten']]);
  });

  it('a retry whose record vanished during the publish settles without storing', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness();
    const publish = h.deps.publish;
    h.deps.publish = async (r, p) => { await publish(r, p); forgetDmSendsForPeer(BOB); };
    await retryInterruptedDmSend(h.deps, BOB, 'm1', thread(BOB));
    expect(h.stored.get(thread(BOB))).toBeUndefined();
    expect(h.statuses.at(-1)).toEqual(['m1', 'forgotten']);
  });

  it('ignores a retry while the row is already sending (double click)', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = harness();
    h.pending.add('m1');
    await retryInterruptedDmSend(h.deps, BOB, 'm1', thread(BOB));
    expect(h.published).toEqual([]);
  });
});

describe('with the real pending-send registry', () => {
  beforeEach(() => _resetPendingOwnSends());

  function realHarness(fail: { on: boolean }) {
    const base = harness({ publishFails: () => fail.on });
    const deps: DmRecoveryDeps = {
      ...base.deps,
      statusOf: ownRowStatusOf,
      register: (o, msg) => { registerPendingOwnSend(o, msg); updatePendingOwnSend(o, msg); },
      setStatus: setOwnRowStatus,
    };
    return { ...base, deps };
  }

  it('a failed republish leaves the row reported as failed, a retry settles it as persisted', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const fail = { on: true };
    const h = realHarness(fail);
    const settled: boolean[] = [];
    subscribePendingOwnSendSettled(ME, thread(BOB), (e) => settled.push(e.persisted));
    await recoverInterruptedDmSends(h.deps);
    expect(pendingOwnSendsFor(ME, thread(BOB)).map((v) => v.id)).toEqual(['m1']);
    expect(ownRowStatusesFor(ME, thread(BOB))).toEqual([{ id: 'm1', status: 'failed' }]);
    expect(settled).toEqual([]);

    fail.on = false;
    await retryInterruptedDmSend(h.deps, BOB, 'm1', thread(BOB));
    expect(settled).toEqual([true]);
    expect(pendingOwnSendsFor(ME, thread(BOB))).toEqual([]);
    expect(ownRowStatusesFor(ME, thread(BOB))).toEqual([]);
    expect(h.stored.get(thread(BOB))).toHaveLength(1);
  });

  it('a successful recovery is settled as persisted', async () => {
    rememberDmSend(ME, BOB, thread(BOB), rumor('m1'));
    const h = realHarness({ on: false });
    const settled: boolean[] = [];
    subscribePendingOwnSendSettled(ME, thread(BOB), (e) => settled.push(e.persisted));
    await recoverInterruptedDmSends(h.deps);
    expect(settled).toEqual([true]);
  });
});

describe('wiring (source guards for the parts that need a browser)', () => {
  const read = (p: string) => fs.readFileSync(path.resolve(__dirname, '../..', p), 'utf8');

  it('ContactChat records the send synchronously, before its first await', () => {
    const src = read('src/components/contacts/ContactChat.tsx');
    const body = src.slice(src.indexOf('const sendMessage = useCallback'), src.indexOf('const sendImageMessage = useCallback'));
    const remember = body.indexOf('rememberDmSend(');
    expect(remember).toBeGreaterThan(body.indexOf('buildChatRumor('));
    expect(body.indexOf('await ')).toBeGreaterThan(remember);
    expect(body.indexOf('forgetDmSend(')).toBeGreaterThan(body.indexOf('persistOwnSend('));
  });

  it('deleting an unacked own send drops its record and pending row', () => {
    const src = read('src/components/contacts/ContactChat.tsx');
    const body = src.slice(src.indexOf('const handleDeleteMessage = useCallback'), src.indexOf('const handleEditMessage = useCallback'));
    expect(body.indexOf('forgetDmSend(')).toBeGreaterThan(body.indexOf('await publishDirectDelete('));
    expect(body.indexOf('forgetOwnRowStatus(')).toBeGreaterThan(body.indexOf('await publishDirectDelete('));
  });

  it('wipes: device reset, peer wipe and stranger purge clear the records', () => {
    expect(read('src/lib/storage.ts')).toContain('DM_SEND_PREFIX');
    const chat = read('src/lib/marmot/chatPersistence.ts');
    expect(chat.match(/forgetDmSendsForPeer\(/g)?.length).toBeGreaterThanOrEqual(3);
  });
});
