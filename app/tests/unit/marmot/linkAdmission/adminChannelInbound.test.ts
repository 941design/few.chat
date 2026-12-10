// @vitest-environment node
/**
 * S10 admin-channel inbound handling (AC-SEC-1, AC-SEC-2, AC-SEC-3, AC-SEC-4, AC-SEC-9, AC-CHAN-5, and the parking decision
 * of AC-SEC-5). The handler runs against the REAL production stores over fake-indexeddb: the link store
 * (`adminInboundLinkPort`), the tombstone store, the parking store and the pending join-request store. Only the roster
 * (the receiver's live group state) and the clock are injected, exactly as the composition root injects them.
 * Assertions read STATE back from those stores, never a spy on the code under test.
 */
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import type { Rumor } from '@941design/nostr-events/event';
import { DAY_MS, clearAllInviteLinks, getInviteLink, loadAllInviteLinks, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import {
  clearAllPendingJoinRequests,
  deletePendingJoinRequest,
  loadAllPendingJoinRequests,
  putPendingJoinRequest,
} from '@/src/lib/marmot/joinRequestStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import {
  adminInboundLinkPort,
  createAdminChannelInbound,
  type AdminChannelInboundDeps,
  type AdminInboundDecision,
  type AdminInboundForwarded,
  type AdminInboundLinkChange,
  type AdminInboundSyncRequest,
} from '@/src/lib/marmot/linkAdmission/adminChannelInbound';
import type { AdminMessage, WireLinkRecord, WireLinkStub, WireTombstone } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { MAX_ADMIN_MESSAGE_BYTES } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { createAccountParkingStore } from '@/src/lib/marmot/linkAdmission/parkingStore';
import { createAccountTombstoneStore } from '@/src/lib/marmot/linkAdmission/tombstoneStore';
import { sampleMessages } from './helpers/adminMessages';

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const hex = (byte: string) => byte.repeat(32);
const B = hex('b2'); // an admin
const C = hex('c3'); // a second admin
const M = hex('d4'); // a member who is not an admin
const X = hex('e5'); // a stranger (not in the group)
const R1 = hex('11'); // requesters
const R2 = hex('22');
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const KEY = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const G1 = 'group-1';
const G2 = 'group-2';

let accountCounter = 0;
const nextAccount = () => `aa${(++accountCounter).toString(16).padStart(62, '0')}`;

function wire(over: Partial<WireLinkRecord> & { nonce: string }, maker = B): WireLinkRecord {
  return {
    createdAt: T0 - HOUR,
    expiresAt: T0 - HOUR + DAY_MS,
    makerPubkey: maker,
    privateKey: KEY(7),
    relays: ['wss://relay.example'],
    ...over,
  };
}

interface Env {
  own: string;
  roster: Map<string, { admins: Set<string>; members: Set<string> }>;
  setGroup(groupId: string, admins: string[], members?: string[]): void;
  clock: { now: number };
  tombstones: ReturnType<typeof createAccountTombstoneStore>;
  parking: ReturnType<typeof createAccountParkingStore>;
  inbound: ReturnType<typeof createAdminChannelInbound>;
  sync: AdminInboundSyncRequest[];
  forwarded: AdminInboundForwarded[];
  changes: AdminInboundLinkChange[];
  decisions: AdminInboundDecision[];
  session: { writable: boolean };
  send(author: string, message: AdminMessage | Record<string, unknown>, id?: string): Promise<void>;
  deliver(author: string, content: string, id?: string): Promise<void>;
  last(): AdminInboundDecision | undefined;
}

function build(over: Partial<AdminChannelInboundDeps> = {}): Env {
  const own = nextAccount();
  const roster: Env['roster'] = new Map();
  const clock = { now: T0 };
  const session = { writable: true };
  const allowed = () => session.writable;
  const tombstones = createAccountTombstoneStore(own, { allowed, now: () => clock.now });
  const parking = createAccountParkingStore(own, { allowed, now: () => clock.now });
  const sync: AdminInboundSyncRequest[] = [];
  const forwarded: AdminInboundForwarded[] = [];
  const changes: AdminInboundLinkChange[] = [];
  const decisions: AdminInboundDecision[] = [];
  const inbound = createAdminChannelInbound({
    ownPubkey: own,
    gates: {
      isGroupAdmin: async (groupId, pubkey) => roster.get(groupId)?.admins.has(pubkey.toLowerCase()) ?? false,
      isGroupMember: async (groupId, pubkey) => roster.get(groupId)?.members.has(pubkey.toLowerCase()) ?? false,
    },
    links: adminInboundLinkPort,
    tombstones,
    parking,
    pending: {
      consumeMatching: async (groupId, n, requester) => {
        const rows = (await loadAllPendingJoinRequests(own)).filter((r) => r.groupId === groupId && r.nonce === n && r.pubkeyHex === requester);
        for (const row of rows) await deletePendingJoinRequest(own, row.eventId);
        return rows.length;
      },
    },
    onSyncRequest: (r) => void sync.push(r),
    onRequestForwarded: (f) => void forwarded.push(f),
    allowed,
    now: () => clock.now,
    onLinksChanged: (c) => void changes.push(c),
    onDecision: (d) => void decisions.push(d),
    ...over,
  });
  let rumorSeq = 0;
  const deliver = async (author: string, content: string, id = `rumor-${++rumorSeq}`) => {
    await inbound.handler({ id, pubkey: author, kind: APP_INBOX_KINDS.adminChannel, content, created_at: Math.floor(clock.now / 1000), tags: [] } as Rumor, {} as never);
  };
  return {
    own,
    roster,
    setGroup(groupId, admins, members = []) {
      roster.set(groupId, { admins: new Set(admins), members: new Set([...admins, ...members, own]) });
      // The receiver is an admin of every group a test builds unless it is removed explicitly below.
      roster.get(groupId)!.admins.add(own);
    },
    clock,
    tombstones,
    parking,
    inbound,
    sync,
    forwarded,
    changes,
    decisions,
    session,
    deliver,
    send: (author, message, id) => deliver(author, JSON.stringify(message), id),
    last: () => decisions[decisions.length - 1],
  };
}

const linkOf = async (n: number) => getInviteLink(nonce(n));
const snapshot = async () => JSON.stringify((await loadAllInviteLinks()).sort((a, b) => (a.nonce < b.nonce ? -1 : 1)));

