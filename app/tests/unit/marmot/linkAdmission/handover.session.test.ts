// @vitest-environment node
/**
 * S5 handover through the REAL composition root (`createGroupSessionMembership`): the sender side of AC-HAND-1 (every observing
 * admin hands each newly promoted admin the whole state through `AdminChannel.sendTo`), its split under MAX_ADMIN_MESSAGE_BYTES
 * at 500 tombstones with the receiver's merged state equal to the sender's, the union / idempotent / order-independent merge
 * of two handovers, AC-RECV-8 (expired links are never handed over), the N-S4 settled-approval filter, and AC-HAND-6
 * (best effort per recipient, no rollback). Only the library client and the relay transport are doubled.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, buildExpiredStub, clearAllInviteLinks, getInviteLink, loadInviteLinks, saveInviteLink, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, putPendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { MAX_ADMIN_MESSAGE_BYTES, adminMessageByteLength, type AdminMessage, type LinkHandoverMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { createHandoverBuilder } from '@/src/lib/marmot/linkAdmission/handover';
import { A, B, GROUP, setup } from './helpers/sessionHarness';

const C = 'c3'.repeat(32);
const D = 'd4'.repeat(32);
const REQUESTER = 'ee'.repeat(32);
const KEY = 'e1'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const now = Date.now();

function ownLink(n: number, over: Partial<InviteLink> = {}): InviteLink {
  return {
    nonce: nonce(n), groupId: GROUP, ownerPubkey: A, createdAt: now - 60_000, expiresAt: now - 60_000 + DAY_MS, usageCount: 7, expiryNotified: false, expiryAcknowledged: false,
    muted: true, label: 'my private label', privateKey: `${(n % 200 + 16).toString(16).padStart(2, '0')}`.repeat(32), relays: ['wss://relay.example', `wss://second-${n}.example`], makerPubkey: A, ...over,
  };
}

beforeEach(async () => {
  for (const account of [A, B, C, D]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

type Harness = ReturnType<typeof setup>;
async function ready(opts: Parameters<typeof setup>[0]) {
  const t = setup(opts);
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  return t;
}
const finish = async (t: Harness) => { await t.session.dispose(); t.jobs.dispose(); };
const adminMessagesTo = (t: Harness, to: string): AdminMessage[] => t.wraps.filter((w) => w.to === to && w.rumor.kind === APP_INBOX_KINDS.adminChannel).map((w) => JSON.parse(w.rumor.content) as AdminMessage);
const handoversTo = (t: Harness, to: string) => adminMessagesTo(t, to).filter((m): m is LinkHandoverMessage => m.type === 'link-handover');
const promote = async (t: Harness, roster: { admins: string[]; members?: string[] }) => {
  t.roster.admins = roster.admins;
  if (roster.members) t.roster.members = roster.members;
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  await t.session.handoverSync.idle();
};
const union = (messages: LinkHandoverMessage[]) => ({ links: messages.flatMap((m) => m.links), stubs: messages.flatMap((m) => m.stubs), tombstones: messages.flatMap((m) => m.tombstones) });
/** One fixed tombstone expiry (under now + 24 h forever after this module loaded), so two admins agree on it. */
const LAPSE = now + DAY_MS - 5_000;
const expiry = () => LAPSE;

/** The receiver-comparable view of the stored state: no local fields, no account scope. */
async function snapshot(session: Harness['session'], account: string) {
  const records = (await loadInviteLinks(GROUP)).filter((r) => r.ownerPubkey === account);
  return {
    links: records.filter((r) => !r.expiredStub).map((r) => ({ nonce: r.nonce, createdAt: r.createdAt, expiresAt: r.expiresAt, privateKey: r.privateKey, relays: r.relays, makerPubkey: r.makerPubkey })).sort((a, b) => a.nonce.localeCompare(b.nonce)),
    stubs: records.filter((r) => r.expiredStub).map((r) => ({ nonce: r.nonce, createdAt: r.createdAt, expiresAt: r.expiresAt, makerPubkey: r.makerPubkey })).sort((a, b) => a.nonce.localeCompare(b.nonce)),
    tombstones: (await session.tombstoneStore.listForHandover(GROUP)).map((t) => ({ kind: t.kind, nonce: t.nonce, requester: t.requester, expiresAt: t.expiresAt })),
  };
}

