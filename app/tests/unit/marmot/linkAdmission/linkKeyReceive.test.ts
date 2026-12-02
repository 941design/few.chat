// @vitest-environment node
/**
 * link-key-receive over injected ports and a relay-shaped fake transport (S3; AC-RECV-1..4, AC-SEC-6, AC-SEC-7).
 *
 * The unwrap is REAL (`unwrapAndOpen` over hand-built NIP-59 wraps, tampered variants included); the link store, the seen
 * store, the transport and the acceptance core's entry are doubles so every decision is observable on a port. The
 * real-relay, real-core and real-client legs live in `linkKeyReceive.harness.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import type { NostrEvent } from '@941design/nostr-events/event';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { DAY_MS, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import type { AcceptRequestResult } from '@/src/lib/marmot/joinRequestHandler';
import { BACKFILL_PAGE_LIMIT, createLinkKeyReceive, MAX_CONCURRENT_LINK_CONNECTIONS, RETRY_BACKFILL_BASE_MS, ROTATION_INTERVAL_MS, type LinkKeyReceiveDeps } from '@/src/lib/marmot/linkAdmission/linkKeyReceive';
import type { LinkKeySeenStore } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { buildWrap, createFakeNets, wrapAround } from './helpers/linkKeyWraps';

const OWN = 'ab'.repeat(32);
const GROUP = 'group-1';
const NOW = 1_800_000_000_000;
const RELAY = 'wss://link.example';
const nonceOf = (n: number) => n.toString(16).padStart(32, '0');

interface TestLink { link: InviteLink; pubkey: string; secret: Uint8Array }
function newLink(n: number, over: Partial<InviteLink> = {}): TestLink {
  const secret = generateSecretKey();
  const link: InviteLink = {
    nonce: nonceOf(n), groupId: GROUP, ownerPubkey: OWN, createdAt: NOW - 1000, expiresAt: NOW + DAY_MS, usageCount: 0,
    expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: bytesToHex(secret), relays: [RELAY], makerPubkey: OWN, ...over,
  };
  return { link, pubkey: getPublicKey(secret), secret };
}

/** In-memory `LinkKeySeenStore` with the production contract (idempotent add, per-link documents). */
function memorySeen() {
  const docs = new Map<string, { expiresAt: number; ids: string[] }>();
  const key = (g: string, n: string) => `${g}/${n}`;
  const store: LinkKeySeenStore = {
    async load(g, n) { return [...(docs.get(key(g, n))?.ids ?? [])]; },
    async add(g, n, expiresAt, id) {
      const doc = docs.get(key(g, n)) ?? { expiresAt, ids: [] };
      if (!doc.ids.includes(id)) doc.ids.push(id);
      doc.expiresAt = expiresAt;
      docs.set(key(g, n), doc);
      return true;
    },
    async remove(g, n) { docs.delete(key(g, n)); },
    async pruneAll(now) { let removed = 0; for (const [k, d] of docs) if (now >= d.expiresAt + 2 * DAY_MS) { docs.delete(k); removed += 1; } return removed; },
  };
  return { store, docs };
}

type Accept = (input: Parameters<LinkKeyReceiveDeps['acceptance']['acceptViaLinkKey']>[0], linkPubkey: string) => Promise<AcceptRequestResult>;
const accepted = (): AcceptRequestResult => ({ outcome: 'accepted', request: {} as never, receivedVia: { kind: 'link-key' } });

function world(over: {
  cap?: number; maxConcurrent?: number; accept?: Accept; seen?: ReturnType<typeof memorySeen>; store?: NostrEvent[]; links?: Map<string, InviteLink>;
  relays?: Parameters<typeof createFakeNets>[0] extends infer O ? (O extends { relays?: infer R } ? R : never) : never;
  ignoreUntil?: ReadonlySet<string>;
  beforeRequest?: Parameters<typeof createFakeNets>[0] extends infer O ? (O extends { beforeRequest?: infer B } ? B : never) : never;
  /** Awaited inside every `links.get` (call index per nonce): lets a test interleave a concurrent change. */
  getHook?: (nonce: string, call: number) => Promise<void> | void;
} = {}) {
  const links = over.links ?? new Map<string, InviteLink>();
  const fake = createFakeNets({ cap: over.cap, store: over.store, relays: over.relays, ignoreUntil: over.ignoreUntil, beforeRequest: over.beforeRequest });
  const getCalls = new Map<string, number>();
  const seen = over.seen ?? memorySeen();
  const calls: Array<{ input: Parameters<Accept>[0]; linkPubkey: string }> = [];
  const decisions: Array<{ nonce: string; wrapId: string; decision: string }> = [];
  const errors: Error[] = [];
  const state = { allowed: true, admin: true, adminOf: undefined as ((groupId: string) => boolean) | undefined, now: NOW };
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const acceptance = { acceptViaLinkKey: vi.fn<Accept>(async (input, linkPubkey) => { calls.push({ input, linkPubkey }); return (over.accept ?? (async () => accepted()))(input, linkPubkey); }) };
  const receive = createLinkKeyReceive({
    ownerPubkey: OWN,
    acceptance,
    links: {
      get: async (n) => { const call = getCalls.get(n) ?? 0; getCalls.set(n, call + 1); await over.getHook?.(n, call); return links.get(n); },
      loadAll: async () => [...links.values()],
    },
    seen: seen.store,
    isActiveAdmin: (groupId) => (state.adminOf ? state.adminOf(groupId) : state.admin),
    allowed: () => state.allowed,
    createTransport: fake.createTransport,
    now: () => state.now,
    onError: (e) => errors.push(e as Error),
    onDecision: (d) => decisions.push(d),
    maxConcurrent: over.maxConcurrent,
    timers: { setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; }, clearTimeout: (h) => { (h as { cleared: boolean }).cleared = true; } },
  });
  const add = (t: TestLink) => { links.set(t.link.nonce, t.link); return t; };
  return { receive, links, fake, seen, calls, decisions, errors, state, timers, acceptance, add };
}