beforeEach(async () => {
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

describe('AC-SEC-1: only a current admin of groupId, received by an admin of groupId, is applied', () => {
  it('stores the link of an admin author, owned by the receiving account and made by the author', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });

    const stored = (await linkOf(1)) as InviteLink;
    expect(stored).toMatchObject({ nonce: nonce(1), groupId: G1, ownerPubkey: env.own, makerPubkey: B, privateKey: KEY(7) });
    expect(env.changes).toEqual([{ groupId: G1, nonce: nonce(1), change: 'added' }]);
  });

  it('applies nothing when the seal author is not an admin of the group (a plain member is parked, not applied)', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    await env.send(M, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }, M) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'parked' });
  });

  it('applies nothing when the receiver is not an admin of the group', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    env.roster.get(G1)!.admins.delete(env.own); // demoted: still a member
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'parked' });
  });

  it('is bound to the message groupId: an admin of one group cannot act on another', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    env.setGroup(G2, [C]);
    await env.send(B, { type: 'link-created', groupId: G2, link: wire({ nonce: nonce(1) }) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'dropped', reason: 'not-admin' });
  });

  it('fails closed when the group is not held: nothing stored, nothing parked, and the handler resolves', async () => {
    const env = build();
    await expect(env.send(B, { type: 'link-created', groupId: 'unknown-group', link: wire({ nonce: nonce(1) }) })).resolves.toBeUndefined();

    expect(await linkOf(1)).toBeUndefined();
    expect(await env.parking.listForGroup('unknown-group')).toEqual([]);
  });

  it('fails closed (drops, resolves) when the group state cannot be read, reporting a reason only', async () => {
    const errors: unknown[] = [];
    const env = build({
      gates: { isGroupAdmin: async () => { throw new Error('corrupt state'); }, isGroupMember: async () => true },
      onError: (e) => void errors.push(e),
    });
    await expect(env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) })).resolves.toBeUndefined();

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'dropped', reason: 'group-state-unreadable' });
  });

  it('drops a message the receiver sent itself', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(env.own, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }, env.own) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'dropped', reason: 'self-authored' });
  });

  it('does not touch the link store at all when the session is no longer writable', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    env.session.writable = false;
    // The delivery is REJECTED (so the library never marks it seen and the next session gets it again), not resolved.
    await expect(env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) })).rejects.toMatchObject({ code: 'disposed' });
    expect(await loadAllInviteLinks()).toEqual([]);
  });

  it('dispatches authenticated sync requests and forwarded requests to their ports, and only when authorized', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    const samples = sampleMessages(G1);
    const forwardedMessage = { ...samples['request-forwarded'], nonce: nonce(3), link: undefined };

    await env.send(M, samples['link-sync-request'], 'rumor-m');
    await env.send(M, forwardedMessage, 'rumor-m2');
    expect(env.sync).toEqual([]);
    expect(env.forwarded).toEqual([]);

    await env.send(B, samples['link-sync-request'], 'rumor-b');
    await env.send(B, forwardedMessage, 'rumor-b2');
    expect(env.sync).toEqual([{ groupId: G1, requester: B, sourceId: 'rumor-b' }]);
    expect(env.forwarded).toHaveLength(1);
    expect(env.forwarded[0]).toMatchObject({ groupId: G1, author: B, sourceId: 'rumor-b2' });
    expect(env.forwarded[0].message.nonce).toBe(nonce(3));
  });

  it('applies a redelivery of an applied rumor once', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    const message = { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) } as const;
    await env.send(B, message, 'same-id');
    await env.send(B, message, 'same-id');
    await env.send(B, { type: 'link-sync-request', groupId: G1 }, 'sync-id');
    await env.send(B, { type: 'link-sync-request', groupId: G1 }, 'sync-id');

    expect(env.changes).toHaveLength(1);
    expect(env.sync).toHaveLength(1);
  });
});

describe('AC-SEC-5 (parking decision): park only for a member receiver and a member author', () => {
  it('parks a member author message; a non-member author, or a non-member receiver, is dropped silently', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    const message = (author: string) => ({ type: 'link-handover', groupId: G1, links: [wire({ nonce: nonce(1) }, author)], stubs: [], tombstones: [] });

    await env.send(M, message(M), 'from-member');
    await env.send(X, message(X), 'from-stranger');
    expect((await env.parking.listForGroup(G1)).map((r) => [r.author, r.sourceId])).toEqual([[M, 'from-member']]);

    // the receiver itself is no longer a member of G2 (not held / removed): nothing parks, whoever writes
    env.setGroup(G2, [B], [M]);
    env.roster.get(G2)!.members.delete(env.own);
    env.roster.get(G2)!.admins.delete(env.own);
    await env.send(M, { ...message(M), groupId: G2 }, 'receiver-not-member');
    expect(await env.parking.listForGroup(G2)).toEqual([]);
  });

  it('1000 messages from a non-member leave a member\'s parked link-handover in place', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    await env.send(M, { type: 'link-handover', groupId: G1, links: [wire({ nonce: nonce(1) }, M)], stubs: [], tombstones: [] }, 'member-handover');
    for (let i = 0; i < 1000; i++) {
      await env.send(X, { type: 'link-deleted', groupId: G1, nonce: nonce(i % 7) }, `flood-${i}`);
    }
    expect((await env.parking.listForGroup(G1)).map((r) => r.sourceId)).toEqual(['member-handover']);
  });

  it('a redelivery of a parked message parks one row', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    const message = { type: 'link-sync-request', groupId: G1 };
    await env.send(M, message, 'dup');
    await env.send(M, message, 'dup');
    expect(await env.parking.listForGroup(G1)).toHaveLength(1);
    expect(env.last()).toMatchObject({ outcome: 'parked', reason: 'already-parked' });
  });
});