describe('AC-HAND-1: an observing admin hands every newly promoted admin the whole state', () => {
  it('sends ONE link-handover per message through sendTo to the new admin only, with the live links (wire form), the stub and the tombstones with expiresAt', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C, D] } });
    await saveInviteLink(ownLink(1));
    await saveInviteLink(buildExpiredStub({ nonce: nonce(2), groupId: GROUP, ownerPubkey: A, createdAt: now - 3 * DAY_MS, expiresAt: now - 2 * DAY_MS + 3_600_000, makerPubkey: B }));
    const gone = expiry();
    await t.session.tombstoneStore.add({ kind: 'deleted', groupId: GROUP, nonce: nonce(3), expiresAt: gone });
    await t.session.tombstoneStore.add({ kind: 'denied', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, expiresAt: gone });
    await t.session.tombstoneStore.add({ kind: 'approved', groupId: GROUP, nonce: nonce(1), requester: D, expiresAt: gone });

    await promote(t, { admins: [A, B, C] });

    // Only the promoted admin is addressed; the existing admin B is not (it is no promotion edge for B).
    expect(adminMessagesTo(t, B)).toEqual([]);
    const handovers = handoversTo(t, C);
    expect(handovers).toHaveLength(1);
    expect(adminMessagesTo(t, C)).toHaveLength(1);
    const { links, stubs, tombstones } = union(handovers);
    expect(links).toEqual([{ nonce: nonce(1), createdAt: now - 60_000, expiresAt: now - 60_000 + DAY_MS, makerPubkey: A, privateKey: (await getInviteLink(nonce(1)))!.privateKey, relays: ['wss://relay.example', 'wss://second-1.example'] }]);
    for (const local of ['usageCount', 'label', 'muted', 'expiryNotified', 'expiryAcknowledged', 'ownerPubkey']) expect(links[0]).not.toHaveProperty(local);
    expect(stubs).toEqual([{ nonce: nonce(2), createdAt: now - 3 * DAY_MS, expiresAt: now - 2 * DAY_MS + 3_600_000, makerPubkey: B }]);
    expect(tombstones).toEqual(expect.arrayContaining([
      { kind: 'deleted', nonce: nonce(3), expiresAt: gone },
      { kind: 'denied', nonce: nonce(1), requester: REQUESTER, expiresAt: gone },
      { kind: 'approved', nonce: nonce(1), requester: D, expiresAt: gone },
    ]));
    expect(tombstones).toHaveLength(3);
    // AC-CHAN-3: nothing went through the MLS group send path.
    expect(t.group.send).not.toHaveBeenCalled();
    await finish(t);
  });

  it('the first sync of a session (previous unknown) is no promotion edge: nothing is handed over', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B, C], members: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    await t.session.handoverSync.idle();
    expect(t.wraps).toEqual([]);
    await finish(t);
  });

  it('an account that is not itself an active admin hands over nothing, even when it observes a promotion', async () => {
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    await promote(t, { admins: [B, C] });
    expect(t.wraps).toEqual([]);
    await finish(t);
  });

  it('a promotion of several admins at once hands each of them its own copy; a demotion hands over nothing', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C, D] } });
    await saveInviteLink(ownLink(1));
    await promote(t, { admins: [A, B, C, D] });
    expect(handoversTo(t, C)).toHaveLength(1);
    expect(handoversTo(t, D)).toHaveLength(1);
    expect(adminMessagesTo(t, B)).toEqual([]);
    const before = t.wraps.length;
    await promote(t, { admins: [A, B, D] });
    expect(t.wraps.length).toBe(before);
    await finish(t);
  });

  it('an admin that is listed but holds no leaf is not an observer\'s recipient: the handover goes by the ACTIVE list, so a link key never reaches a leafless admin', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B], listed: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    // C is raw-listed but no member: it never enters the active list, so no promotion edge exists for C
    await promote(t, { admins: [A, B] });
    expect(adminMessagesTo(t, C)).toEqual([]);
    await finish(t);
  });
});