const settle = () => vi.waitFor(() => undefined, { timeout: 50 }).catch(() => undefined).then(() => new Promise<void>((r) => setTimeout(r, 15)));
const decisionOf = (w: ReturnType<typeof world>, wrapId: string) => w.decisions.filter((d) => d.wrapId === wrapId).map((d) => d.decision);

describe('start eligibility and the connection a start opens (AC-RECV-1, AC-RECV-2)', () => {
  it('opens ONE connection per started link: exactly the record relay set, the link-key signer, kind-1059 p-tagged to the link, since createdAt-2d', async () => {
    const w = world();
    const a = w.add(newLink(1, { relays: ['wss://one.example', 'wss://two.example'] }));
    expect(await w.receive.start({ nonce: a.link.nonce })).toBe('started');
    expect(w.fake.nets).toHaveLength(1);
    const net = w.fake.nets[0];
    expect(net.relays).toEqual(['wss://one.example', 'wss://two.example']);
    expect(await net.authSigner.getPublicKey()).toBe(a.pubkey);
    expect(net.subscriptions).toHaveLength(1);
    expect(net.subscriptions[0].relays).toEqual(['wss://one.example', 'wss://two.example']);
    const [filter] = net.subscriptions[0].filters;
    expect(filter).toMatchObject({ kinds: [1059], '#p': [a.pubkey], since: Math.floor((NOW - 1000) / 1000) - 2 * 86_400 });
    // the backfill reads the same window and the same relay set
    await settle();
    expect(net.requests[0][0]).toMatchObject({ kinds: [1059], '#p': [a.pubkey], since: filter.since, limit: BACKFILL_PAGE_LIMIT });
    expect(w.receive.activeNonces()).toEqual([a.link.nonce]);
  });

  it('two links never share a connection: two transports, each answering AUTH as its own key', async () => {
    const w = world();
    const a = w.add(newLink(1));
    const b = w.add(newLink(2));
    await w.receive.start({ nonce: a.link.nonce });
    await w.receive.start({ nonce: b.link.nonce });
    expect(w.fake.nets).toHaveLength(2);
    expect(w.fake.nets[0]).not.toBe(w.fake.nets[1]);
    expect(await Promise.all(w.fake.nets.map((n) => n.authSigner.getPublicKey()))).toEqual([a.pubkey, b.pubkey]);
    // each key's REQs name only that key
    for (const [i, key] of [a.pubkey, b.pubkey].entries()) {
      for (const f of [...w.fake.nets[i].subscriptions.flatMap((s) => s.filters), ...w.fake.nets[i].requests.flat()]) expect(f['#p']).toEqual([key]);
    }
  });

  it('a future createdAt does not move the window past now (a wrap is never missed)', async () => {
    const w = world();
    const a = w.add(newLink(1, { createdAt: NOW + 5 * DAY_MS, expiresAt: NOW + 6 * DAY_MS }));
    await w.receive.start({ nonce: a.link.nonce });
    expect(w.fake.nets[0].subscriptions[0].filters[0].since).toBe(Math.floor(NOW / 1000) - 2 * 86_400);
  });

  it.each([
    ['no record', () => undefined],
    ['an expired link', () => newLink(1, { expiresAt: NOW - 1 }).link],
    ['an expired-record stub', () => ({ ...newLink(1).link, privateKey: undefined, relays: undefined, expiredStub: true as const })],
    ['a keyless legacy record', () => ({ ...newLink(1).link, privateKey: undefined })],
    ['a record with no relays', () => newLink(1, { relays: [] }).link],
    ['another account\'s record', () => newLink(1, { ownerPubkey: 'cd'.repeat(32) }).link],
    ['a record with no owner', () => newLink(1, { ownerPubkey: undefined }).link],
  ])('refuses %s and opens nothing', async (_name, make) => {
    const w = world();
    const link = make();
    if (link) w.links.set(link.nonce, link);
    expect(await w.receive.start({ nonce: nonceOf(1) })).toBe('refused');
    expect(w.fake.nets).toHaveLength(0);
  });

  it('refuses a group this account is not an active admin of', async () => {
    const w = world();
    const a = w.add(newLink(1));
    w.state.admin = false;
    expect(await w.receive.start({ nonce: a.link.nonce })).toBe('refused');
    expect(w.fake.nets).toHaveLength(0);
  });

  it('is idempotent per nonce', async () => {
    const w = world();
    const a = w.add(newLink(1));
    expect(await w.receive.start({ nonce: a.link.nonce })).toBe('started');
    expect(await w.receive.start({ nonce: a.link.nonce })).toBe('already');
    expect(await Promise.all([w.receive.start({ nonce: a.link.nonce }), w.receive.start({ nonce: a.link.nonce })])).toEqual(['already', 'already']);
    expect(w.fake.nets).toHaveLength(1);
  });

  it('refuses without the lease and after dispose (lease-gated)', async () => {
    const w = world();
    const a = w.add(newLink(1));
    w.state.allowed = false;
    expect(await w.receive.start({ nonce: a.link.nonce })).toBe('refused');
    w.state.allowed = true;
    await w.receive.dispose();
    expect(await w.receive.start({ nonce: a.link.nonce })).toBe('refused');
    expect(w.fake.nets).toHaveLength(0);
  });
});