describe('reevaluateParked: a message whose author is promoted later is applied exactly once', () => {
  it('is single-flight: two concurrent calls dispatch a parked link-sync-request exactly once', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    await env.send(M, { type: 'link-sync-request', groupId: G1 } as AdminMessage, 'sync-m');
    expect(await env.parking.listForGroup(G1)).toHaveLength(1);
    env.roster.get(G1)!.admins.add(M);

    await Promise.all([env.inbound.reevaluateParked(G1), env.inbound.reevaluateParked(G1)]);

    expect(env.sync).toHaveLength(1);
    expect(await env.parking.listForGroup(G1)).toEqual([]);
  });

  it('applies on promotion, removes the row, keeps the others, and a second pass changes nothing', async () => {
    const env = build();
    env.setGroup(G1, [B], [M, C]);
    await env.send(M, { type: 'link-handover', groupId: G1, links: [wire({ nonce: nonce(1) }, M)], stubs: [], tombstones: [] }, 'handover-m');
    await env.send(C, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(2) }, C) }, 'created-c');
    expect(await loadAllInviteLinks()).toEqual([]);

    expect(await env.inbound.reevaluateParked(G1)).toEqual({ applied: 0, rejected: 0, kept: 2 });

    env.roster.get(G1)!.admins.add(M); // M is promoted
    expect(await env.inbound.reevaluateParked(G1)).toEqual({ applied: 1, rejected: 0, kept: 1 });
    expect((await linkOf(1))?.makerPubkey).toBe(M);
    expect(await linkOf(2)).toBeUndefined();
    expect((await env.parking.listForGroup(G1)).map((r) => r.sourceId)).toEqual(['created-c']);

    const before = await snapshot();
    expect(await env.inbound.reevaluateParked(G1)).toEqual({ applied: 0, rejected: 0, kept: 1 });
    expect(await snapshot()).toBe(before);
    expect(env.changes.filter((c) => c.nonce === nonce(1))).toHaveLength(1);
  });

  it('a promotion of the RECEIVER (not the author) also releases the message', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    env.roster.get(G1)!.admins.delete(env.own);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    expect(await linkOf(1)).toBeUndefined();

    env.roster.get(G1)!.admins.add(env.own);
    expect(await env.inbound.reevaluateParked(G1)).toMatchObject({ applied: 1 });
    expect(await linkOf(1)).toBeDefined();
  });

  it('applies with the ORIGINAL receipt time: parking does not extend a link beyond receivedAt + 24 h', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    env.roster.get(G1)!.admins.delete(B);
    // A future-dated createdAt makes the clamp basis min(createdAt, receivedAt): the original receipt (T0) gives
    // T0 + 24 h, whereas re-evaluating with the re-evaluation time (T0 + 20 h) as receipt would give T0 + 10 h + 24 h.
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), createdAt: T0 + 10 * HOUR, expiresAt: T0 + 10 * DAY_MS }) });
    env.clock.now = T0 + 20 * HOUR;
    env.roster.get(G1)!.admins.add(B);

    expect(await env.inbound.reevaluateParked(G1)).toMatchObject({ applied: 1 });
    expect((await linkOf(1))?.expiresAt).toBe(T0 + DAY_MS);
  });

  it('removes a released message that is invalid or conflicting instead of keeping it forever', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    await env.send(M, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }, C) }, 'spoofed-maker'); // maker != author
    env.roster.get(G1)!.admins.add(M);

    expect(await env.inbound.reevaluateParked(G1)).toEqual({ applied: 0, rejected: 1, kept: 0 });
    expect(await env.parking.listForGroup(G1)).toEqual([]);
    expect(await linkOf(1)).toBeUndefined();
  });

  it('keeps every row while the group is not held (a missing group must not cost a parked message)', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    await env.send(M, { type: 'link-sync-request', groupId: G1 }, 'p1');
    env.roster.delete(G1);
    expect(await env.inbound.reevaluateParked(G1)).toEqual({ applied: 0, rejected: 0, kept: 1 });
    expect(await env.parking.listForGroup(G1)).toHaveLength(1);
  });
});

describe('AC-SEC-2: link-created is insert-only', () => {
  it('rejects a same-nonce message bound to a different group and leaves the stored record byte-identical', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    env.setGroup(G2, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    const before = await snapshot();

    await env.send(B, { type: 'link-created', groupId: G2, link: wire({ nonce: nonce(1), createdAt: T0 - 2 * HOUR }) });
    expect(env.last()).toMatchObject({ outcome: 'rejected', reason: 'conflict' });
    expect(await snapshot()).toBe(before);
  });

  it('rejects a same-nonce message carrying a different link key and leaves the record byte-identical', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    const before = await snapshot();

    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), privateKey: KEY(9) }) });
    expect(env.last()).toMatchObject({ outcome: 'rejected', reason: 'conflict' });
    expect(await snapshot()).toBe(before);
    expect((await linkOf(1))?.privateKey).toBe(KEY(7));
  });

  it('a repeat of the same link, even with later dates, neither overwrites nor re-dates it', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    const before = await snapshot();
    env.clock.now = T0 + 2 * HOUR;

    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), createdAt: T0 + HOUR, expiresAt: T0 + HOUR + DAY_MS }) });
    expect(await snapshot()).toBe(before);
    expect(env.changes).toHaveLength(1);
  });

  it('never re-inserts or re-dates an existing expired-record stub', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-handover', groupId: G1, links: [], stubs: [{ nonce: nonce(1), createdAt: T0 - 3 * DAY_MS, expiresAt: T0 - 2 * DAY_MS, makerPubkey: B }], tombstones: [] });
    const before = await snapshot();

    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    expect(await snapshot()).toBe(before);
    expect((await linkOf(1))?.expiredStub).toBe(true);
  });

  it('ignores a link-created that arrives after its link-deleted (AC-ADM-7)', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    await env.send(C, { type: 'link-deleted', groupId: G1, nonce: nonce(1) });
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'rejected', reason: 'tombstoned' });
  });
});

describe('AC-SEC-3: maker == seal author and the 24 h expiry clamp', () => {
  it('rejects a link whose maker is not the seal author', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    await env.send(C, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }, B) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'rejected', reason: 'maker-mismatch' });
  });

  it('compares the maker case-insensitively and stores it lowercase', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), makerPubkey: B.toUpperCase() }) });
    expect((await linkOf(1))?.makerPubkey).toBe(B);
  });

  it('a future-dated createdAt cannot extend a link beyond receivedAt + 24 h', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), createdAt: T0 + 10 * DAY_MS, expiresAt: T0 + 11 * DAY_MS }) });
    expect((await linkOf(1))?.expiresAt).toBe(T0 + DAY_MS);
  });

  it('clamps to createdAt + 24 h when the link was created earlier than it was received', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), createdAt: T0 - 23 * HOUR, expiresAt: T0 + 40 * DAY_MS }) });
    expect((await linkOf(1))?.expiresAt).toBe(T0 + HOUR);
  });

  it('rejects a link whose clamped expiry is already past', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), createdAt: T0 - 25 * HOUR, expiresAt: T0 + 40 * DAY_MS }) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.last()).toMatchObject({ outcome: 'rejected', reason: 'invalid-record' });
  });

  it('rejects a live record with an empty relay set (D-S8), a bad key, bad relays and a malformed nonce', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    for (const [index, over] of [
      { relays: [] },
      { privateKey: 'nothex' },
      { relays: ['http://not-a-relay'] },
      { nonce: 'short' },
      { nonce: nonce(0xab).toUpperCase() },
      { createdAt: -1 },
    ].entries()) {
      await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1), ...over }) }, `bad-${index}`);
    }
    expect(await loadAllInviteLinks()).toEqual([]);
  });

  it('binds the record to the MESSAGE groupId: a groupId smuggled inside the link is ignored', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: { ...wire({ nonce: nonce(1) }), groupId: G2 } });
    expect((await linkOf(1))?.groupId).toBe(G1);
  });

  it('applies the same clamp to a handover live link and a handover stub', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, {
      type: 'link-handover',
      groupId: G1,
      links: [wire({ nonce: nonce(1), createdAt: T0 + 10 * DAY_MS, expiresAt: T0 + 11 * DAY_MS }, C)],
      stubs: [{ nonce: nonce(2), createdAt: T0 - 5 * DAY_MS, expiresAt: T0 + 30 * DAY_MS, makerPubkey: C }],
      tombstones: [],
    });
    expect((await linkOf(1))?.expiresAt).toBe(T0 + DAY_MS);
    expect((await linkOf(2))?.expiresAt).toBe(T0 - 4 * DAY_MS);
  });
});