describe('AC-HAND-1 + AC-SEC-9: 500 tombstones, several links and stubs - every message under the bound, the receiver\'s state equals the sender\'s', () => {
  it('round-trips through the real transport and the real inbound handler', async () => {
    const sender = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C, D, REQUESTER] } });
    for (let n = 1; n <= 6; n += 1) await saveInviteLink(ownLink(n));
    const lapse = expiry();
    for (let i = 0; i < 500; i += 1) {
      const kind = i % 3 === 0 ? 'deleted' : i % 3 === 1 ? 'denied' : 'approved';
      const added = await sender.session.tombstoneStore.add(kind === 'deleted'
        ? { kind, groupId: GROUP, nonce: nonce(1000 + i), expiresAt: lapse - i }
        : { kind, groupId: GROUP, nonce: nonce(1000 + i), requester: i % 2 ? REQUESTER : D, expiresAt: lapse - i });
      expect(added.outcome, `tombstone ${i}`).toBe('added');
    }
    const expected = await snapshot(sender.session, A);
    expect(expected.tombstones).toHaveLength(500);
    expect(expected.links).toHaveLength(6);

    await promote(sender, { admins: [A, B, C] });
    const wraps = handoversTo(sender, C);
    expect(wraps.length).toBeGreaterThan(1);
    for (const message of wraps) expect(adminMessageByteLength(message)).toBeLessThanOrEqual(MAX_ADMIN_MESSAGE_BYTES);
    for (const wrap of sender.wraps) expect(new TextEncoder().encode(wrap.rumor.content).length).toBeLessThanOrEqual(MAX_ADMIN_MESSAGE_BYTES);
    expect(union(wraps).tombstones).toHaveLength(500);
    const sentWraps = sender.wraps.map((w) => w);
    await finish(sender);

    // The receiver C is another device: the sender's records leave the shared store first.
    await clearAllInviteLinks();
    const receiver = await ready({ own: C, roster: { admins: [A, B, C], members: [A, B, C] } });
    let delivered = 0;
    for (const wrap of sentWraps) { await receiver.deliver(A, JSON.parse(wrap.rumor.content) as AdminMessage, wrap.rumor.id); delivered += 1; }
    expect(delivered).toBe(wraps.length);
    expect(await snapshot(receiver.session, C)).toEqual(expected);
    await finish(receiver);
  }, 120_000);

  it('stubs travel as identity and dates only and are never re-dated by the receiver', async () => {
    const sender = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    const stubExpiry = now - DAY_MS - 1234;
    await saveInviteLink(buildExpiredStub({ nonce: nonce(5), groupId: GROUP, ownerPubkey: A, createdAt: stubExpiry - DAY_MS, expiresAt: stubExpiry, makerPubkey: B }));
    await promote(sender, { admins: [A, B, C] });
    const sent = sender.wraps.map((w) => w);
    const expected = await snapshot(sender.session, A);
    expect(expected.stubs).toHaveLength(1);
    expect(JSON.stringify(sent.map((w) => w.rumor.content))).not.toMatch(/privateKey|relays/);
    await finish(sender);

    await clearAllInviteLinks();
    const receiver = await ready({ own: C, roster: { admins: [A, B, C], members: [A, B, C] } });
    for (const wrap of sent) await receiver.deliver(A, JSON.parse(wrap.rumor.content) as AdminMessage, wrap.rumor.id);
    expect((await snapshot(receiver.session, C)).stubs).toEqual(expected.stubs);
    // delivering it again, much later, does not re-date it
    for (const wrap of sent) await receiver.deliver(A, JSON.parse(wrap.rumor.content) as AdminMessage, `again-${wrap.rumor.id}`);
    expect((await snapshot(receiver.session, C)).stubs).toEqual(expected.stubs);
    await finish(receiver);
  });
});

