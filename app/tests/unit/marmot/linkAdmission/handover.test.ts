// @vitest-environment node
/**
 * handover.ts (S5, AC-HAND-1, AC-HAND-6, AC-RECV-8): the content of a handover, its split under MAX_ADMIN_MESSAGE_BYTES,
 * and its best-effort delivery. Pure ports; the production wiring and the receiver's merge are pinned in
 * `handover.session.test.ts` through the real composition root.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { DAY_MS, EXPIRED_STUB_RETENTION_MS, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import {
  MAX_ADMIN_MESSAGE_BYTES,
  adminMessageByteLength,
  type LinkHandoverMessage,
  type WireLinkRecord,
  type WireLinkStub,
  type WireTombstone,
} from '@/src/lib/marmot/linkAdmission/adminChannel';
import { createHandoverBuilder, createHandoverSender, packHandover } from '@/src/lib/marmot/linkAdmission/handover';
import type { Tombstone } from '@/src/lib/marmot/linkAdmission/tombstoneStore';
import { createFakeAdminNetwork } from './helpers/fakeAdminChannel';

const OWN = 'aa'.repeat(32);
const PEER = 'bb'.repeat(32);
const OTHER_ACCOUNT = 'cc'.repeat(32);
const REQUESTER = 'dd'.repeat(32);
const GROUP = 'group-1';
const NOW = 1_800_000_000_000;
const KEY = 'e1'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');

function link(n: number, over: Partial<InviteLink> = {}): InviteLink {
  return {
    nonce: nonce(n), groupId: GROUP, ownerPubkey: OWN, createdAt: NOW - 1000, expiresAt: NOW - 1000 + DAY_MS, usageCount: 3, expiryNotified: false,
    expiryAcknowledged: false, muted: true, label: 'private label', privateKey: KEY, relays: ['wss://relay.example'], makerPubkey: OWN, ...over,
  };
}
const stub = (n: number, over: Partial<InviteLink> = {}): InviteLink => ({ ...link(n, over), privateKey: undefined, relays: undefined, expiredStub: true, expiresAt: NOW - DAY_MS, ...over });
const tomb = (kind: Tombstone['kind'], n: number, requester?: string, expiresAt = NOW + DAY_MS): Tombstone => ({ kind, groupId: GROUP, nonce: nonce(n), ...(requester ? { requester } : {}), expiresAt });

function builderOf(records: InviteLink[], tombstones: Tombstone[], settled: (g: string, n: string, r: string) => boolean = () => true) {
  return createHandoverBuilder({
    ownPubkey: OWN,
    links: { loadGroup: async (groupId) => records.filter((r) => r.groupId === groupId) },
    tombstones: { listForHandover: async () => tombstones },
    isSettledApproval: settled,
    now: () => NOW,
  });
}

const merged = (messages: LinkHandoverMessage[]) => ({
  links: messages.flatMap((m) => m.links), stubs: messages.flatMap((m) => m.stubs), tombstones: messages.flatMap((m) => m.tombstones),
});

describe('the content of a handover (AC-HAND-1)', () => {
  it('carries the own live links (wire form, local fields dropped), stubs, and deletion/denial/approval tombstones with their expiresAt', async () => {
    const built = await builderOf(
      [link(1), stub(2, { makerPubkey: PEER })],
      [tomb('deleted', 3, undefined, NOW + 5), tomb('denied', 4, REQUESTER, NOW + 6), tomb('approved', 5, REQUESTER, NOW + 7)],
    ).build(GROUP);
    const { links, stubs, tombstones } = merged(built.messages);
    expect(links).toEqual([{ nonce: nonce(1), createdAt: NOW - 1000, expiresAt: NOW - 1000 + DAY_MS, makerPubkey: OWN, privateKey: KEY, relays: ['wss://relay.example'] }]);
    for (const local of ['usageCount', 'label', 'muted', 'expiryNotified', 'expiryAcknowledged', 'ownerPubkey']) expect(links[0]).not.toHaveProperty(local);
    expect(stubs).toEqual([{ nonce: nonce(2), createdAt: NOW - 1000, expiresAt: NOW - DAY_MS, makerPubkey: PEER }]);
    expect(stubs[0]).not.toHaveProperty('privateKey');
    expect(tombstones).toEqual([
      { kind: 'deleted', nonce: nonce(3), expiresAt: NOW + 5 },
      { kind: 'denied', nonce: nonce(4), requester: REQUESTER, expiresAt: NOW + 6 },
      { kind: 'approved', nonce: nonce(5), requester: REQUESTER, expiresAt: NOW + 7 },
    ]);
    expect(built.counts).toEqual({ links: 1, stubs: 1, tombstones: 3 });
  });

  it('hands over NO expired link as a record (AC-RECV-8): an expired record that was not converted yet travels as a stub without its key', async () => {
    const expired = link(1, { createdAt: NOW - 2 * DAY_MS, expiresAt: NOW - DAY_MS });
    const built = await builderOf([expired, link(2)], []).build(GROUP);
    const { links, stubs } = merged(built.messages);
    expect(links.map((l) => l.nonce)).toEqual([nonce(2)]);
    expect(stubs).toEqual([{ nonce: nonce(1), createdAt: NOW - 2 * DAY_MS, expiresAt: NOW - DAY_MS, makerPubkey: OWN }]);
    expect(JSON.stringify(stubs)).not.toContain(KEY);
  });

  it('never carries a pending request, a requester name or any row: only links, stubs and tombstones (AC-RECV-8)', async () => {
    const built = await builderOf([link(1)], [tomb('denied', 2, REQUESTER)]).build(GROUP);
    for (const message of built.messages) expect(Object.keys(message).sort()).toEqual(['groupId', 'links', 'stubs', 'tombstones', 'type']);
  });

  it('skips a stub that lapsed (expiresAt + retention passed), keeps one inside the window', async () => {
    const built = await builderOf([
      stub(1, { expiresAt: NOW - EXPIRED_STUB_RETENTION_MS - 1 }),
      stub(2, { expiresAt: NOW - EXPIRED_STUB_RETENTION_MS + 1 }),
    ], []).build(GROUP);
    expect(merged(built.messages).stubs.map((s) => s.nonce)).toEqual([nonce(2)]);
  });

  it('reads only the own account scope of the shared link store: another local account\'s record and a record of another group never leave', async () => {
    const built = await builderOf([
      link(1), link(2, { ownerPubkey: OTHER_ACCOUNT }), link(3, { groupId: 'group-2' }), stub(4, { ownerPubkey: OTHER_ACCOUNT }), link(5, { ownerPubkey: undefined }),
    ], []).build(GROUP);
    const { links, stubs } = merged(built.messages);
    expect(links.map((l) => l.nonce)).toEqual([nonce(1)]);
    expect(stubs).toEqual([]);
    expect(JSON.stringify(built.messages)).not.toContain(OTHER_ACCOUNT);
  });

  it('skips a legacy keyless live record and a live record without relays (a receiver could not unwrap requests for it)', async () => {
    const built = await builderOf([link(1, { privateKey: undefined, relays: undefined }), link(2, { relays: [] }), link(3)], []).build(GROUP);
    expect(merged(built.messages).links.map((l) => l.nonce)).toEqual([nonce(3)]);
  });

  it('maps a co-admin\'s replicated record back to the ORIGINAL maker, not to the co-admin', async () => {
    const built = await builderOf([link(1, { makerPubkey: PEER })], []).build(GROUP);
    expect(merged(built.messages).links[0].makerPubkey).toBe(PEER);
  });

  it('includes an approval tombstone ONLY when the session reports it settled (N-S4); denials and deletions are unconditional', async () => {
    const asked: string[] = [];
    const built = await builderOf(
      [],
      [tomb('approved', 1, REQUESTER), tomb('approved', 2, PEER), tomb('denied', 3, REQUESTER), tomb('deleted', 4)],
      (groupId, n, requester) => { asked.push(`${groupId}/${n}/${requester}`); return n === nonce(2); },
    ).build(GROUP);
    expect(merged(built.messages).tombstones.map((t) => `${t.kind}:${t.nonce}`)).toEqual([`approved:${nonce(2)}`, `denied:${nonce(3)}`, `deleted:${nonce(4)}`]);
    // The question is asked for approvals only, with the exact triple.
    expect(asked).toEqual([`${GROUP}/${nonce(1)}/${REQUESTER}`, `${GROUP}/${nonce(2)}/${PEER}`]);
  });

  it('an empty state is still ONE well-formed message (it ends the receiver\'s wait)', async () => {
    const built = await builderOf([], []).build(GROUP);
    expect(built.messages).toEqual([{ type: 'link-handover', groupId: GROUP, links: [], stubs: [], tombstones: [] }]);
  });

  it('rejects a missing dependency or a malformed account at construction (no silent no-op)', () => {
    const ok = { ownPubkey: OWN, links: { loadGroup: async () => [] }, tombstones: { listForHandover: async () => [] }, isSettledApproval: () => true, now: () => NOW };
    expect(() => createHandoverBuilder({ ...ok, isSettledApproval: undefined as never })).toThrow(TypeError);
    expect(() => createHandoverBuilder({ ...ok, tombstones: undefined as never })).toThrow(TypeError);
    expect(() => createHandoverBuilder({ ...ok, ownPubkey: 'nope' })).toThrow(TypeError);
  });
});

describe('the size bound (AC-HAND-1, N-S2: split at MAX_ADMIN_MESSAGE_BYTES)', () => {
  const wireTombstones = (count: number): WireTombstone[] => Array.from({ length: count }, (_, i): WireTombstone => (
    i % 3 === 0 ? { kind: 'deleted', nonce: nonce(i), expiresAt: NOW + i } : { kind: i % 3 === 1 ? 'denied' : 'approved', nonce: nonce(i), requester: REQUESTER, expiresAt: NOW + i }));
  const wireLinks = (count: number): WireLinkRecord[] => Array.from({ length: count }, (_, i) => ({
    nonce: nonce(10_000 + i), createdAt: NOW, expiresAt: NOW + DAY_MS, makerPubkey: PEER, privateKey: KEY, relays: ['wss://relay.example', 'wss://second.example'], relayListEventId: 'f2'.repeat(32),
  }));

  it('500 tombstones plus several links and stubs split into several messages that are EACH under the bound, and nothing is lost or repeated', () => {
    const stubs: WireLinkStub[] = Array.from({ length: 4 }, (_, i) => ({ nonce: nonce(20_000 + i), createdAt: NOW - DAY_MS, expiresAt: NOW - 1, makerPubkey: PEER }));
    const content = { tombstones: wireTombstones(500), stubs, links: wireLinks(6) };
    const { messages, skipped } = packHandover(GROUP, content);
    expect(skipped).toBe(0);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) expect(adminMessageByteLength(message)).toBeLessThanOrEqual(MAX_ADMIN_MESSAGE_BYTES);
    expect(merged(messages)).toEqual(content);
    // The whole payload would NOT have fitted one message: the split is not decorative.
    expect(adminMessageByteLength({ type: 'link-handover', groupId: GROUP, ...content })).toBeGreaterThan(MAX_ADMIN_MESSAGE_BYTES);
  });

  it('is exact at the boundary: a bound that equals the size of the content keeps it in one message, one byte less splits it', () => {
    const content = { tombstones: wireTombstones(5), stubs: [], links: wireLinks(1) };
    const single = adminMessageByteLength({ type: 'link-handover', groupId: GROUP, ...content });
    expect(packHandover(GROUP, content, single).messages).toHaveLength(1);
    const split = packHandover(GROUP, content, single - 1);
    expect(split.messages.length).toBeGreaterThan(1);
    for (const message of split.messages) expect(adminMessageByteLength(message)).toBeLessThanOrEqual(single - 1);
  });

  it('counts multi-byte characters as bytes, not as characters', () => {
    const wide: WireLinkRecord[] = Array.from({ length: 40 }, (_, i) => ({ ...wireLinks(1)[0], nonce: nonce(i), relays: [`wss://${'é'.repeat(20)}.example`] }));
    const { messages } = packHandover(GROUP, { tombstones: [], stubs: [], links: wide }, 3000);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) expect(adminMessageByteLength(message)).toBeLessThanOrEqual(3000);
  });

  it('an item that alone exceeds the bound is skipped and counted, the rest still travels', () => {
    const huge: WireLinkRecord = { ...wireLinks(1)[0], relays: ['wss://' + 'a'.repeat(3000)] };
    const { messages, skipped } = packHandover(GROUP, { tombstones: [], stubs: [], links: [wireLinks(1)[0], huge] }, 2000);
    expect(skipped).toBe(1);
    expect(merged(messages).links).toHaveLength(1);
  });

  it('property: for any content, every message is within the bound, the union of the messages is the content, and packing is deterministic', () => {
    const tombstone = fc.oneof(
      fc.record({ kind: fc.constant('deleted' as const), nonce: fc.hexaString({ minLength: 32, maxLength: 32 }), expiresAt: fc.integer({ min: 0, max: 2 ** 40 }) }),
      fc.record({ kind: fc.constantFrom('denied' as const, 'approved' as const), nonce: fc.hexaString({ minLength: 32, maxLength: 32 }), requester: fc.hexaString({ minLength: 64, maxLength: 64 }), expiresAt: fc.integer({ min: 0, max: 2 ** 40 }) }),
    );
    const stubItem = fc.record({ nonce: fc.hexaString({ minLength: 32, maxLength: 32 }), createdAt: fc.integer({ min: 0, max: 2 ** 40 }), expiresAt: fc.integer({ min: 0, max: 2 ** 40 }) });
    const linkItem = fc.record({
      nonce: fc.hexaString({ minLength: 32, maxLength: 32 }), createdAt: fc.integer({ min: 0, max: 2 ** 40 }), expiresAt: fc.integer({ min: 0, max: 2 ** 40 }),
      makerPubkey: fc.hexaString({ minLength: 64, maxLength: 64 }), privateKey: fc.hexaString({ minLength: 64, maxLength: 64 }),
      relays: fc.array(fc.constantFrom('wss://a.example', 'wss://relay.example/path', 'wss://third.example:8443'), { minLength: 1, maxLength: 4 }),
    });
    fc.assert(fc.property(
      fc.record({ tombstones: fc.array(tombstone, { maxLength: 120 }), stubs: fc.array(stubItem, { maxLength: 40 }), links: fc.array(linkItem, { maxLength: 25 }) }),
      fc.integer({ min: 1200, max: MAX_ADMIN_MESSAGE_BYTES }),
      (content, bound) => {
        const first = packHandover(GROUP, content, bound);
        expect(first.skipped).toBe(0);
        for (const message of first.messages) expect(adminMessageByteLength(message)).toBeLessThanOrEqual(bound);
        expect(merged(first.messages)).toEqual(content);
        expect(packHandover(GROUP, content, bound)).toEqual(first);
      },
    ), { numRuns: 60 });
  });
});

describe('delivery (AC-HAND-6: best-effort, no rollback)', () => {
  const adminsOf = () => [OWN, PEER];

  function senderOver(records: InviteLink[], tombstones: Tombstone[], extra: { allowed?: () => boolean; onError?: (e: unknown) => void } = {}) {
    const net = createFakeAdminNetwork({ adminsOf });
    const errors: unknown[] = [];
    const sender = createHandoverSender({
      builder: builderOf(records, tombstones),
      channel: net.channelFor(OWN),
      allowed: extra.allowed ?? (() => true),
      onError: extra.onError ?? ((error) => { errors.push(error); }),
    });
    return { net, sender, errors };
  }

  const manyTombstones = Array.from({ length: 500 }, (_, i) => tomb(i % 2 ? 'denied' : 'deleted', i, i % 2 ? REQUESTER : undefined));

  it('sends every packed message to ONE admin through sendTo, in order, and reports what was delivered', async () => {
    const { net, sender } = senderOver([link(1), link(2)], manyTombstones);
    const result = await sender.send(GROUP, PEER);
    expect(result.status).toBe('sent');
    expect(result.messages).toBeGreaterThan(1);
    expect(result).toMatchObject({ delivered: result.messages, failed: 0, reasons: [] });
    expect(net.sent.every((s) => s.to === PEER && s.from === OWN && s.message.type === 'link-handover')).toBe(true);
    expect(net.sent).toHaveLength(result.messages);
    for (const s of net.sent) expect(adminMessageByteLength(s.message)).toBeLessThanOrEqual(MAX_ADMIN_MESSAGE_BYTES);
  });

  it('a recipient whose delivery fails is reported by reason code only; no key, nonce or requester is in the report; the local state is untouched', async () => {
    const records = [link(1)];
    const { net, sender, errors } = senderOver(records, manyTombstones);
    net.failFor(PEER, 'publish-refused');
    const result = await sender.send(GROUP, PEER);
    expect(result).toMatchObject({ status: 'sent', delivered: 0, failed: result.messages, reasons: ['publish-refused'] });
    expect(errors.length).toBeGreaterThan(0);
    const text = errors.map((e) => `${(e as Error).message} ${(e as { code?: string }).code}`).join('\n');
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(nonce(1));
    expect(text).not.toContain(REQUESTER);
    expect(records).toEqual([link(1)]);
  });

  it('one failing message does not stop the next ones (best effort per message)', async () => {
    const net = createFakeAdminNetwork({ adminsOf });
    const channel = net.channelFor(OWN);
    let calls = 0;
    const flaky = { sendTo: vi.fn(async (...args: Parameters<typeof channel.sendTo>) => { calls += 1; if (calls === 2) return { status: 'sent' as const, outcome: { recipient: PEER, status: 'failed' as const, reason: 'relay-down' } }; return channel.sendTo(...args); }) };
    const sender = createHandoverSender({ builder: builderOf([link(1)], manyTombstones), channel: flaky, allowed: () => true, onError: () => undefined });
    const result = await sender.send(GROUP, PEER);
    expect(result.status).toBe('sent');
    expect(result.failed).toBe(1);
    expect(result.delivered).toBe(result.messages - 1);
    expect(result.reasons).toEqual(['relay-down']);
    expect(flaky.sendTo).toHaveBeenCalledTimes(result.messages);
  });

  it('a REFUSAL (recipient is no admin now) stops the run: nothing is sent', async () => {
    const net = createFakeAdminNetwork({ adminsOf: () => [OWN] });
    const sender = createHandoverSender({ builder: builderOf([link(1)], manyTombstones), channel: net.channelFor(OWN), allowed: () => true, onError: () => undefined });
    const result = await sender.send(GROUP, PEER);
    expect(result).toMatchObject({ status: 'refused', delivered: 0, reasons: ['not-admin'] });
    expect(net.sent).toEqual([]);
  });

  it('a throwing send is a failed message, not a rejection', async () => {
    const sender = createHandoverSender({
      builder: builderOf([link(1)], []),
      channel: { sendTo: async () => { throw new Error(`boom ${KEY}`); } },
      allowed: () => true,
      onError: () => undefined,
    });
    await expect(sender.send(GROUP, PEER)).resolves.toMatchObject({ status: 'sent', failed: 1, reasons: ['send-threw'] });
  });

  it('stops sending once the session is no longer writable, and reports "unavailable" when the state cannot be read', async () => {
    let writable = true;
    const net = createFakeAdminNetwork({ adminsOf });
    const channel = net.channelFor(OWN);
    const sender = createHandoverSender({
      builder: builderOf([link(1)], manyTombstones),
      channel: { sendTo: async (...args) => { const sent = await channel.sendTo(...args); writable = false; return sent; } },
      allowed: () => writable,
      onError: () => undefined,
    });
    const result = await sender.send(GROUP, PEER);
    expect(result.status).toBe('unavailable');
    expect(net.sent).toHaveLength(1);

    const broken = createHandoverSender({
      builder: createHandoverBuilder({ ownPubkey: OWN, links: { loadGroup: async () => { throw new Error('idb gone'); } }, tombstones: { listForHandover: async () => [] }, isSettledApproval: () => true, now: () => NOW }),
      channel: net.channelFor(OWN), allowed: () => true, onError: () => undefined,
    });
    await expect(broken.send(GROUP, PEER)).resolves.toMatchObject({ status: 'unavailable', reasons: ['handover-build-failed'] });
  });
});