describe('the connection bound', () => {
  it('documents the default bound', () => {
    expect(MAX_CONCURRENT_LINK_CONNECTIONS).toBe(16);
  });

  it('starts beyond the bound wait in order and open when a connection closes', async () => {
    const w = world({ maxConcurrent: 2 });
    const links = [1, 2, 3, 4].map((n) => w.add(newLink(n)));
    const outcomes = [];
    for (const l of links) outcomes.push(await w.receive.start({ nonce: l.link.nonce }));
    expect(outcomes).toEqual(['started', 'started', 'queued', 'queued']);
    expect(w.fake.nets).toHaveLength(2);
    expect(await w.receive.start({ nonce: links[2].link.nonce })).toBe('queued');

    await w.receive.stop(links[0].link.nonce);
    await settle();
    expect(w.receive.activeNonces().sort()).toEqual([links[1].link.nonce, links[2].link.nonce].sort());
    expect(w.fake.nets).toHaveLength(3);
    expect(w.fake.nets[0].closed).toBe(true);

    // a queued nonce that is stopped never opens
    await w.receive.stop(links[3].link.nonce);
    await w.receive.stop(links[1].link.nonce);
    await settle();
    expect(w.receive.activeNonces()).toEqual([links[2].link.nonce]);
    expect(w.fake.nets).toHaveLength(3);
  });

  it('a queued key is never starved: the soonest-expiring waiter takes the next slot, and a backfill-only rotation serves queued keys (AC-RECV-1)', async () => {
    const w = world();
    const base = Math.floor(NOW / 1000) - 3600;
    const links = Array.from({ length: MAX_CONCURRENT_LINK_CONNECTIONS + 1 }, (_, i) => w.add(newLink(i + 1, { expiresAt: i === MAX_CONCURRENT_LINK_CONNECTIONS ? NOW + 3600_000 : NOW + DAY_MS + i })));
    const last = links[MAX_CONCURRENT_LINK_CONNECTIONS];
    const request = buildWrap({ linkPubkey: last.pubkey, nonce: last.link.nonce, createdAt: base });
    w.fake.store.push(request.wrap);
    for (const l of links) await w.receive.start({ nonce: l.link.nonce });
    expect(w.receive.activeNonces()).toHaveLength(MAX_CONCURRENT_LINK_CONNECTIONS);
    expect(w.receive.activeNonces()).not.toContain(last.link.nonce);
    expect(w.calls).toHaveLength(0);
    // the rotation timer fires: the queued key is backfilled through a short-lived pool, and its request is processed
    const tick = w.timers.find((t) => t.ms === ROTATION_INTERVAL_MS && !t.cleared);
    expect(tick).toBeDefined();
    tick!.fn();
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    expect(w.calls[0].input.eventId).toBe(request.rumorId);
    expect(w.calls[0].linkPubkey).toBe(last.pubkey);
    await vi.waitFor(() => expect(w.fake.nets[MAX_CONCURRENT_LINK_CONNECTIONS].closed).toBe(true));
    expect(w.receive.activeNonces()).toHaveLength(MAX_CONCURRENT_LINK_CONNECTIONS);
    // the rotation re-arms while a key still waits
    await vi.waitFor(() => expect(w.timers.filter((t) => t.ms === ROTATION_INTERVAL_MS && !t.cleared).length).toBeGreaterThan(0));
    // and it ordered the queue by expiry: freeing a slot opens the soonest-expiring waiter (the 17th)
    await w.receive.stop(links[0].link.nonce);
    await settle();
    expect(w.receive.activeNonces()).toContain(last.link.nonce);
    await w.receive.stopAll();
  });

  it('the waiting queue is ordered by expiresAt, not by arrival', async () => {
    const w = world({ maxConcurrent: 1 });
    const [a, late, soon] = [newLink(1), newLink(2, { expiresAt: NOW + DAY_MS }), newLink(3, { expiresAt: NOW + 3600_000 })].map((l) => w.add(l));
    for (const l of [a, late, soon]) await w.receive.start({ nonce: l.link.nonce });
    await w.receive.stop(a.link.nonce);
    await settle();
    expect(w.receive.activeNonces()).toEqual([soon.link.nonce]);
    await w.receive.stopAll();
  });

  it('dispose stops the rotation: the timer is cleared, nothing re-arms, a late tick opens no pool', async () => {
    const w = world({ maxConcurrent: 1 });
    const [a, b] = [w.add(newLink(1)), w.add(newLink(2))];
    await w.receive.start({ nonce: a.link.nonce });
    expect(await w.receive.start({ nonce: b.link.nonce })).toBe('queued');
    const tick = w.timers.find((t) => t.ms === ROTATION_INTERVAL_MS)!;
    await w.receive.dispose();
    expect(tick.cleared).toBe(true);
    const nets = w.fake.nets.length;
    tick.fn();
    await settle();
    expect(w.fake.nets).toHaveLength(nets);
    expect(w.timers.filter((t) => t.ms === ROTATION_INTERVAL_MS && !t.cleared)).toEqual([]);
  });

  it('stopAll closes every connection and unsubscribes the live subscriptions', async () => {
    const w = world();
    for (const n of [1, 2, 3]) await w.receive.start({ nonce: w.add(newLink(n)).link.nonce });
    await w.receive.stopAll();
    expect(w.fake.nets.every((n) => n.closed && n.unsubscribed === 1)).toBe(true);
    expect(w.receive.activeNonces()).toEqual([]);
  });
});