describe('AC-HAND-1: two handovers merge as a union, and a repeat or a different order changes nothing', () => {
  /** A handover as another admin would build it: the real builder over that admin\'s in-memory state. */
  async function handoverOf(maker: string, links: number[], tombs: Array<{ kind: 'deleted' | 'denied' | 'approved'; n: number; requester?: string }>): Promise<LinkHandoverMessage[]> {
    const lapse = expiry();
    const builder = createHandoverBuilder({
      ownPubkey: maker,
      // both admins hold the SAME replicated records (maker B), as co-admins do
      links: { loadGroup: async () => links.map((n) => ownLink(n, { ownerPubkey: maker, makerPubkey: B })) },
      tombstones: { listForHandover: async () => tombs.map((t) => ({ kind: t.kind, groupId: GROUP, nonce: nonce(t.n), ...(t.requester ? { requester: t.requester } : {}), expiresAt: lapse })) },
      isSettledApproval: () => true,
      now: () => Date.now(),
    });
    return (await builder.build(GROUP)).messages;
  }

  async function receiverState(order: Array<[string, LinkHandoverMessage]>, repeat = false) {
    await clearAllInviteLinks();
    await clearLinkAdmissionStateForGroup(A, GROUP);
    const receiver = await ready({ own: A, roster: { admins: [A, B, D], members: [A, B, D] } });
    let id = 0;
    for (const [author, message] of order) await receiver.deliver(author, message, `h-${id++}`);
    const first = await snapshot(receiver.session, A);
    if (repeat) {
      for (const [author, message] of order) await receiver.deliver(author, message, `h-${id++}`);
      expect(await snapshot(receiver.session, A)).toEqual(first);
    }
    await finish(receiver);
    return first;
  }

  it('merge(P1, P2) equals the union, equals merge(P2, P1), and is unchanged by receiving either handover twice', async () => {
    // P1 (from B) and P2 (from D) overlap on link 2 and tombstone 9; link 4 is deleted by P2 (deletion wins).
    const p1 = await handoverOf(B, [1, 2, 4], [{ kind: 'denied', n: 1, requester: REQUESTER }, { kind: 'deleted', n: 9 }]);
    const p2 = await handoverOf(D, [2, 3], [{ kind: 'deleted', n: 4 }, { kind: 'deleted', n: 9 }, { kind: 'approved', n: 2, requester: D }]);
    const forward = await receiverState([...p1.map((m): [string, LinkHandoverMessage] => [B, m]), ...p2.map((m): [string, LinkHandoverMessage] => [D, m])], true);
    const backward = await receiverState([...p2.map((m): [string, LinkHandoverMessage] => [D, m]), ...p1.map((m): [string, LinkHandoverMessage] => [B, m])], true);
    expect(backward).toEqual(forward);
    expect(forward.links.map((l) => l.nonce)).toEqual([nonce(1), nonce(2), nonce(3)]);
    expect(forward.tombstones.map((t) => `${t.kind}:${t.nonce}:${t.requester ?? ''}`).sort()).toEqual([
      `approved:${nonce(2)}:${D}`, `denied:${nonce(1)}:${REQUESTER}`, `deleted:${nonce(4)}:`, `deleted:${nonce(9)}:`,
    ].sort());
  }, 60_000);

  it('a stale handover cannot re-date a held link or overwrite it with another key (insert-only)', async () => {
    const receiver = await ready({ own: A, roster: { admins: [A, B, D], members: [A, B, D] } });
    const first = await handoverOf(B, [1], []);
    await receiver.deliver(B, first[0], 'one');
    const held = (await getInviteLink(nonce(1)))!;
    const forged = JSON.parse(JSON.stringify(first[0])) as LinkHandoverMessage;
    forged.links[0].privateKey = 'ab'.repeat(32);
    forged.links[0].expiresAt += 1000;
    await receiver.deliver(D, forged, 'two');
    expect(await getInviteLink(nonce(1))).toEqual(held);
    await finish(receiver);
  });
});

describe('AC-RECV-8: requests on expired links are not handed over (live links only)', () => {
  it('an expired link travels as a stub with no key and no relays; the receiver opens nothing and gets no row; the sender keeps its undecided row', async () => {
    const sender = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    await saveInviteLink(ownLink(2, { createdAt: now - 2 * DAY_MS, expiresAt: now - DAY_MS }));
    await putPendingJoinRequest(A, { pubkeyHex: REQUESTER, nonce: nonce(2), groupId: GROUP, receivedAt: now - DAY_MS - 5, eventId: 'row-expired' });
    await promote(sender, { admins: [A, B, C] });
    const wraps = sender.wraps.map((w) => w);
    const { links, stubs } = union(handoversTo(sender, C));
    expect(links.map((l) => l.nonce)).toEqual([nonce(1)]);
    expect(stubs.map((s) => s.nonce)).toEqual([nonce(2)]);
    expect(JSON.stringify(wraps.map((w) => w.rumor.content))).not.toContain('row-expired');
    expect(JSON.stringify(wraps.map((w) => w.rumor.content))).not.toContain(REQUESTER);
    // the admin who already had the row keeps seeing it
    expect((await sender.session.visiblePendingRequests(GROUP)).map((r) => r.eventId)).toEqual(['row-expired']);
    await finish(sender);

    await clearAllInviteLinks();
    await clearAllPendingJoinRequests();
    const receiver = await ready({ own: C, roster: { admins: [A, B, C], members: [A, B, C] } });
    for (const wrap of wraps) await receiver.deliver(A, JSON.parse(wrap.rumor.content) as AdminMessage, wrap.rumor.id);
    expect((await getInviteLink(nonce(2)))?.expiredStub).toBe(true);
    expect((await getInviteLink(nonce(2)))?.privateKey).toBeUndefined();
    expect(await receiver.session.visiblePendingRequests(GROUP)).toEqual([]);
    await vi.waitFor(() => expect(receiver.session.linkKeyReceive.activeNonces()).toEqual([nonce(1)]));
    expect(receiver.linkKeyNets.nets).toHaveLength(1);
    await finish(receiver);
  });
});