describe('AC-SEC-4: link-deleted and request-resolved are scoped by groupId', () => {
  it('any current admin deletes any link of the group: the record goes and a deletion tombstone stays', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    await env.send(C, { type: 'link-deleted', groupId: G1, nonce: nonce(1) });

    expect(await linkOf(1)).toBeUndefined();
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(true);
    expect(env.changes.map((c) => c.change)).toEqual(['added', 'removed']);
  });

  it('an unknown nonce becomes a group-scoped tombstone that affects only that group\'s link', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    env.setGroup(G2, [B]);
    await env.send(C, { type: 'link-deleted', groupId: G1, nonce: nonce(1) });
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(true);
    expect(await env.tombstones.isDeleted(G2, nonce(1))).toBe(false);

    await env.send(B, { type: 'link-created', groupId: G2, link: wire({ nonce: nonce(1) }) });
    expect((await linkOf(1))?.groupId).toBe(G2);
  });

  it('does not touch a link the nonce maps to in ANOTHER group, and records no tombstone', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    env.setGroup(G2, [B, C]);
    await env.send(B, { type: 'link-created', groupId: G2, link: wire({ nonce: nonce(1) }) });
    const before = await snapshot();

    await env.send(C, { type: 'link-deleted', groupId: G1, nonce: nonce(1) });
    expect(env.last()).toMatchObject({ outcome: 'rejected', reason: 'group-mismatch' });
    expect(await snapshot()).toBe(before);
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(false);
  });

  it('keeps an expired-record stub when its link is deleted (only a LIVE record is dropped)', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-handover', groupId: G1, links: [], stubs: [{ nonce: nonce(1), createdAt: T0 - 2 * DAY_MS, expiresAt: T0 - DAY_MS }], tombstones: [] });
    await env.send(B, { type: 'link-deleted', groupId: G1, nonce: nonce(1) });
    expect((await linkOf(1))?.expiredStub).toBe(true);
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(true);
  });

  const pendingRow = (own: string, n: number, requester: string, groupId = G1, eventId = `evt-${n}-${requester.slice(0, 4)}-${groupId}`) =>
    putPendingJoinRequest(own, { pubkeyHex: requester, nonce: nonce(n), groupId, receivedAt: T0, eventId });

  it.each([
    ['denied', 'isDenied'],
    ['approved', 'isApproved'],
  ] as const)('request-resolved %s tombstones the triple on (groupId, nonce, requester) even when the link record is gone', async (outcome, check) => {
    const env = build();
    env.setGroup(G1, [B, C]);
    await pendingRow(env.own, 1, R1);
    expect(await linkOf(1)).toBeUndefined(); // the link record is pruned / never known

    await env.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome });

    expect(await env.tombstones[check](G1, nonce(1), R1)).toBe(true);
    expect(await env.tombstones[check](G1, nonce(1), R2)).toBe(false);
    expect(await env.tombstones[check](G2, nonce(1), R1)).toBe(false);
  });

  it('AC-ADM-4: denied removes exactly the rows of (groupId, nonce, requester)', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    await pendingRow(env.own, 1, R1);
    await pendingRow(env.own, 1, R2); // another requester on the same link
    await pendingRow(env.own, 2, R1); // the same requester on another link
    await pendingRow(env.own, 1, R1, G2); // the same triple in another group

    await env.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'denied' });

    expect((await loadAllPendingJoinRequests(env.own)).map((r) => r.eventId).sort()).toEqual(
      [`evt-1-${R2.slice(0, 4)}-${G1}`, `evt-2-${R1.slice(0, 4)}-${G1}`, `evt-1-${R1.slice(0, 4)}-${G2}`].sort(),
    );
  });

  it('AC-ADM-3: approved keeps every row in storage (hidden by its tombstone, restorable) and tells the UI to refresh', async () => {
    const refreshed: string[] = [];
    const own = build({ onApprovalRecorded: (event) => void refreshed.push(event.groupId) });
    own.setGroup(G1, [B, C]);
    await pendingRow(own.own, 1, R1);
    await pendingRow(own.own, 1, R2);

    await own.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'approved' });

    expect((await loadAllPendingJoinRequests(own.own)).map((r) => r.eventId).sort()).toEqual([`evt-1-${R1.slice(0, 4)}-${G1}`, `evt-1-${R2.slice(0, 4)}-${G1}`].sort());
    expect(await own.tombstones.isApproved(G1, nonce(1), R1)).toBe(true);
    expect(refreshed).toEqual([G1]);
    // Restore: dropping the approval tombstone is all it takes to show the row again (nothing was deleted).
    expect(await own.tombstones.removeApproval(G1, nonce(1), R1)).toBe(true);
    expect(await own.tombstones.isApproved(G1, nonce(1), R1)).toBe(false);
    expect(await loadAllPendingJoinRequests(own.own)).toHaveLength(2);
  });

  it('AC-ADM-3 / AC-ADM-11: the approval event carries the triple, the store outcome and its origin (a direct message arms the restore timer, a handover must not)', async () => {
    const events: Array<Record<string, unknown>> = [];
    const own = build({ onApprovalRecorded: (event) => void events.push({ ...event }) });
    own.setGroup(G1, [B, C]);
    await own.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'approved' });
    await own.send(B, { type: 'link-handover', groupId: G1, links: [], stubs: [], tombstones: [{ kind: 'approved', nonce: nonce(2), requester: R2, expiresAt: T0 + DAY_MS }] });
    expect(events).toEqual([
      { groupId: G1, nonce: nonce(1), requester: R1, origin: 'resolved', outcome: 'added' },
      { groupId: G1, nonce: nonce(2), requester: R2, origin: 'handover', outcome: 'added' },
    ]);
  });

  it('AC-ADM-6: a denial for a requester who already holds a leaf is ignored: no tombstone, the row stays; a denial of a non-member applies', async () => {
    const env = build();
    env.setGroup(G1, [B, C], [R1]);
    await pendingRow(env.own, 1, R1);
    await pendingRow(env.own, 1, R2);
    await env.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'denied' });
    expect(env.last()).toMatchObject({ outcome: 'ignored', reason: 'denial-for-member' });
    expect(await env.tombstones.isDenied(G1, nonce(1), R1)).toBe(false);
    expect(await loadAllPendingJoinRequests(env.own)).toHaveLength(2);
    await env.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R2, outcome: 'denied' });
    expect(env.last()).toMatchObject({ outcome: 'applied' });
    expect(await env.tombstones.isDenied(G1, nonce(1), R2)).toBe(true);
    expect((await loadAllPendingJoinRequests(env.own)).map((r) => r.pubkeyHex)).toEqual([R1]);
  });

  it('AC-ADM-6: a denial that arrives BEFORE the Add removes the row and a later approval/Add cannot bring it back', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    await pendingRow(env.own, 1, R1);
    await env.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'denied' });
    expect(await loadAllPendingJoinRequests(env.own)).toEqual([]);
    // Same denial again (redelivery) and then the Add shows up (R1 becomes a member): still nothing pending.
    await env.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'denied' });
    env.setGroup(G1, [B, C], [R1]);
    expect(await env.tombstones.isDenied(G1, nonce(1), R1)).toBe(true);
    expect(await loadAllPendingJoinRequests(env.own)).toEqual([]);
  });

  it('request-resolved for a nonce that maps to another group applies nothing', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    env.setGroup(G2, [B]);
    await env.send(B, { type: 'link-created', groupId: G2, link: wire({ nonce: nonce(1) }) });
    await pendingRow(env.own, 1, R1);

    await env.send(C, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'denied' });
    expect(env.last()).toMatchObject({ outcome: 'rejected', reason: 'group-mismatch' });
    expect(await loadAllPendingJoinRequests(env.own)).toHaveLength(1);
    expect(await env.tombstones.isDenied(G1, nonce(1), R1)).toBe(false);
  });

  it('request-resolved from a non-admin applies nothing', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    await pendingRow(env.own, 1, R1);
    await env.send(M, { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'denied' });
    expect(await loadAllPendingJoinRequests(env.own)).toHaveLength(1);
    expect(await env.tombstones.isDenied(G1, nonce(1), R1)).toBe(false);
  });
});