describe('one wrap: integrity, binding, hand-off (AC-SEC-6, AC-SEC-7, VQ AcceptRequestCore)', () => {
  async function started(n = 1) {
    const w = world();
    const a = w.add(newLink(n));
    await w.receive.start({ nonce: a.link.nonce });
    await settle();
    return { w, a, net: w.fake.nets[0] };
  }

  it('hands a valid request to acceptViaLinkKey with {eventId, requester, nonce, groupId, nickname} and the link pubkey', async () => {
    const { w, a, net } = await started();
    const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, requesterName: 'Rae' });
    net.emit(built.wrap);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    expect(w.calls[0]).toEqual({
      input: { eventId: built.rumorId, requester: built.requester, nonce: a.link.nonce, groupId: GROUP, nickname: 'Rae' },
      linkPubkey: a.pubkey,
    });
    expect(decisionOf(w, built.wrap.id)).toEqual(['accepted']);
  });

  it.each(['seal-signature', 'seal-pubkey', 'rumor-id'] as const)('rejects a wrap with a %s defect before any hand-off (AC-SEC-6)', async (tamper) => {
    const { w, a, net } = await started();
    const bad = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, tamper });
    const good = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
    net.emit(bad.wrap);
    net.emit(good.wrap);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    expect(w.calls[0].input.eventId).toBe(good.rumorId);
    expect(decisionOf(w, bad.wrap.id)).toEqual(['unwrap-failed']);
  });

  it('rejects a request whose nonce belongs to ANOTHER link than the key that decrypted it (AC-SEC-7)', async () => {
    const w = world();
    const a = w.add(newLink(1));
    const b = w.add(newLink(2));
    await w.receive.start({ nonce: a.link.nonce });
    await w.receive.start({ nonce: b.link.nonce });
    await settle();
    const [netA, netB] = w.fake.nets;
    // decrypted by B's key, but carries A's nonce
    const crossed = buildWrap({ linkPubkey: b.pubkey, nonce: a.link.nonce });
    netB.emit(crossed.wrap);
    await settle();
    expect(w.calls).toEqual([]);
    expect(decisionOf(w, crossed.wrap.id)).toEqual(['nonce-key-mismatch']);
    // the same shapes on the matching key ARE accepted (the guard is the binding, nothing else)
    const own = buildWrap({ linkPubkey: b.pubkey, nonce: b.link.nonce });
    const ownA = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
    netB.emit(own.wrap);
    netA.emit(ownA.wrap);
    await vi.waitFor(() => expect(w.calls.map((c) => c.input.nonce).sort()).toEqual([a.link.nonce, b.link.nonce].sort()));
  });

  it('rejects an unknown nonce and ignores a wrap p-tagged to another key', async () => {
    const { w, a, net } = await started();
    const unknown = buildWrap({ linkPubkey: a.pubkey, nonce: nonceOf(99) });
    const elsewhere = buildWrap({ linkPubkey: getPublicKey(generateSecretKey()), nonce: a.link.nonce });
    net.emit(unknown.wrap);
    net.emit(elsewhere.wrap);
    await settle();
    expect(w.calls).toEqual([]);
    expect(decisionOf(w, unknown.wrap.id)).toEqual(['nonce-key-mismatch']);
    expect(decisionOf(w, elsewhere.wrap.id)).toEqual([]);
  });

  it('drops a non-join-request rumor and a malformed request, both remembered, neither handed off', async () => {
    const { w, a, net } = await started();
    const chat = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, kind: 14 });
    const bad = wrapAround(buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce }).wrap, a.pubkey, Math.floor(NOW / 1000));
    net.emit(chat.wrap);
    net.emit(bad);
    await settle();
    expect(w.calls).toEqual([]);
    expect(decisionOf(w, chat.wrap.id)).toEqual(['not-a-join-request']);
    expect(decisionOf(w, bad.id)).toEqual(['unwrap-failed']);
    expect(w.seen.docs.get(`${GROUP}/${a.link.nonce}`)?.ids).toEqual(expect.arrayContaining([chat.wrap.id, bad.id]));
  });

  it('stops listening when the record is gone, expired or the account is no longer an admin, and hands nothing off', async () => {
    for (const change of ['removed', 'expired', 'demoted'] as const) {
      const { w, a, net } = await started();
      if (change === 'removed') w.links.delete(a.link.nonce);
      if (change === 'expired') w.state.now = NOW + 2 * DAY_MS;
      if (change === 'demoted') w.state.admin = false;
      const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
      net.emit(built.wrap);
      await vi.waitFor(() => expect(net.closed).toBe(true));
      expect(w.calls).toEqual([]);
      expect(decisionOf(w, built.wrap.id)).toEqual(['link-gone']);
      expect(w.receive.activeNonces()).toEqual([]);
    }
  });

  it('once the lease is lost a wrap is neither processed nor remembered and every connection closes', async () => {
    const { w, a, net } = await started();
    w.state.allowed = false;
    const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
    net.emit(built.wrap);
    await vi.waitFor(() => expect(net.closed).toBe(true));
    expect(w.calls).toEqual([]);
    expect(w.seen.docs.size).toBe(0);
    expect(decisionOf(w, built.wrap.id)).toEqual(['not-allowed']);
  });
});