describe('N-S4: only SETTLED approval tombstones are handed over', () => {
  it('an approval whose confirmation timer is armed is withheld, a denial is not, and the approval travels once the requester is a member', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    // B approved REQUESTER: A ingests it, REQUESTER holds no leaf, so the confirmation timer is armed (AC-ADM-3).
    await t.deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, outcome: 'approved' }, 'approve-1');
    await t.deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(1), requester: D, outcome: 'denied' }, 'deny-1');
    expect(t.session.isSettledApproval(GROUP, nonce(1), REQUESTER)).toBe(false);

    await promote(t, { admins: [A, B, C] });
    const first = union(handoversTo(t, C)).tombstones;
    expect(first.map((x) => x.kind)).toEqual(['denied']);

    // REQUESTER's Add is observed: the timer is cancelled, the approval is final.
    t.roster.members = [A, B, C, REQUESTER];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    expect(t.session.isSettledApproval(GROUP, nonce(1), REQUESTER)).toBe(true);
    // D (a fresh admin) is promoted now: the approval is part of its handover.
    t.roster.members = [A, B, C, REQUESTER, D];
    await promote(t, { admins: [A, B, C, D] });
    expect(union(handoversTo(t, D)).tombstones.map((x) => `${x.kind}:${'requester' in x ? x.requester : ''}`).sort()).toEqual([`approved:${REQUESTER}`, `denied:${D}`].sort());
    await finish(t);
  });
});

