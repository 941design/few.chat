// @vitest-environment node
/**
 * Pure coverage logic: which relays receive which existing key-package slot events, what counts as an
 * acknowledgement, and what the local record may claim. Library-level behaviour (a refusing relay during a
 * real rebuild, a real boot) is covered by keyPackageCoverage.harness.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@941design/nostr-events/event';
import {
  coverageStorageKey,
  ensureKeyPackageCoverage,
  type KeyPackageCoverageInput,
} from '@/src/lib/marmot/client/keyPackageCoverage';

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const [A, B, C] = ['wss://a.example/', 'wss://b.example/', 'wss://c.example/'];

const slot = (id: string, overrides: Partial<NostrEvent> = {}): NostrEvent =>
  ({ id, pubkey: ME, kind: 30443, created_at: 1, tags: [], content: '', sig: 's', ...overrides });
const SLOTS = [slot('s1'), slot('s2')];

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

type Behaviour = (relay: string, event: NostrEvent, attempt: number) => { ok: boolean; message?: string } | undefined;
function harness(behaviour: Behaviour = () => ({ ok: true })) {
  const calls: Array<{ relays: string[]; id: string }> = [];
  const attempts = new Map<string, number>();
  const publish: KeyPackageCoverageInput['publish'] = async (relays, event) => {
    calls.push({ relays: [...relays], id: event.id });
    const out: Record<string, { from: string; ok: boolean; message?: string }> = {};
    for (const relay of relays) {
      const key = `${relay}|${event.id}`;
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      const response = behaviour(relay, event, attempt);
      if (response) out[relay] = { from: relay, ...response };
    }
    return out;
  };
  return { calls, publish };
}
const input = (h: ReturnType<typeof harness>, extra: Partial<KeyPackageCoverageInput> = {}): KeyPackageCoverageInput =>
  ({ pubkey: ME, relays: [A, B], slots: SLOTS, publish: h.publish, isLive: () => true, mode: 'boot', ...extra });
const record = (pubkey = ME) => JSON.parse(store.get(coverageStorageKey(pubkey)) ?? 'null');

describe('ensureKeyPackageCoverage', () => {
  it('publishes every slot to every relay on an absent record and records only real acks', async () => {
    const h = harness((relay) => (relay === B ? undefined : { ok: true }));
    const result = await ensureKeyPackageCoverage(input(h));
    expect(result.covered).toEqual([A]);
    expect(result.uncovered).toEqual([B]);
    expect(record()).toEqual({ relays: [A], slotIds: ['s1', 's2'] });
  });

  it('retries once and counts the relay covered when it acks the second time', async () => {
    const h = harness((_relay, _e, attempt) => (attempt === 1 ? { ok: false, message: 'blocked: busy' } : { ok: true }));
    const result = await ensureKeyPackageCoverage(input(h));
    expect(result.uncovered).toEqual([]);
    expect(record().relays).toEqual([A, B]);
    // the retry only goes to relays that still lack a slot
    expect(h.calls).toHaveLength(4);
  });

  it('does not retry more than once', async () => {
    const h = harness(() => ({ ok: false, message: 'blocked: no' }));
    const result = await ensureKeyPackageCoverage(input(h));
    expect(result.uncovered).toEqual([A, B]);
    expect(h.calls).toHaveLength(4); // 2 slots x 2 rounds, relays batched per event
  });

  it('does not retry a relay that gave no answer (it would only cost another deadline)', async () => {
    const h = harness((relay) => (relay === B ? undefined : { ok: true }));
    const result = await ensureKeyPackageCoverage(input(h));
    expect(result.uncovered).toEqual([B]);
    expect(h.calls).toHaveLength(2); // one round, one call per slot
  });

  it('publishes all slots of a round concurrently', async () => {
    let inFlight = 0;
    let peak = 0;
    const publish: KeyPackageCoverageInput['publish'] = async (relays) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return Object.fromEntries(relays.map((relay) => [relay, { from: relay, ok: true }]));
    };
    await ensureKeyPackageCoverage(input(harness(), { publish }));
    expect(peak).toBe(2);
  });

  it('treats slash and no-slash spellings of a relay as one relay', async () => {
    const h = harness();
    const result = await ensureKeyPackageCoverage(input(h, { relays: ['wss://a.example', 'wss://a.example/'] }));
    expect(h.calls.every((call) => call.relays.length === 1)).toBe(true);
    expect(result.uncovered).toEqual([]);
    // a record written with one spelling covers the other
    const again = harness();
    await ensureKeyPackageCoverage(input(again, { relays: ['wss://a.example/'] }));
    expect(again.calls).toEqual([]);
  });

  it('answers keyed by a normalised URL still count', async () => {
    const publish: KeyPackageCoverageInput['publish'] = async () => ({ 'wss://a.example/': { from: 'x', ok: true } });
    const result = await ensureKeyPackageCoverage(input(harness(), { publish, relays: ['wss://a.example'] }));
    expect(result.uncovered).toEqual([]);
  });

  it('writes no record when the slots rotated while publishing', async () => {
    const result = await ensureKeyPackageCoverage(input(harness(), { slotIdsStillCurrent: async () => false }));
    expect(result.covered).toEqual([A, B]);
    expect(store.size).toBe(0);
  });

  it('counts a duplicate: refusal as covered', async () => {
    const h = harness(() => ({ ok: false, message: 'duplicate: already have this event' }));
    expect((await ensureKeyPackageCoverage(input(h))).uncovered).toEqual([]);
  });

  it('is a zero-publish no-op for full coverage with unchanged slot ids', async () => {
    store.set(coverageStorageKey(ME), JSON.stringify({ relays: [A, B], slotIds: ['s2', 's1'] }));
    const h = harness();
    const result = await ensureKeyPackageCoverage(input(h));
    expect(h.calls).toEqual([]);
    expect(result).toMatchObject({ covered: [A, B], uncovered: [], publishes: 0 });
  });

  it('publishes only to the relay missing from the record when slot ids are unchanged', async () => {
    store.set(coverageStorageKey(ME), JSON.stringify({ relays: [A], slotIds: ['s1', 's2'] }));
    const h = harness();
    await ensureKeyPackageCoverage(input(h));
    expect(h.calls.every((call) => call.relays.length === 1 && call.relays[0] === B)).toBe(true);
    expect(h.calls.map(({ id }) => id).sort()).toEqual(['s1', 's2']);
    expect(record().relays).toEqual([A, B]);
  });

  it('republishes to all relays when the slot ids changed', async () => {
    store.set(coverageStorageKey(ME), JSON.stringify({ relays: [A, B], slotIds: ['old'] }));
    const h = harness();
    await ensureKeyPackageCoverage(input(h));
    expect(h.calls.filter(({ id }) => id === 's1')[0].relays).toEqual([A, B]);
    expect(record().slotIds).toEqual(['s1', 's2']);
  });

  it('save mode republishes to every relay even when the record claims coverage', async () => {
    store.set(coverageStorageKey(ME), JSON.stringify({ relays: [A, B], slotIds: ['s1', 's2'] }));
    const h = harness();
    await ensureKeyPackageCoverage(input(h, { mode: 'save' }));
    expect(h.calls).toHaveLength(2);
  });

  it('a relay dropped from the configured set leaves the record', async () => {
    store.set(coverageStorageKey(ME), JSON.stringify({ relays: [A, C], slotIds: ['s1', 's2'] }));
    await ensureKeyPackageCoverage(input(harness(), { relays: [A] }));
    expect(record().relays).toEqual([A]);
  });

  it('publishes nothing and writes nothing when the lease is not held', async () => {
    const h = harness();
    const result = await ensureKeyPackageCoverage(input(h, { isLive: () => false }));
    expect(result.skipped).toBe(true);
    expect(h.calls).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('publishes nothing and writes nothing when the signal is already aborted', async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    await ensureKeyPackageCoverage(input(h, { signal: controller.signal }));
    expect(h.calls).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('writes no record when the lease is lost mid-run', async () => {
    let live = true;
    const h = harness();
    const publish: KeyPackageCoverageInput['publish'] = async (...args) => { const r = await h.publish(...args); live = false; return r; };
    await ensureKeyPackageCoverage(input(h, { publish, isLive: () => live }));
    expect(store.size).toBe(0);
  });

  it('keeps one record per account', async () => {
    await ensureKeyPackageCoverage(input(harness()));
    const otherSlots = [slot('o1', { pubkey: OTHER })];
    await ensureKeyPackageCoverage({ ...input(harness()), pubkey: OTHER, slots: otherSlots, relays: [C] });
    expect(record(ME)).toEqual({ relays: [A, B], slotIds: ['s1', 's2'] });
    expect(record(OTHER)).toEqual({ relays: [C], slotIds: ['o1'] });
  });

  it('treats a throwing publish as uncovered rather than failing the run', async () => {
    const publish = async () => { throw new Error('socket closed'); };
    const result = await ensureKeyPackageCoverage(input(harness(), { publish }));
    expect(result.uncovered).toEqual([A, B]);
  });

  it.each([
    ['a non-key-package kind (profile)', slot('p', { kind: 0 })],
    ['a foreign pubkey', slot('f', { pubkey: OTHER })],
  ])('rejects %s before publishing anything', async (_name, bad) => {
    const h = harness();
    await expect(ensureKeyPackageCoverage(input(h, { slots: [SLOTS[0], bad] }))).rejects.toThrow(/only own kind 30443/);
    expect(h.calls).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('survives a malformed record by republishing', async () => {
    store.set(coverageStorageKey(ME), '{not json');
    const h = harness();
    await ensureKeyPackageCoverage(input(h));
    expect(h.calls.length).toBeGreaterThan(0);
  });
});