describe('seen-set (AC-RECV-4)', () => {
  it('a wrap delivered twice reaches the core once', async () => {
    const w = world();
    const a = w.add(newLink(1));
    await w.receive.start({ nonce: a.link.nonce });
    const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
    w.fake.nets[0].emit(built.wrap);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    w.fake.nets[0].emit(built.wrap);
    await settle();
    expect(w.calls).toHaveLength(1);
    expect(decisionOf(w, built.wrap.id)).toEqual(['accepted', 'seen']);
  });

  it('survives a reload: a new instance over the same store skips what the old one processed; a fresh store would not', async () => {
    const seen = memorySeen();
    const first = world({ seen });
    const a = first.add(newLink(1));
    const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: Math.floor(NOW / 1000) });
    first.fake.store.push(request.wrap);
    await first.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(first.calls).toHaveLength(1));
    await first.receive.stopAll();

    const reloaded = world({ seen, links: first.links, store: first.fake.store });
    await reloaded.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(decisionOf(reloaded, request.wrap.id).length).toBeGreaterThan(0));
    await settle();
    expect(reloaded.calls).toEqual([]);
    expect(new Set(decisionOf(reloaded, request.wrap.id))).toEqual(new Set(['seen']));

    const fresh = world({ links: first.links, store: first.fake.store });
    await fresh.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(fresh.calls).toHaveLength(1));
  });

  it('a transient outcome (full list) or a thrown hand-off is NOT remembered, so a later delivery retries; a terminal rejection is remembered', async () => {
    const outcomes: Array<AcceptRequestResult | Error> = [
      { outcome: 'rejected', reason: 'full' }, new Error('storage'), { outcome: 'rejected', reason: 'tombstoned' }, accepted(),
    ];
    const w = world({ accept: async () => { const next = outcomes.shift()!; if (next instanceof Error) throw next; return next; } });
    const a = w.add(newLink(1));
    await w.receive.start({ nonce: a.link.nonce });
    const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
    for (let i = 1; i <= 4; i += 1) {
      w.fake.nets[0].emit(built.wrap);
      await vi.waitFor(() => expect(w.calls.length).toBeGreaterThanOrEqual(Math.min(i, 3)));
      await settle();
    }
    // full -> retried, throw -> retried, tombstoned -> remembered: the fourth delivery never reaches the core
    expect(w.calls).toHaveLength(3);
    expect(decisionOf(w, built.wrap.id)).toEqual(['core-rejected:full', 'error', 'core-rejected:tombstoned', 'seen']);
    // the reported error carries a reason, never the payload or the key
    expect(w.errors).toHaveLength(1);
    expect(JSON.stringify([w.errors[0].message, w.errors[0]])).not.toContain(a.link.privateKey as string);
  });

  it('a transient outcome (full list) or a thrown hand-off on a LIVE connection schedules a re-backfill that retries the wrap', async () => {
    const outcomes: Array<AcceptRequestResult | Error> = [{ outcome: 'rejected', reason: 'full' }, new Error('storage'), accepted()];
    const w = world({ accept: async () => { const next = outcomes.shift()!; if (next instanceof Error) throw next; return next; } });
    const a = w.add(newLink(1));
    const base = Math.floor(NOW / 1000) - 3600;
    const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base });
    w.fake.store.push(built.wrap);
    await w.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await settle();
    // first outcome was `full`: not remembered, a retry is armed
    expect(decisionOf(w, built.wrap.id)).toContain('core-rejected:full');
    const retry1 = w.timers.find((t) => t.ms === RETRY_BACKFILL_BASE_MS && !t.cleared);
    expect(retry1).toBeDefined();
    retry1!.fn();
    await vi.waitFor(() => expect(w.calls).toHaveLength(2));
    await settle();
    // the hand-off threw: the next retry (doubled delay) is armed
    const retry2 = w.timers.find((t) => t.ms === 2 * RETRY_BACKFILL_BASE_MS && !t.cleared);
    expect(retry2).toBeDefined();
    retry2!.fn();
    await vi.waitFor(() => expect(w.calls).toHaveLength(3));
    await settle();
    expect(decisionOf(w, built.wrap.id).at(-1)).toBe('accepted');
    // accepted: remembered, nothing more is armed
    expect(w.timers.filter((t) => t.ms === 4 * RETRY_BACKFILL_BASE_MS && !t.cleared)).toEqual([]);
  });

  it('stopping the key clears a pending retry', async () => {
    const w = world({ accept: async () => ({ outcome: 'rejected', reason: 'full' }) });
    const a = w.add(newLink(1));
    await w.receive.start({ nonce: a.link.nonce });
    w.fake.nets[0].emit(buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce }).wrap);
    await vi.waitFor(() => expect(w.timers.some((t) => t.ms === RETRY_BACKFILL_BASE_MS)).toBe(true));
    await w.receive.stop(a.link.nonce);
    expect(w.timers.filter((t) => t.ms === RETRY_BACKFILL_BASE_MS).every((t) => t.cleared)).toBe(true);
  });

  it('property: any delivery order with repeats hands each distinct request over exactly once', async () => {
    const w0 = world();
    const probe = w0.add(newLink(1));
    const pool = Array.from({ length: 6 }, () => buildWrap({ linkPubkey: probe.pubkey, nonce: probe.link.nonce }));
    await fc.assert(fc.asyncProperty(fc.array(fc.nat(pool.length - 1), { minLength: 1, maxLength: 24 }), async (order) => {
      const w = world({ links: new Map([[probe.link.nonce, probe.link]]) });
      await w.receive.start({ nonce: probe.link.nonce });
      for (const i of order) w.fake.nets[0].emit(pool[i].wrap);
      const distinct = [...new Set(order)];
      await vi.waitFor(() => expect(w.calls.length).toBe(distinct.length));
      await settle();
      expect(w.calls.map((c) => c.input.eventId).sort()).toEqual(distinct.map((i) => pool[i].rumorId).sort());
      await w.receive.stopAll();
    }), { numRuns: 20 });
  }, 60_000);
});