describe('N-S4 durable evidence: an observed Add outlives the requester and a restart (AC-ADM-11 after approve, observe, remove)', () => {
  const approvedTo = (t: Harness, to: string) => union(handoversTo(t, to)).tombstones.filter((x) => x.kind === 'approved').map((x) => ('requester' in x ? x.requester : ''));
  /** B approved REQUESTER on link 1; A ingests it (timer armed), then the Add is observed. */
  async function approveAndObserve(t: Harness) {
    await saveInviteLink(ownLink(1));
    await t.deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, outcome: 'approved' }, 'approve-1');
    t.roster.members = [A, B, C, REQUESTER];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    expect(t.session.isSettledApproval(GROUP, nonce(1), REQUESTER)).toBe(true);
  }

  it('approve, observe the Add, remove the requester, promote: the approval tombstone is in the handover', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await approveAndObserve(t);
    t.roster.members = [A, B, C]; // the requester is removed while the link is live
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await promote(t, { admins: [A, B, C] });
    expect(approvedTo(t, C)).toEqual([REQUESTER]);
    expect((await t.session.tombstoneStore.listForHandover(GROUP)).find((x) => x.kind === 'approved')?.addObserved).toBe(true);
    await finish(t);
  });

  it('the same across a restart between the observed Add and the removal', async () => {
    const first = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await approveAndObserve(first);
    await finish(first);
    // restart: the requester was removed in the meantime, this session never saw the Add
    const second = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    expect(second.session.isSettledApproval(GROUP, nonce(1), REQUESTER)).toBe(false); // session evidence alone is gone
    await promote(second, { admins: [A, B, C] });
    expect(approvedTo(second, C)).toEqual([REQUESTER]);
    await finish(second);
  });

  it('negative (N-S4 stays): approve, restart before the Add was observed, no leaf: not settled, not handed over', async () => {
    const first = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    await first.deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, outcome: 'approved' }, 'approve-1');
    expect((await first.session.tombstoneStore.listForHandover(GROUP)).find((x) => x.kind === 'approved')?.addObserved).not.toBe(true);
    await finish(first);
    const second = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    expect(second.session.isSettledApproval(GROUP, nonce(1), REQUESTER)).toBe(false);
    await promote(second, { admins: [A, B, C] });
    expect(approvedTo(second, C)).toEqual([]);
    await finish(second);
  });

  it('a late or redelivered approval after observe + remove arms no timer, and a timer armed before the flag was written restores nothing (AC-ADM-11)', async () => {
    const timers: Array<{ fn: () => void; cleared: boolean }> = [];
    const confirmation = { timers: { setTimeout: (fn: () => void) => { const h = { fn, cleared: false }; timers.push(h); return h; }, clearTimeout: (h: unknown) => { (h as { cleared: boolean }).cleared = true; } } };
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] }, confirmation });
    await approveAndObserve(t);
    t.roster.members = [A, B, C];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    const armed = timers.length;
    await t.deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, outcome: 'approved' }, 'approve-late');
    expect(timers.length).toBe(armed); // flagged: nothing armed
    // a timer armed by another path before the flag was persisted: the restore re-checks the flag
    await t.session.tombstoneStore.add({ kind: 'approved', groupId: GROUP, nonce: nonce(2), requester: REQUESTER, expiresAt: LAPSE });
    await t.deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(2), requester: REQUESTER, outcome: 'approved' }, 'approve-2');
    expect(timers.length).toBe(armed + 1);
    await t.session.tombstoneStore.markAddObserved(GROUP, nonce(2), REQUESTER);
    for (const h of timers.filter((x) => !x.cleared)) { h.cleared = true; h.fn(); }
    await t.jobs.idle();
    await new Promise((resolve) => setTimeout(resolve, 100)); // the restore runs detached from the timer: let it finish
    await vi.waitFor(async () => expect((await t.session.tombstoneStore.listForHandover(GROUP)).filter((x) => x.kind === 'approved').map((x) => x.addObserved)).toEqual([true, true]));
    await finish(t);
  });

  it('an admin that learns the admission only by seeing the Add (no approval received) flags its tombstone: handed over after a removal', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    await putPendingJoinRequest(A, { pubkeyHex: REQUESTER, nonce: nonce(1), groupId: GROUP, receivedAt: now, eventId: 'row-1' });
    t.roster.members = [A, B, C, REQUESTER];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    expect((await t.session.tombstoneStore.listForHandover(GROUP)).find((x) => x.kind === 'approved')?.addObserved).toBe(true);
    t.roster.members = [A, B, C];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await promote(t, { admins: [A, B, C] });
    expect(approvedTo(t, C)).toEqual([REQUESTER]);
    await finish(t);
  });

  it('an approval that arrives AFTER the Add was seen (no local row, no earlier flag) is flagged on receipt', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await saveInviteLink(ownLink(1));
    t.roster.members = [A, B, C, REQUESTER]; // the Add is observed first: no tombstone exists yet, nothing to flag
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.deliver(B, { type: 'request-resolved', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, outcome: 'approved' }, 'approve-after-add');
    expect((await t.session.tombstoneStore.listForHandover(GROUP)).find((x) => x.kind === 'approved')?.addObserved).toBe(true);
    await finish(t);
  });

  it('a handover-received approval keeps its flag across a restart: the restarted session still hands it over', async () => {
    const first = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await first.deliver(B, { type: 'link-handover', groupId: GROUP, links: [], stubs: [], tombstones: [{ kind: 'approved', nonce: nonce(2), requester: REQUESTER, expiresAt: LAPSE }] }, 'vouch');
    expect((await first.session.tombstoneStore.listForHandover(GROUP)).find((x) => x.kind === 'approved')?.addObserved).toBe(true);
    await finish(first);
    const second = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await promote(second, { admins: [A, B, C] });
    expect(approvedTo(second, C)).toEqual([REQUESTER]);
    await finish(second);
  });

  it('a tombstone row written before the flag existed (no addObserved) reads as not observed', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await t.session.tombstoneStore.add({ kind: 'approved', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, expiresAt: LAPSE });
    const stored = (await t.session.tombstoneStore.listForHandover(GROUP))[0];
    expect('addObserved' in stored).toBe(false);
    expect(t.session.isSettledApproval(GROUP, nonce(1), REQUESTER, stored.addObserved === true)).toBe(false);
    await finish(t);
  });
});