describe('AC-SEC-9: link-handover merge', () => {
  const handover = (over: Partial<{ links: WireLinkRecord[]; stubs: WireLinkStub[]; tombstones: WireTombstone[] }> = {}): AdminMessage => ({
    type: 'link-handover',
    groupId: G1,
    links: [],
    stubs: [],
    tombstones: [],
    ...over,
  });

  it('applies a live link made by someone else: only the sender passes AC-SEC-1, no maker == author check', async () => {
    const env = build();
    env.setGroup(G1, [B, C]);
    await env.send(B, handover({ links: [wire({ nonce: nonce(1) }, C)] }));
    expect(await linkOf(1)).toMatchObject({ groupId: G1, makerPubkey: C, ownerPubkey: env.own });
  });

  it('does not overwrite an existing nonce bound to another group or key; the other items still apply', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    env.setGroup(G2, [B]);
    await env.send(B, { type: 'link-created', groupId: G2, link: wire({ nonce: nonce(1) }) });
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(2) }) });
    const beforeOne = JSON.stringify(await linkOf(1));
    const beforeTwo = JSON.stringify(await linkOf(2));

    await env.send(B, handover({ links: [wire({ nonce: nonce(1) }, C), wire({ nonce: nonce(2), privateKey: KEY(9) }, C), wire({ nonce: nonce(3) }, C)] }));
    expect(JSON.stringify(await linkOf(1))).toBe(beforeOne);
    expect(JSON.stringify(await linkOf(2))).toBe(beforeTwo);
    expect(await linkOf(3)).toBeDefined();
    expect(env.last()?.counts).toMatchObject({ links: 1, conflicts: 2 });
  });

  it('a deletion tombstone drops a live same-nonce, same-group record (deletion wins) and no other', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    env.setGroup(G2, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    await env.send(B, { type: 'link-created', groupId: G2, link: wire({ nonce: nonce(2) }) });
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(3) }) });

    // the tombstone names nonce 1 (same group) and nonce 2 (bound to G2 locally: not this message's group)
    await env.send(B, handover({ tombstones: [{ kind: 'deleted', nonce: nonce(1) }, { kind: 'deleted', nonce: nonce(2) }] }));
    expect(await linkOf(1)).toBeUndefined();
    expect((await linkOf(2))?.groupId).toBe(G2);
    expect(await linkOf(3)).toBeDefined();
  });

  describe('deletion tombstone outcomes (applyDeletion)', () => {
    const withAdd = (outcome: Record<string, unknown>) => {
      const add = vi.fn(async () => outcome as never);
      return { add };
    };
    const buildWith = (outcome: Record<string, unknown>) => {
      const real = createAccountTombstoneStore(nextAccount(), { allowed: () => true, now: () => T0 });
      const { add } = withAdd(outcome);
      return { env: build({ tombstones: { add, isDeleted: real.isDeleted, enforceCap: real.enforceCap } }), add };
    };

    it.each([[-1], [1.5], [Number.MAX_SAFE_INTEGER + 2], ['soon'], [null]])('a non-safe-integer wire expiresAt (%s) falls back to the local basis and the deletion applies', async (bad) => {
      const env = build();
      env.setGroup(G1, [B]);
      await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
      await env.send(B, handover({ tombstones: [{ kind: 'deleted', nonce: nonce(1), expiresAt: bad as number }] }));
      expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(true);
      expect(await linkOf(1)).toBeUndefined();
      expect(env.last()?.counts).toMatchObject({ tombstones: 1, skipped: 0 });
    });

    it('a rejected tombstone leaves the live record untouched and is not counted as applied', async () => {
      const { env } = buildWith({ outcome: 'rejected', reason: 'invalid-nonce' });
      env.setGroup(G1, [B]);
      await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
      const before = JSON.stringify(await linkOf(1));
      const changesBefore = env.changes.length;
      await env.send(B, handover({ tombstones: [{ kind: 'deleted', nonce: nonce(1), expiresAt: T0 + DAY_MS }] }));
      expect(JSON.stringify(await linkOf(1))).toBe(before);
      expect(env.changes.length).toBe(changesBefore);
      expect(env.last()?.counts).toMatchObject({ tombstones: 0, skipped: 1 });
    });

    it('a tombstone evicted at the cap still removes the live record (deletion wins locally) but is not counted', async () => {
      const { env } = buildWith({ outcome: 'evicted', evictedTombstones: 0, evictedStubs: 0 });
      env.setGroup(G1, [B]);
      await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
      await env.send(B, handover({ tombstones: [{ kind: 'deleted', nonce: nonce(1), expiresAt: T0 + DAY_MS }] }));
      expect(await linkOf(1)).toBeUndefined();
      expect(env.changes.at(-1)).toEqual({ groupId: G1, nonce: nonce(1), change: 'removed' });
      expect(env.last()?.counts).toMatchObject({ tombstones: 0, skipped: 1 });
    });
  });

  it('a deletion in the same payload beats the live record of that payload, whatever the array order', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, handover({ links: [wire({ nonce: nonce(1) }, C)], tombstones: [{ kind: 'deleted', nonce: nonce(1) }] }));
    expect(await linkOf(1)).toBeUndefined();
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(true);
  });

  it('a denial or approval tombstone suppresses only its (groupId, nonce, requester) triple', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    await putPendingJoinRequest(env.own, { pubkeyHex: R1, nonce: nonce(1), groupId: G1, receivedAt: T0, eventId: 'row-r1' });
    await putPendingJoinRequest(env.own, { pubkeyHex: R2, nonce: nonce(1), groupId: G1, receivedAt: T0, eventId: 'row-r2' });

    await env.send(B, handover({ tombstones: [{ kind: 'denied', nonce: nonce(1), requester: R1 }, { kind: 'approved', nonce: nonce(1), requester: R2.toUpperCase() }] }));

    expect(await env.tombstones.isDenied(G1, nonce(1), R1)).toBe(true);
    expect(await env.tombstones.isApproved(G1, nonce(1), R2)).toBe(true);
    expect(await env.tombstones.isApproved(G1, nonce(1), R1)).toBe(false);
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(false);
    expect(await env.tombstones.has(G2, nonce(1), R1)).toBe(false);
    expect(await linkOf(1)).toBeDefined(); // the link itself is not affected
    // The denied triple's row is gone (AC-ADM-4); the approved triple's row stays, hidden by its tombstone (AC-ADM-3).
    expect((await loadAllPendingJoinRequests(env.own)).map((r) => r.eventId)).toEqual(['row-r2']);
  });

  it('inserts stubs with the clamp, and never re-inserts or re-dates an existing record or stub', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });
    const stub = { nonce: nonce(2), createdAt: T0 - 5 * DAY_MS, expiresAt: T0 - 4 * DAY_MS, makerPubkey: C };
    await env.send(B, handover({ stubs: [stub] }));
    const before = await snapshot();
    expect(await linkOf(2)).toMatchObject({ expiredStub: true, expiresAt: T0 - 4 * DAY_MS, ownerPubkey: env.own });

    // a stub of a LIVE nonce does not downgrade it; a later-dated stub and a live record of a stub nonce change nothing
    await env.send(B, handover({ stubs: [{ nonce: nonce(1), createdAt: T0 - 5 * DAY_MS, expiresAt: T0 - 4 * DAY_MS }, { ...stub, expiresAt: T0 - 1 * DAY_MS }], links: [wire({ nonce: nonce(2) }, C)] }));
    expect(await snapshot()).toBe(before);
  });

  it('enforces the per-group cap after inserting handover stubs (the oldest-expiring stub is evicted)', async () => {
    let real: ReturnType<typeof createAccountTombstoneStore>;
    const env = build({ tombstones: { add: (t) => real.add(t), isDeleted: (g, n) => real.isDeleted(g, n), enforceCap: (g) => real.enforceCap(g) } });
    real = createAccountTombstoneStore(env.own, { allowed: () => true, now: () => T0, maxPerGroup: 2 });
    env.setGroup(G1, [B]);
    const stub = (n: number, expiresAt: number) => ({ nonce: nonce(n), createdAt: expiresAt - DAY_MS, expiresAt, makerPubkey: C });
    // all within the 2-day stub retention window, so each holds a cap slot
    await env.send(B, handover({ stubs: [stub(1, T0 - 36 * HOUR), stub(2, T0 - 24 * HOUR), stub(3, T0 - 12 * HOUR)] }));

    expect(await linkOf(1)).toBeUndefined();
    expect(await linkOf(2)).toMatchObject({ expiredStub: true });
    expect(await linkOf(3)).toMatchObject({ expiredStub: true });
  });

  it('skips bad items one by one and still applies the rest', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    const message = {
      type: 'link-handover',
      groupId: G1,
      links: [null, 7, wire({ nonce: nonce(1), relays: [] }, C), wire({ nonce: nonce(2) }, C)],
      stubs: ['x', { nonce: nonce(3), createdAt: 'later', expiresAt: 1 }, { nonce: nonce(4), createdAt: T0 - 3 * DAY_MS, expiresAt: T0 - 2 * DAY_MS }],
      tombstones: [{ kind: 'weird', nonce: nonce(5) }, { kind: 'denied', nonce: nonce(5), requester: 'nothex' }, { kind: 'deleted', nonce: 'bad' }, { kind: 'deleted', nonce: nonce(6) }],
    };
    await env.send(B, message);
    expect((await loadAllInviteLinks()).map((l) => l.nonce).sort()).toEqual([nonce(2), nonce(4)]);
    expect(await env.tombstones.isDeleted(G1, nonce(6))).toBe(true);
    expect(env.last()).toMatchObject({ outcome: 'applied', counts: { links: 1, stubs: 1, tombstones: 1, skipped: 8 } });
  });

  it('rejects a handover without its three arrays as malformed', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-handover', groupId: G1, links: [wire({ nonce: nonce(1) })] });
    expect(await loadAllInviteLinks()).toEqual([]);
    expect(env.last()).toMatchObject({ outcome: 'dropped', reason: 'invalid-handover' });
  });
});