describe('backfill (AC-RECV-3)', () => {
  const junk = (pubkey: string, createdAt: number): NostrEvent => {
    // A wrap that matches the filter but is not decryptable: cheap filler for the pagination.
    const sealLike = { id: '', pubkey: 'aa'.repeat(32), created_at: 0, kind: 13, tags: [], content: 'x', sig: '' } as NostrEvent;
    return wrapAround(sealLike, pubkey, createdAt);
  };

  it.each([[500, 520], [100, 330], [37, 140]])('with a relay capped at %i per query and %i wraps, the OLDEST request still reaches the core', async (cap, total) => {
    const w = world({ cap });
    const a = w.add(newLink(1, { createdAt: NOW - DAY_MS }));
    const base = Math.floor(NOW / 1000) - 3600;
    const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base - total });
    w.fake.store.push(request.wrap);
    for (let i = 1; i < total; i += 1) w.fake.store.push(junk(a.pubkey, base - total + i));
    await w.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(w.calls).toHaveLength(1), { timeout: 20_000 });
    expect(w.calls[0].input.eventId).toBe(request.rumorId);
    // the paging yields a macrotask between pages: let the closing page (the boundary re-ask) be requested
    await settle();
    // pages walk backwards: each `until` is the oldest created_at of the page before, `since` never moves
    const requests = w.fake.nets[0].requests.map((r) => r[0]);
    expect(requests.length).toBeGreaterThan(Math.ceil(total / Math.min(cap, BACKFILL_PAGE_LIMIT)) - 1);
    expect(requests[0].until).toBeUndefined();
    const untils = requests.slice(1).map((r) => r.until as number);
    expect([...untils].sort((x, y) => y - x)).toEqual(untils);
    expect(untils.at(-1)).toBeLessThanOrEqual(base - total + 1);
    expect(new Set(requests.map((r) => r.since)).size).toBe(1);
  }, 60_000);

  it('a full page of one created_at does not end the backfill: 500 equal-timestamp junk wraps above one older request', async () => {
    const w = world({ cap: 500 });
    const a = w.add(newLink(1, { createdAt: NOW - DAY_MS }));
    const base = Math.floor(NOW / 1000) - 3600;
    const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base - 50 });
    w.fake.store.push(request.wrap);
    for (let i = 0; i < BACKFILL_PAGE_LIMIT; i += 1) w.fake.store.push(junk(a.pubkey, base));
    await w.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(w.calls).toHaveLength(1), { timeout: 20_000 });
    expect(w.calls[0].input.eventId).toBe(request.rumorId);
  }, 60_000);

  it('a page that repeats only the boundary event steps below its second, and the empty page after it ends the walk (three requests, never more)', async () => {
    const w = world({ cap: 500 });
    const a = w.add(newLink(1, { createdAt: NOW - DAY_MS }));
    const base = Math.floor(NOW / 1000) - 3600;
    for (let i = 0; i < 12; i += 1) w.fake.store.push(junk(a.pubkey, base - i));
    await w.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(w.decisions.length).toBe(12));
    await settle();
    // page 1 holds all 12; page 2 (until = oldest, inclusive) repeats only the boundary event: nothing new, so the walk
    // steps below that second; page 3 is empty: the end
    expect(w.fake.nets[0].requests).toHaveLength(3);
    expect(w.fake.nets[0].requests.map((r) => r[0].until)).toEqual([undefined, base - 11, base - 12]);
  });

  describe('per relay', () => {
    const RA = 'wss://a.example';
    const RB = 'wss://b.example';

    it('pages EACH relay on its own until: an older genuine request in the middle of the denser relay\'s range still produces a row', async () => {
      const base = Math.floor(NOW / 1000) - 3600;
      const a = newLink(1, { createdAt: NOW - DAY_MS, relays: [RA, RB] });
      // relay A: 1,300 wraps over [base-1299, base], the genuine request in its middle; relay B: a few OLD ones.
      const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base - 650 });
      const storeA: NostrEvent[] = [request.wrap];
      for (let i = 0; i < 1300; i += 1) if (i !== 650) storeA.push(junk(a.pubkey, base - i));
      const storeB = [3, 2, 1].map((i) => junk(a.pubkey, base - 1500 - i));
      const w = world({ relays: { [RA]: { store: storeA }, [RB]: { store: storeB } } });
      w.add(a);
      await w.receive.start({ nonce: a.link.nonce });
      await vi.waitFor(() => expect(w.calls).toHaveLength(1), { timeout: 20_000 });
      expect(w.calls[0].input.eventId).toBe(request.rumorId);
      await settle();
      // every request names exactly ONE relay, and each relay walked backwards on its own until
      const net = w.fake.nets[0];
      expect(net.requestRelays.every((r) => r.length === 1)).toBe(true);
      const untilsOf = (relay: string) => net.requests.filter((_, i) => net.requestRelays[i][0] === relay).map((r) => r[0].until);
      expect(untilsOf(RA).length).toBeGreaterThanOrEqual(3);
      expect(untilsOf(RB).length).toBeGreaterThanOrEqual(2);
      expect(untilsOf(RA)[0]).toBeUndefined();
      expect(untilsOf(RB)[0]).toBeUndefined();
    }, 60_000);

    it('one old junk wrap on B plus 500 fresh junk wraps on A does not end the backfill early', async () => {
      const base = Math.floor(NOW / 1000) - 3600;
      const a = newLink(1, { createdAt: NOW - DAY_MS, relays: [RA, RB] });
      const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base - 700 });
      const storeA: NostrEvent[] = [request.wrap];
      for (let i = 0; i < 500; i += 1) storeA.push(junk(a.pubkey, base - i));
      const storeB = [junk(a.pubkey, base - 2000)];
      const w = world({ relays: { [RA]: { store: storeA }, [RB]: { store: storeB } } });
      w.add(a);
      await w.receive.start({ nonce: a.link.nonce });
      await vi.waitFor(() => expect(w.calls).toHaveLength(1), { timeout: 20_000 });
      expect(w.calls[0].input.eventId).toBe(request.rumorId);
    }, 60_000);

    it('an event both relays hold is processed once', async () => {
      const base = Math.floor(NOW / 1000) - 3600;
      const a = newLink(1, { createdAt: NOW - DAY_MS, relays: [RA, RB] });
      const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base });
      const w = world({ relays: { [RA]: { store: [request.wrap] }, [RB]: { store: [request.wrap] } } });
      w.add(a);
      await w.receive.start({ nonce: a.link.nonce });
      await vi.waitFor(() => expect(w.calls).toHaveLength(1));
      await settle();
      expect(w.calls).toHaveLength(1);
    });
  });

  it('does not infer the relay cap from the page size: cap 100 with 100 junk wraps at ONE timestamp above an older request still reaches the request', async () => {
    const w = world({ cap: 100 });
    const a = w.add(newLink(1, { createdAt: NOW - DAY_MS }));
    const base = Math.floor(NOW / 1000) - 3600;
    const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base - 30 });
    w.fake.store.push(request.wrap);
    for (let i = 0; i < 100; i += 1) w.fake.store.push(junk(a.pubkey, base));
    await w.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(w.calls).toHaveLength(1), { timeout: 20_000 });
    expect(w.calls[0].input.eventId).toBe(request.rumorId);
  }, 60_000);

  it('a relay that ignores until ends the walk (the page repeats, until stops decreasing) instead of asking until the page bound', async () => {
    const RA = 'wss://a.example';
    const base = Math.floor(NOW / 1000) - 3600;
    const a = newLink(1, { createdAt: NOW - DAY_MS, relays: [RA] });
    const store = Array.from({ length: 8 }, (_, i) => junk(a.pubkey, base - i));
    const w = world({ relays: { [RA]: { store } }, ignoreUntil: new Set([RA]) });
    w.add(a);
    await w.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(w.decisions.length).toBe(8));
    await settle();
    await settle();
    expect(w.fake.nets[0].requests.length).toBeLessThanOrEqual(3);
  });

  it('a timed-out or silent page is reported as a reason code and the live key re-backfills later (doubling delay, cleared with the key)', async () => {
    const w = world();
    const a = w.add(newLink(1));
    const base = Math.floor(NOW / 1000) - 3600;
    const request = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce, createdAt: base });
    w.fake.behaviour.timedOut = true;
    await w.receive.start({ nonce: a.link.nonce });
    await settle();
    expect((w.errors.find((e) => /backfill incomplete/.test(e.message)) as { code?: string } | undefined)?.code).toBe('timed-out');
    const first = w.timers.find((t) => t.ms === RETRY_BACKFILL_BASE_MS && !t.cleared);
    expect(first).toBeDefined();
    // the relay answers on the next read: the re-backfill delivers the request that the first read missed
    w.fake.behaviour.timedOut = false;
    w.fake.store.push(request.wrap);
    first!.fn();
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await settle();
    // that read was complete: nothing re-armed
    expect(w.timers.filter((t) => t.ms >= RETRY_BACKFILL_BASE_MS && t.ms <= 15 * 60_000 && !t.cleared && t !== first && t.ms !== a.link.expiresAt - NOW)).toEqual([]);
    // a silent relay is its own code, and the retry delay doubles
    w.fake.behaviour.silentRelays = [RELAY];
    w.fake.store.length = 0;
    await w.receive.stop(a.link.nonce);
    await w.receive.start({ nonce: a.link.nonce });
    await settle();
    expect(w.errors.some((e) => /backfill incomplete/.test(e.message) && (e as { code?: string }).code === 'silent-relay')).toBe(true);
    const second = w.timers.filter((t) => t.ms === RETRY_BACKFILL_BASE_MS && !t.cleared).at(-1)!;
    second.fn();
    await settle();
    expect(w.timers.some((t) => t.ms === 2 * RETRY_BACKFILL_BASE_MS && !t.cleared)).toBe(true);
    await w.receive.stopAll();
    expect(w.timers.find((t) => t.ms === 2 * RETRY_BACKFILL_BASE_MS)!.cleared).toBe(true);
  });

  it('a failing request is reported (reason code only) and does not stop the live subscription', async () => {
    const w = world();
    const a = w.add(newLink(1));
    await w.receive.start({ nonce: a.link.nonce });
    const net = w.fake.nets[0];
    net.fail(Object.assign(new Error('relay said no'), { code: 'auth-failed' }));
    await settle();
    expect(w.errors.some((e) => /subscription/.test(e.message) && (e as { code?: string }).code === 'auth-failed')).toBe(true);
    const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
    net.emit(built.wrap);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
  });

  it('stopping a link ends its backfill (no further page is requested)', async () => {
    // Deterministic: the second page is held in flight on a promise, the link is stopped meanwhile, then the page is released.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const w = world({ cap: 5, beforeRequest: (_net, index) => (index === 1 ? held : undefined) });
    const a = w.add(newLink(1, { createdAt: NOW - DAY_MS }));
    const base = Math.floor(NOW / 1000) - 3600;
    // Each junk wrap is built with real NIP-44 + signing (~3 ms), so the cost scales with this count, not with the pages the
    // test requests: 40 wraps at cap 5 leave 8 pages, far more than the 2 the test lets through.
    for (let i = 0; i < 40; i += 1) w.fake.store.push(junk(a.pubkey, base - i));
    const started = w.receive.start({ nonce: a.link.nonce });
    await vi.waitFor(() => expect(w.fake.nets[0]?.requests).toHaveLength(2));
    const stopped = w.receive.stop(a.link.nonce);
    release();
    await Promise.all([started, stopped]);
    // many pages remain (40 events, cap 5); none beyond the in-flight one is requested once the link is stopped
    expect(w.fake.nets[0].requests).toHaveLength(2);
  });
});

