// @vitest-environment node
/** `addObserved` on approval tombstones (N-S4): union merge, idempotent flagging, backward compatible, cap rules unchanged. */
import { describe, expect, it } from 'vitest';
import { createMemoryTombstoneStore } from './helpers/memoryTombstonePort';

const G = 'g';
const R = '11'.repeat(32);
const NOW = 1_700_000_000_000;
const approved = (over: Record<string, unknown> = {}) => ({ kind: 'approved' as const, groupId: G, nonce: 'n1', requester: R, expiresAt: NOW + 1000, ...over });

describe('TombstoneStore.markAddObserved', () => {
  it('flags the live approval, is idempotent, and reports false for a missing triple', async () => {
    const s = createMemoryTombstoneStore(() => NOW);
    expect(await s.markAddObserved(G, 'n1', R)).toBe(false);
    await s.add(approved());
    expect((await s.listForHandover(G))[0].addObserved).toBeUndefined();
    expect(await s.markAddObserved(G, 'n1', R.toUpperCase())).toBe(true);
    expect(await s.markAddObserved(G, 'n1', R)).toBe(true);
    expect((await s.listForHandover(G))[0].addObserved).toBe(true);
  });

  it('merge is a union: a later unflagged add never clears the flag; a flagged add over an unflagged row sets it (merged)', async () => {
    const s = createMemoryTombstoneStore(() => NOW);
    await s.add(approved());
    expect((await s.add(approved({ addObserved: true }))).outcome).toBe('merged');
    expect((await s.add(approved({ expiresAt: NOW + 2000 }))).outcome).toBe('merged');
    expect((await s.add(approved())).outcome).toBe('unchanged');
    const [t] = await s.listForHandover(G);
    expect(t.addObserved).toBe(true);
    expect(t.expiresAt).toBe(NOW + 2000);
  });

  it('never flags a denial', async () => {
    const s = createMemoryTombstoneStore(() => NOW);
    await s.add({ kind: 'denied', groupId: G, nonce: 'n1', requester: R, expiresAt: NOW + 1000, addObserved: true } as never);
    expect((await s.listForHandover(G))[0].addObserved).toBeUndefined();
    expect(await s.markAddObserved(G, 'n1', R)).toBe(false);
  });

  it('is gated by allowed() inside the transaction: a refused account is not written and reports false', async () => {
    let allowed = true;
    const { createTombstoneStore } = await import('@/src/lib/marmot/linkAdmission/tombstoneStore');
    const { createMemoryTombstonePort } = await import('./helpers/memoryTombstonePort');
    const s = createTombstoneStore({ port: createMemoryTombstonePort(), stubs: { list: async () => [], remove: async () => false, pruneExpired: async () => 0 }, now: () => NOW, allowed: () => allowed });
    await s.add(approved());
    allowed = false;
    expect(await s.markAddObserved(G, 'n1', R)).toBe(false);
    allowed = true;
    expect(await s.isAddObserved(G, 'n1', R)).toBe(false);
    expect(await s.markAddObserved(G, 'n1', R)).toBe(true);
    expect(await s.isAddObserved(G, 'n1', R)).toBe(true);
  });
});