describe('AC-SEC-9 merge algebra (property)', () => {
  // Per nonce one fixed record (key, dates), as in a real group where every admin holds the same link; nonces 1-3 travel as
  // live links, 4-5 as expired-record stubs. Deletions and resolutions may name any nonce.
  const liveOf = (n: number): WireLinkRecord => wire({ nonce: nonce(n), privateKey: KEY(n), createdAt: T0 - n * HOUR, expiresAt: T0 - n * HOUR + DAY_MS }, C);
  const stubOf = (n: number): WireLinkStub => ({ nonce: nonce(n), createdAt: T0 - 5 * DAY_MS, expiresAt: T0 - DAY_MS - n * HOUR, makerPubkey: C });
  // Senders put the link's expiry on every tombstone (`WireTombstone.expiresAt`). Without it the prune basis is the LOCAL link's
  // expiry when that record is known and receipt + 24 h when not (Terminology), which depends on arrival order by design.
  const expiryOf = (n: number): number => (n <= 3 ? T0 - n * HOUR + DAY_MS : stubOf(n).expiresAt);
  const payload = fc.record({
    links: fc.uniqueArray(fc.constantFrom(1, 2, 3), { maxLength: 3 }).map((ns) => ns.map(liveOf)),
    stubs: fc.uniqueArray(fc.constantFrom(4, 5), { maxLength: 2 }).map((ns) => ns.map(stubOf)),
    tombstones: fc.array(
      fc.oneof(
        fc.constantFrom(1, 2, 3, 4, 5).map((n): WireTombstone => ({ kind: 'deleted', nonce: nonce(n), expiresAt: expiryOf(n) })),
        fc.tuple(fc.constantFrom('denied', 'approved' as const), fc.constantFrom(1, 2, 3), fc.constantFrom(R1, R2)).map(([kind, n, requester]): WireTombstone => ({ kind: kind as 'denied', nonce: nonce(n), requester, expiresAt: expiryOf(n) })),
      ),
      { maxLength: 5 },
    ),
  });

  async function run(payloads: AdminMessage[]) {
    await clearAllInviteLinks();
    const env = build();
    env.setGroup(G1, [B]);
    for (const [i, message] of payloads.entries()) await env.send(B, message, `p-${i}`);
    const links = (await snapshot()).split(env.own).join('OWN');
    const tombstones = JSON.stringify(await env.tombstones.listForHandover(G1));
    return { links, tombstones };
  }
  const asMessage = (p: { links: WireLinkRecord[]; stubs: WireLinkStub[]; tombstones: WireTombstone[] }): AdminMessage => ({ type: 'link-handover', groupId: G1, ...p });

  it('any two handovers merge to the same state in either order, and re-applying changes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(payload, payload, async (p1, p2) => {
        const [m1, m2] = [asMessage(p1), asMessage(p2)];
        const forward = await run([m1, m2]);
        const backward = await run([m2, m1]);
        expect(backward).toEqual(forward);
        expect(await run([m1, m2, m1, m2, m2])).toEqual(forward);
      }),
      { numRuns: 40 },
    );
  });
});