describe('AC-HAND-1 + N-S12: the promotion edge and the recipients are the ACTIVE admins, never the raw listed ones', () => {
  it('an admin that becomes LISTED but holds no leaf is no promotion edge and receives no wrap; once it holds a leaf it receives exactly one handover', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B], listed: [A, B] } });
    await saveInviteLink(ownLink(1));
    // C is added to the raw list while it holds no leaf (a Welcome not accepted yet): the raw list changed, the active one did not
    t.roster.listed = [A, B, C];
    await promote(t, { admins: [A, B] });
    expect(t.wraps.filter((w) => w.to === C)).toEqual([]);
    expect(t.wraps).toEqual([]);
    // C accepts its Welcome: it holds a leaf and is an active admin now
    t.roster.members = [A, B, C];
    await promote(t, { admins: [A, B, C] });
    expect(handoversTo(t, C)).toHaveLength(1);
    expect(t.wraps.filter((w) => w.to === C)).toHaveLength(1);
    await finish(t);
  });
});

describe('N-S4 restart: an approval is vouched for only on evidence from THIS session', () => {
  it('a stale approval tombstone of a non-member (left from before a restart) is omitted; one that arrived by handover, or whose requester is a member, is carried', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C, D] } });
    const STALE = 'f3'.repeat(32);
    // written straight into the store: no timer, no member evidence, no handover origin = what a restart leaves behind
    await t.session.tombstoneStore.add({ kind: 'approved', groupId: GROUP, nonce: nonce(1), requester: STALE, expiresAt: LAPSE });
    expect(t.session.isSettledApproval(GROUP, nonce(1), STALE)).toBe(false);
    // vouched for by another admin's handover
    await t.deliver(B, { type: 'link-handover', groupId: GROUP, links: [], stubs: [], tombstones: [{ kind: 'approved', nonce: nonce(2), requester: STALE, expiresAt: LAPSE }] }, 'vouch');
    // the requester holds a leaf
    await t.session.tombstoneStore.add({ kind: 'approved', groupId: GROUP, nonce: nonce(3), requester: D, expiresAt: LAPSE });
    await promote(t, { admins: [A, B, C] });
    const carried = union(handoversTo(t, C)).tombstones.map((x) => `${x.nonce === nonce(2) ? 'handover' : 'member'}:${'requester' in x ? x.requester : ''}`).sort();
    expect(carried).toEqual([`handover:${STALE}`, `member:${D}`].sort());
    await finish(t);
  });
});

describe('AC-HAND-2(b): co-promoted admins do not cancel each other\'s wait', () => {
  it('an admin promoted in the SAME change sends no handover to the other new admin, but still arms its own wait', async () => {
    const timers = { list: [] as Array<{ live: boolean }>, api: { setTimeout: (_fn: () => void, _ms: number) => { const x = { live: true }; timers.list.push(x); return x; }, clearTimeout: (h: unknown) => { (h as { live: boolean }).live = false; } } };
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B, C] }, handoverSync: { timers: timers.api } });
    await promote(t, { admins: [A, B, C] });
    expect(handoversTo(t, C)).toEqual([]);
    expect(timers.list.filter((x) => x.live)).toHaveLength(1);
    await finish(t);
  });
});

describe('AC-HAND-6: delivery is best effort per recipient and never rolls back the local effect', () => {
  it('one admin whose delivery fails does not stop the other, the failure is reported by reason code only, and the sender keeps everything', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C, D] }, failTo: new Set([C]) });
    await saveInviteLink(ownLink(1));
    await t.session.tombstoneStore.add({ kind: 'deleted', groupId: GROUP, nonce: nonce(7), expiresAt: expiry() });
    await promote(t, { admins: [A, B, C, D] });

    expect(handoversTo(t, D)).toHaveLength(1);
    expect(handoversTo(t, C)).toEqual([]);
    expect(await getInviteLink(nonce(1))).toBeDefined();
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(7))).toBe(true);
    const onError = t.deps.onError as unknown as { mock: { calls: unknown[][] } };
    const reported = onError.mock.calls.map(([error]) => `${(error as Error).message}|${(error as { code?: string }).code}`);
    expect(reported).toContain('handover delivery failed|publish-refused');
    expect(JSON.stringify(reported)).not.toContain(KEY);
    expect(JSON.stringify(reported)).not.toContain(nonce(1));
    await finish(t);
  });
});