describe('expiry', () => {
  it('stops listening at the link\'s expiry (a timer armed per key, cleared with the key)', async () => {
    const w = world();
    const a = w.add(newLink(1));
    await w.receive.start({ nonce: a.link.nonce });
    expect(w.timers).toHaveLength(1);
    expect(w.timers[0].ms).toBe(a.link.expiresAt - NOW);
    w.state.now = a.link.expiresAt;
    w.timers[0].fn();
    await vi.waitFor(() => expect(w.fake.nets[0].closed).toBe(true));
    expect(w.receive.activeNonces()).toEqual([]);
  });

  it('a stopped key clears its timer', async () => {
    const w = world();
    const a = w.add(newLink(1));
    await w.receive.start({ nonce: a.link.nonce });
    await w.receive.stop(a.link.nonce);
    expect(w.timers[0].cleared).toBe(true);
  });
});

describe('the service hooks', () => {
  it('added starts the key; removed stops it and drops its seen-set', async () => {
    const w = world();
    const a = w.add(newLink(1));
    await w.receive.hooks.onLinksChanged({ groupId: GROUP, nonce: a.link.nonce, change: 'added' });
    expect(w.receive.activeNonces()).toEqual([a.link.nonce]);
    const built = buildWrap({ linkPubkey: a.pubkey, nonce: a.link.nonce });
    w.fake.nets[0].emit(built.wrap);
    await vi.waitFor(() => expect(w.seen.docs.has(`${GROUP}/${a.link.nonce}`)).toBe(true));
    w.links.delete(a.link.nonce);
    await w.receive.hooks.onLinksChanged({ groupId: GROUP, nonce: a.link.nonce, change: 'removed' });
    expect(w.receive.activeNonces()).toEqual([]);
    expect(w.fake.nets[0].closed).toBe(true);
    expect(w.seen.docs.has(`${GROUP}/${a.link.nonce}`)).toBe(false);
  });

  it('own demotion stops the group\'s keys only; a later promotion starts the held keys again', async () => {
    const w = world();
    const a = w.add(newLink(1));
    const other = w.add(newLink(2, { groupId: 'group-2' }));
    await w.receive.startAll();
    expect(w.receive.activeNonces().sort()).toEqual([a.link.nonce, other.link.nonce].sort());
    await w.receive.hooks.onOwnDemotion(GROUP);
    expect(w.receive.activeNonces()).toEqual([other.link.nonce]);
    await w.receive.hooks.onAdminsChanged({ groupId: GROUP, previous: ['cd'.repeat(32)], current: ['cd'.repeat(32)] });
    expect(w.receive.activeNonces()).toEqual([other.link.nonce]);
    await w.receive.hooks.onAdminsChanged({ groupId: GROUP, previous: ['cd'.repeat(32)], current: ['cd'.repeat(32), OWN] });
    expect(w.receive.activeNonces().sort()).toEqual([a.link.nonce, other.link.nonce].sort());
  });

  it('session start prunes the seen-sets and starts every live keyed link of THIS account, nothing else', async () => {
    const w = world();
    const live = w.add(newLink(1));
    w.add(newLink(2, { expiresAt: NOW - 1 }));
    w.add(newLink(3, { ownerPubkey: 'cd'.repeat(32) }));
    w.add(newLink(4, { privateKey: undefined }));
    w.links.set(nonceOf(5), { ...newLink(5).link, privateKey: undefined, relays: undefined, expiredStub: true });
    await w.seen.store.add(GROUP, nonceOf(9), NOW - 3 * DAY_MS, 'old-wrap');
    await w.receive.hooks.onSessionStart({ groupIds: [GROUP] });
    expect(w.receive.activeNonces()).toEqual([live.link.nonce]);
    expect(w.seen.docs.has(`${GROUP}/${nonceOf(9)}`)).toBe(false);
  });

  it('the service prune hook drops the expired seen-sets of a long-lived session', async () => {
    const w = world();
    await w.seen.store.add(GROUP, nonceOf(9), NOW - 3 * DAY_MS, 'old-wrap');
    await w.seen.store.add(GROUP, nonceOf(8), NOW + DAY_MS, 'live-wrap');
    await w.receive.hooks.onPrune();
    expect(w.seen.docs.has(`${GROUP}/${nonceOf(9)}`)).toBe(false);
    expect(w.seen.docs.has(`${GROUP}/${nonceOf(8)}`)).toBe(true);
    w.state.allowed = false;
    await w.seen.store.add(GROUP, nonceOf(7), NOW - 3 * DAY_MS, 'old-2');
    await w.receive.hooks.onPrune();
    expect(w.seen.docs.has(`${GROUP}/${nonceOf(7)}`)).toBe(true);
  });

  it('own demotion also ends the group\'s QUEUED keys: a freed slot never opens one of them, and no rotation serves them', async () => {
    const w = world({ maxConcurrent: 1 });
    const a = w.add(newLink(1, { groupId: 'g1' }));
    const queuedSame = w.add(newLink(2, { groupId: 'g1', expiresAt: NOW + 3600_000 }));
    const queuedOther = w.add(newLink(3, { groupId: 'g2' }));
    await w.receive.start({ nonce: a.link.nonce });
    expect(await w.receive.start({ nonce: queuedSame.link.nonce })).toBe('queued');
    expect(await w.receive.start({ nonce: queuedOther.link.nonce })).toBe('queued');
    await w.receive.hooks.onOwnDemotion('g1');
    await settle();
    // the group's running key closed, its queued key did NOT take the slot; the other group's queued key did
    expect(w.receive.activeNonces()).toEqual([queuedOther.link.nonce]);
    expect(w.fake.nets).toHaveLength(2);
  });

  it('a demoted group\'s queued key is not served by a later rotation tick', async () => {
    const w = world({ maxConcurrent: 1 });
    const a = w.add(newLink(1, { groupId: 'g1' }));
    const queued = w.add(newLink(2, { groupId: 'g1' }));
    await w.receive.start({ nonce: a.link.nonce });
    await w.receive.start({ nonce: queued.link.nonce });
    const tick = w.timers.find((t) => t.ms === ROTATION_INTERVAL_MS && !t.cleared)!;
    await w.receive.stopGroup('g1');
    const nets = w.fake.nets.length;
    tick.fn();
    await settle();
    expect(w.fake.nets).toHaveLength(nets);
  });

  it('a start that is refused on the fresh read (demoted while it opened) frees its slot for the key queued behind it', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const w = world({
      maxConcurrent: 1,
      // the SECOND read of key 1 (after the rotation end) is held until the test lets it go
      getHook: async (nonce, call) => { if (nonce === nonceOf(1) && call === 1) await gate; },
    });
    const first = w.add(newLink(1, { groupId: 'g1' }));
    const second = w.add(newLink(2, { groupId: 'g2' }));
    const starting = w.receive.start({ nonce: first.link.nonce });
    await settle();
    // the first key holds the only slot while it is opening: the second queues behind it
    expect(await w.receive.start({ nonce: second.link.nonce })).toBe('queued');
    // the account is demoted from g1 before the first start decides
    w.state.adminOf = (groupId) => groupId !== 'g1';
    release!();
    expect(await starting).toBe('refused');
    await vi.waitFor(() => expect(w.receive.activeNonces()).toEqual([second.link.nonce]));
    expect(w.fake.nets).toHaveLength(1);
  });

  it('after dispose nothing starts', async () => {
    const w = world();
    w.add(newLink(1));
    await w.receive.dispose();
    await w.receive.hooks.onSessionStart({ groupIds: [] });
    expect(w.fake.nets).toHaveLength(0);
  });
});