describe('AC-CHAN-5: six types, explicit groupId, anything else ignored without error', () => {
  it('ignores a well-formed message of an unknown type: no write, no park, no dispatch, and the handler resolves', async () => {
    const env = build();
    env.setGroup(G1, [B], [M]);
    for (const [index, sender] of [B, M, X].entries()) {
      await expect(env.send(sender, { type: 'link-frobnicate', groupId: G1, nonce: nonce(1) }, `unk-${index}`)).resolves.toBeUndefined();
      expect(env.last()).toMatchObject({ outcome: 'ignored', reason: 'unknown-type' });
    }
    expect(await loadAllInviteLinks()).toEqual([]);
    expect(await env.parking.listForGroup(G1)).toEqual([]);
    expect(env.sync).toEqual([]);
    expect(env.forwarded).toEqual([]);
  });

  it('drops a known type without an explicit groupId (or with an unusable one)', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    const link = wire({ nonce: nonce(1) });
    for (const [index, groupId] of [undefined, '', 5, null, 'g'.repeat(257)].entries()) {
      await env.send(B, { type: 'link-created', ...(groupId === undefined ? {} : { groupId }), link }, `g-${index}`);
      expect(env.last()).toMatchObject({ outcome: 'dropped', reason: 'invalid-group' });
    }
    expect(await loadAllInviteLinks()).toEqual([]);
  });

  it('resolves for malformed content: not JSON, JSON that is not an object, an oversize body, no content', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    const huge = JSON.stringify({ type: 'link-deleted', groupId: G1, nonce: nonce(1), pad: 'x'.repeat(MAX_ADMIN_MESSAGE_BYTES) });
    const multibyte = JSON.stringify({ type: 'link-deleted', groupId: G1, nonce: nonce(1), pad: '€'.repeat(Math.ceil(MAX_ADMIN_MESSAGE_BYTES / 3)) });
    for (const content of ['', 'not json', '[]', 'null', '42', '"link-created"', '{', huge, multibyte]) {
      await expect(env.deliver(B, content)).resolves.toBeUndefined();
    }
    await expect(env.inbound.handler({ id: 'r', pubkey: B, kind: APP_INBOX_KINDS.adminChannel, content: undefined, tags: [], created_at: 1 } as unknown as Rumor, {} as never)).resolves.toBeUndefined();
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(false);
  });

  it('resolves for a wrong rumor kind, a malformed sender and a missing rumor id', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    const body = JSON.stringify({ type: 'link-deleted', groupId: G1, nonce: nonce(1) });
    const handler = env.inbound.handler;
    await handler({ id: 'a', pubkey: B, kind: 1, content: body, tags: [], created_at: 1 } as unknown as Rumor, {} as never);
    await handler({ id: 'b', pubkey: 'not-a-key', kind: APP_INBOX_KINDS.adminChannel, content: body, tags: [], created_at: 1 } as unknown as Rumor, {} as never);
    await handler({ id: '', pubkey: B, kind: APP_INBOX_KINDS.adminChannel, content: body, tags: [], created_at: 1 } as unknown as Rumor, {} as never);
    expect(await env.tombstones.isDeleted(G1, nonce(1))).toBe(false);
  });

  it('accepts all six defined types from an admin author', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    const samples = sampleMessages(G1);
    const types = Object.keys(samples) as (keyof typeof samples)[];
    expect(types).toHaveLength(6);
    for (const type of types) {
      const message = { ...samples[type] } as Record<string, unknown>;
      // the shared fixtures use short nonces; the receiver demands the generated 32-hex format
      if ('nonce' in message) message.nonce = nonce(1);
      if (type === 'link-created') message.link = wire({ nonce: nonce(1) });
      if (type === 'link-handover') Object.assign(message, { links: [], stubs: [], tombstones: [] });
      await env.send(B, message, `six-${type}`);
      expect(env.last()?.type).toBe(type);
      expect(['applied', 'rejected']).toContain(env.last()?.outcome);
    }
  });

  it('property: no content whatsoever makes the handler reject or write for a non-admin sender', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.string(), fc.json(), fc.jsonValue().map((v) => JSON.stringify(v))), async (content) => {
        await env.deliver(X, content);
        return true;
      }),
      { numRuns: 150 },
    );
    expect(await loadAllInviteLinks()).toEqual([]);
    expect(await env.parking.listForGroup(G1)).toEqual([]);
  });

  it('property: arbitrary fields on the six types never make an authorized handler reject', async () => {
    const env = build();
    env.setGroup(G1, [B]);
    const types = ['link-created', 'link-deleted', 'link-handover', 'link-sync-request', 'request-resolved', 'request-forwarded'];
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...types), fc.dictionary(fc.constantFrom('nonce', 'link', 'links', 'stubs', 'tombstones', 'requester', 'outcome', 'seal', 'rumor', 'x'), fc.jsonValue()), async (type, fields) => {
        await env.deliver(B, JSON.stringify({ type, groupId: G1, ...fields }));
        return true;
      }),
      { numRuns: 200 },
    );
  });
});

describe('failure and confidentiality', () => {
  it('rejects only for a local storage failure, so the library redelivers, and applies on the retry', async () => {
    let failing = true;
    const errors: unknown[] = [];
    const env = build({
      links: { ...adminInboundLinkPort, insertLive: async (link, allowed) => { if (failing) throw new Error('quota exceeded'); return adminInboundLinkPort.insertLive(link, allowed); } },
      onError: (e) => void errors.push(e),
    });
    env.setGroup(G1, [B]);
    const message = { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) } as const;

    await expect(env.send(B, message, 'redelivered')).rejects.toThrow('quota exceeded');
    expect(errors).toHaveLength(1);
    expect(await linkOf(1)).toBeUndefined();

    failing = false;
    await expect(env.send(B, message, 'redelivered')).resolves.toBeUndefined();
    expect(await linkOf(1)).toBeDefined();
  });

  it('a pending-row storage failure on request-resolved rejects (redelivery) and the retry completes', async () => {
    let failing = true;
    const env = build({
      pending: { consumeMatching: async () => { if (failing) throw new Error('idb gone'); return 0; } },
    });
    env.setGroup(G1, [B]);
    const message = { type: 'request-resolved', groupId: G1, nonce: nonce(1), requester: R1, outcome: 'denied' } as const;
    await expect(env.send(B, message, 'rr')).rejects.toThrow('idb gone');
    failing = false;
    await expect(env.send(B, message, 'rr')).resolves.toBeUndefined();
    expect(await env.tombstones.isDenied(G1, nonce(1), R1)).toBe(true);
  });

  it('a link-created and a link-deleted of one nonce handled concurrently never leave a live record behind', async () => {
    for (let round = 0; round < 10; round++) {
      const env = build();
      env.setGroup(G1, [B, C]);
      const n = round + 100;
      const created = env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(n) }) }, `c-${round}`);
      const deleted = env.send(C, { type: 'link-deleted', groupId: G1, nonce: nonce(n) }, `d-${round}`);
      await Promise.all(round % 2 ? [created, deleted] : [deleted, created]);
      expect(await linkOf(n)).toBeUndefined();
      expect(await env.tombstones.isDeleted(G1, nonce(n))).toBe(true);
    }
  });

  it('never logs, reports or parks-in-clear a link private key: decisions and errors carry reason codes only', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const errors: unknown[] = [];
    const env = build({ onError: (e) => void errors.push(e) });
    env.setGroup(G1, [B], [M]);
    const secret = KEY(0x5a);
    const link = wire({ nonce: nonce(1), privateKey: secret });
    await env.send(B, { type: 'link-created', groupId: G1, link }, 'ok');
    await env.send(B, { type: 'link-created', groupId: G1, link: { ...link, nonce: nonce(2), makerPubkey: C } }, 'maker');
    await env.send(B, { type: 'link-created', groupId: G1, link: { ...link, nonce: nonce(3), relays: [] } }, 'relays');
    await env.send(M, { type: 'link-created', groupId: G1, link: { ...link, nonce: nonce(4), makerPubkey: M } }, 'parked');
    await env.send(X, { type: 'link-created', groupId: G1, link: { ...link, nonce: nonce(5) } }, 'dropped');
    await env.send(B, { type: 'link-handover', groupId: G1, links: [link], stubs: [], tombstones: [] }, 'handover');

    expect(JSON.stringify(env.decisions)).not.toContain(secret);
    expect(JSON.stringify(errors)).not.toContain(secret);
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(secret);
      spy.mockRestore();
    }
  });
});

describe('construction', () => {
  it('requires every port and a valid own pubkey (no silent default for a missing dependency)', () => {
    const env = build();
    const good: AdminChannelInboundDeps = {
      ownPubkey: env.own,
      gates: { isGroupAdmin: async () => true, isGroupMember: async () => true },
      links: adminInboundLinkPort,
      tombstones: env.tombstones,
      parking: env.parking,
      pending: { consumeMatching: async () => 0 },
      onSyncRequest: () => undefined,
      onRequestForwarded: () => undefined,
      allowed: () => true,
      now: () => T0,
    };
    expect(() => createAdminChannelInbound(good)).not.toThrow();
    expect(() => createAdminChannelInbound({ ...good, ownPubkey: 'nope' })).toThrow(TypeError);
    for (const key of ['gates', 'links', 'tombstones', 'parking', 'pending', 'onSyncRequest', 'onRequestForwarded', 'allowed', 'now'] as const) {
      expect(() => createAdminChannelInbound({ ...good, [key]: undefined } as unknown as AdminChannelInboundDeps), key).toThrow(TypeError);
    }
  });
});

describe('module boundary (architecture.md)', () => {
  const source = readFileSync(resolve(__dirname, '../../../../src/lib/marmot/linkAdmission/adminChannelInbound.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it('imports only link-records, the kind registry, the admin-channel types and the two stores (declared seams)', () => {
    const specifiers = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort();
    expect(specifiers).toEqual(['../inviteLinkStorage', '../kinds', './adminChannel', './parkingStore', './tombstoneStore', '@941design/marmot'].sort());
  });

  it('sends nothing, calls no client, logs nothing and never uses idb-keyval update()', () => {
    expect(source).not.toMatch(/sendInboxRumor|sendTo\(|\.send\(|enqueue|console\./);
    expect(source).not.toMatch(/\bupdate\(/);
  });
});

describe('S10 review hardening', () => {
  it('a live record inserted just before a local deletion tombstone lands is removed again', async () => {
    let env!: Env;
    env = build({
      links: {
        ...adminInboundLinkPort,
        insertLive: async (record, allowedFn) => {
          // The local deletion lands between the tombstone check and the insert.
          await env.tombstones.add({ kind: 'deleted', groupId: G1, nonce: nonce(1), expiresAt: T0 + DAY_MS });
          return adminInboundLinkPort.insertLive(record, allowedFn);
        },
      },
    });
    env.setGroup(G1, [B]);
    await env.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }) });

    expect(await linkOf(1)).toBeUndefined();
    expect(env.changes).toEqual([{ groupId: G1, nonce: nonce(1), change: 'removed' }]);
  });

  it('an isHeldUnattached storage failure propagates (the library retries), while a gate failure fails closed', async () => {
    const held = build({ isHeldUnattached: async () => { throw new Error('overlay read failed'); } });
    held.setGroup(G1, [B], [M]);
    await expect(held.send(M, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(1) }, M) })).rejects.toThrow('overlay read failed');

    const gate = build({
      gates: { isGroupAdmin: async () => { throw new Error('gate failed'); }, isGroupMember: async () => true },
      isHeldUnattached: async () => true,
    });
    await expect(gate.send(B, { type: 'link-created', groupId: G1, link: wire({ nonce: nonce(2) }) })).resolves.toBeUndefined();
    expect(gate.last()).toMatchObject({ outcome: 'dropped', reason: 'group-state-unreadable' });
  });
});
