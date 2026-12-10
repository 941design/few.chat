// @vitest-environment node
/**
 * S5 sync through the REAL composition root: the three automatic `link-sync-request` triggers of AC-HAND-2 (a) never synced,
 * (b) no handover within HANDOVER_WAIT_MS after the own promotion, (c) session start and relay reconnect at most once per
 * SYNC_MIN_INTERVAL_MS, the answer to a sync request (`sendTo` a handover, rate limited, launched from the session queue and
 * never awaited inside the inbound chain), AC-HAND-5 (a request published before the promotion is visible after the handover,
 * without a reload) with the link-key backfill of the newly obtained key, and AC-HAND-6(c) (an admin that missed a
 * `link-created` holds the link after its next session start). Only the library client and the relay transport are doubled.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, clearAllInviteLinks, getInviteLink, saveInviteLink, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, loadAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import type { AdminMessage, LinkHandoverMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { clearAllLinkKeySeen } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { useUnreadCounts } from '@/src/lib/unreadStore';
import { SYNC_ANSWER_MIN_INTERVAL_MS } from '@/src/lib/marmot/linkAdmission/handoverSync';
import { A, B, GROUP, setup } from './helpers/sessionHarness';
import { buildWrap } from './helpers/linkKeyWraps';

// `useUnreadCounts` reads the unread store through React's external-store hook; outside a component the snapshot is read directly.
vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }));

const C = 'c3'.repeat(32);
const WAIT = 60_000;
const MIN_INTERVAL = 10 * 60_000;
const ANSWER_INTERVAL = SYNC_ANSWER_MIN_INTERVAL_MS;
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const startedAt = Date.now();

function keyedLink(n: number, over: Partial<InviteLink> = {}): { link: InviteLink; pubkey: string } {
  const secret = generateSecretKey();
  return {
    pubkey: getPublicKey(secret),
    link: { nonce: nonce(n), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 1000, expiresAt: startedAt - 1000 + DAY_MS, usageCount: 0, expiryNotified: true, expiryAcknowledged: true, muted: false, privateKey: bytesToHex(secret), relays: ['wss://link-only.example'], makerPubkey: B, ...over },
  };
}
const wireOf = (link: InviteLink) => ({ nonce: link.nonce, createdAt: link.createdAt, expiresAt: link.expiresAt, makerPubkey: link.makerPubkey as string, privateKey: link.privateKey as string, relays: link.relays as string[] });
const handover = (links: InviteLink[] = []): LinkHandoverMessage => ({ type: 'link-handover', groupId: GROUP, links: links.map(wireOf), stubs: [], tombstones: [] });

/** Manual timers: nothing waits in real time. */
function manualTimers() {
  const list: Array<{ fn: () => void; live: boolean; ms: number }> = [];
  return {
    api: {
      setTimeout: (fn: () => void, ms: number) => { const timer = { fn, live: true, ms }; list.push(timer); return timer; },
      clearTimeout: (handle: unknown) => { (handle as { live: boolean }).live = false; },
    },
    pending: () => list.filter((t) => t.live),
    fire: () => { for (const timer of list) if (timer.live) { timer.live = false; timer.fn(); } },
  };
}

beforeEach(async () => {
  for (const account of [A, B, C]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllLinkKeySeen();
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
const ofType = <T extends AdminMessage['type']>(t: Harness, to: string, type: T) => adminMessagesTo(t, to).filter((m): m is Extract<AdminMessage, { type: T }> => m.type === type);
const settle = async (t: Harness) => { await t.jobs.idle(); await t.session.handoverSync.idle(); await t.jobs.idle(); };
const sync = async (t: Harness) => { await t.session.syncOverlay(t.group as unknown as MarmotGroup); await settle(t); };

describe('(a) never synced on this device (AC-HAND-2(a))', () => {
  it('a fresh account that administers a group asks its co-admins at session start; one wrap, addressed to the other admin only, no MLS send', async () => {
    const decisions: unknown[] = [];
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, handoverSync: { onDecision: (d) => decisions.push(d) } });
    await t.session.start();
    await settle(t);
    expect(t.wraps.map((w) => w.to)).toEqual([B]);
    expect(ofType(t, B, 'link-sync-request')).toEqual([{ type: 'link-sync-request', groupId: GROUP }]);
    expect(decisions).toEqual([{ groupId: GROUP, reason: 'never-synced', outcome: 'sent' }]);
    expect(t.group.send).not.toHaveBeenCalled();
    await finish(t);
  });

  it('an account that holds state still asks once at session start (trigger (c)), under the plain session-start reason', async () => {
    const decisions: unknown[] = [];
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, handoverSync: { onDecision: (d) => decisions.push(d) } });
    await saveInviteLink(keyedLink(1).link);
    await t.session.start();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toHaveLength(1);
    expect(decisions).toEqual([{ groupId: GROUP, reason: 'session-start', outcome: 'sent' }]);
    await finish(t);
  });

  it('an account that does not administer the group asks nobody, at start or on a reconnect', async () => {
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B] } });
    await t.session.start();
    await settle(t);
    t.recoverRelays();
    await settle(t);
    expect(t.wraps).toEqual([]);
    await finish(t);
  });
});

describe('(b) no handover within HANDOVER_WAIT_MS after the own promotion (AC-HAND-2(b))', () => {
  it('asks once the wait ran out, from the session queue; the timer callback itself sends nothing', async () => {
    const timers = manualTimers();
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B] }, handoverSync: { timers: timers.api, handoverWaitMs: WAIT } });
    t.roster.admins = [A, B];
    await sync(t);
    expect(timers.pending().map((x) => x.ms)).toEqual([WAIT]);
    expect(t.wraps).toEqual([]);
    timers.fire();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toEqual([{ type: 'link-sync-request', groupId: GROUP }]);
    await finish(t);
  });

  it('a handover that arrives within the wait cancels it', async () => {
    const timers = manualTimers();
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B] }, handoverSync: { timers: timers.api, handoverWaitMs: WAIT } });
    t.roster.admins = [A, B];
    await sync(t);
    expect(timers.pending()).toHaveLength(1);
    await t.deliver(B, handover(), 'handover-1');
    await settle(t);
    expect(timers.pending()).toHaveLength(0);
    timers.fire();
    await settle(t);
    expect(t.wraps).toEqual([]);
    await finish(t);
  });

  it('a handover that was PARKED before the promotion was ingested and is applied by that very admin-list change cancels the wait too', async () => {
    const timers = manualTimers();
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B] }, handoverSync: { timers: timers.api, handoverWaitMs: WAIT } });
    await t.deliver(B, handover(), 'early-handover');
    t.roster.admins = [A, B];
    await sync(t);
    expect(timers.pending()).toHaveLength(0);
    await finish(t);
  });

  it('a demotion before the wait ran out cancels it', async () => {
    const timers = manualTimers();
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B] }, handoverSync: { timers: timers.api, handoverWaitMs: WAIT } });
    t.roster.admins = [A, B];
    await sync(t);
    t.roster.admins = [B];
    await sync(t);
    expect(timers.pending()).toHaveLength(0);
    await finish(t);
  });
});

describe('(c) session start and relay reconnect, at most once per SYNC_MIN_INTERVAL_MS per group (AC-HAND-2(c))', () => {
  it('reconnects inside the interval are limited; one past it asks again', async () => {
    let clock = 1_000_000;
    const decisions: Array<{ reason: string; outcome: string }> = [];
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, handoverSync: { now: () => clock, syncMinIntervalMs: MIN_INTERVAL, onDecision: (d) => decisions.push(d as never) } });
    await saveInviteLink(keyedLink(1).link);
    await t.session.start();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toHaveLength(1);

    clock += 1000;
    t.recoverRelays();
    t.recoverRelays();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toHaveLength(1);
    expect(decisions.filter((d) => d.reason === 'relay-reconnect').every((d) => d.outcome === 'rate-limited')).toBe(true);

    clock += MIN_INTERVAL;
    t.recoverRelays();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toHaveLength(2);
    await finish(t);
  });

  it('the production relay-recovery signal is subscribed, and detached when the session is disposed', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    expect(t.relayListeners()).toHaveLength(1);
    expect(t.relayListeners()[0].signal.aborted).toBe(false);
    await finish(t);
    expect(t.relayListeners()[0].signal.aborted).toBe(true);
    const before = t.wraps.length;
    t.recoverRelays();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(t.wraps.length).toBe(before);
  });
});

describe('relay reconnect before the session-start hooks ran (the service gate)', () => {
  it('a reconnect before start sends nothing; after start a reconnect past the interval triggers a sync request', async () => {
    let clock = 9_000_000;
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, handoverSync: { now: () => clock, syncMinIntervalMs: MIN_INTERVAL } });
    t.recoverRelays();
    await settle(t);
    expect(t.wraps).toEqual([]);
    await t.session.start();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toHaveLength(1);
    clock += MIN_INTERVAL;
    t.recoverRelays();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toHaveLength(2);
    await finish(t);
  });
});

describe('AC-HAND-6(c): an admin that missed a link-created holds the link after its next session start', () => {
  it('session start asks, the co-admin\'s handover brings the missed link, and its key starts listening', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    const known = keyedLink(1);
    const missed = keyedLink(2);
    await saveInviteLink(known.link);
    await t.session.start();
    await settle(t);
    expect(ofType(t, B, 'link-sync-request')).toHaveLength(1);
    expect(await getInviteLink(nonce(2), A)).toBeUndefined();

    // B answers (its own state holds both links): the handover reaches A through the real inbound handler.
    await t.deliver(B, handover([known.link, missed.link]), 'answer-1');
    await settle(t);
    expect((await getInviteLink(nonce(2), A))?.privateKey).toBe(missed.link.privateKey);
    await vi.waitFor(() => expect(t.session.linkKeyReceive.activeNonces().sort()).toEqual([nonce(1), nonce(2)]));
    await finish(t);
  });
});

describe('AC-HAND-5: a request published before the promotion is visible after the handover, without a reload', () => {
  it('the handover brings the link, the key starts listening and BACKFILLS, and the pending row, its bell and the visible list appear', async () => {
    const t = await ready({ own: A, roster: { admins: [B], members: [A, B] } });
    const { link, pubkey } = keyedLink(7);
    // The requester published BEFORE A was promoted: the wrap sits on the link's relay.
    const request = buildWrap({ linkPubkey: pubkey, nonce: link.nonce, requesterName: 'Rae' });
    t.linkKeyNets.store.push(request.wrap);
    // B's handover arrives first (A is only a member: parked), then the promotion is ingested.
    await t.deliver(B, handover([link]), 'handover-early');
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(t.session.linkKeyReceive.activeNonces()).toEqual([]);
    const changed = t.deps.onJoinRequestsChanged as unknown as ReturnType<typeof vi.fn>;
    changed.mockClear();
    const badgeBefore = useUnreadCounts().joinRequests[GROUP] ?? 0;

    t.roster.admins = [A, B];
    await sync(t);

    await vi.waitFor(async () => expect((await t.session.visiblePendingRequests(GROUP)).map((r) => r.pubkeyHex)).toEqual([request.requester]));
    expect(await t.session.visiblePendingRequests(GROUP)).toMatchObject([{ nonce: link.nonce, nickname: 'Rae', eventId: request.rumorId }]);
    expect(changed).toHaveBeenCalledWith(GROUP);
    expect(useUnreadCounts().joinRequests[GROUP] ?? 0).toBe(badgeBefore + 1);
    // The backfill of the NEWLY obtained key is what read the old wrap: a request of the link relay set, from before its creation
    const net = t.linkKeyNets.nets[0];
    expect(net.relays).toEqual(['wss://link-only.example']);
    expect(net.requests.length).toBeGreaterThan(0);
    expect(net.requests.flat().every((f) => f.since !== undefined && f.since <= Math.floor(link.createdAt / 1000) - 2 * 86_400 + 1)).toBe(true);
    await finish(t);
  });
});

describe('answering a link-sync-request (AC-HAND-2)', () => {
  it('answers the asker with ONE sendTo handover of its state, from the session queue, and never answers a non-admin', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    const mine = keyedLink(1, { makerPubkey: A });
    await saveInviteLink(mine.link);
    await t.deliver(B, { type: 'link-sync-request', groupId: GROUP }, 'ask-1');
    await settle(t);
    const answers = ofType(t, B, 'link-handover');
    expect(answers).toHaveLength(1);
    expect(answers[0].links.map((l) => l.nonce)).toEqual([nonce(1)]);
    expect(t.wraps.map((w) => w.to)).toEqual([B]);

    // C is a member but no admin: its request is parked by the inbound handler, never answered
    const before = t.wraps.length;
    await t.deliver(C, { type: 'link-sync-request', groupId: GROUP }, 'ask-c');
    await settle(t);
    expect(t.wraps.length).toBe(before);
    expect(t.group.send).not.toHaveBeenCalled();
    await finish(t);
  });

  it('the answer is rate limited per (group, asker): a flood is answered once per interval, a request after the interval is answered again', async () => {
    let clock = 5_000_000;
    const decisions: Array<{ side?: string; outcome: string }> = [];
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, handoverSync: { now: () => clock, syncAnswerMinIntervalMs: ANSWER_INTERVAL, onDecision: (d) => decisions.push(d as never) } });
    await saveInviteLink(keyedLink(1, { makerPubkey: A }).link);
    for (let i = 0; i < 5; i += 1) await t.deliver(B, { type: 'link-sync-request', groupId: GROUP }, `ask-${i}`);
    await settle(t);
    expect(ofType(t, B, 'link-handover')).toHaveLength(1);
    expect(decisions.filter((d) => d.side === 'answer' && d.outcome === 'rate-limited')).toHaveLength(4);

    clock += ANSWER_INTERVAL;
    await t.deliver(B, { type: 'link-sync-request', groupId: GROUP }, 'ask-later');
    await settle(t);
    expect(ofType(t, B, 'link-handover')).toHaveLength(2);
    await finish(t);
  });

  it('INBOUND PORT NEVER AWAITS ITS WORK: with every send held on the network, the inbound handler still resolves', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, holdSends: () => gate });
    await saveInviteLink(keyedLink(1, { makerPubkey: A }).link);
    const outcome = await Promise.race([
      Promise.resolve(t.deliver(B, { type: 'link-sync-request', groupId: GROUP }, 'ask-1')).then(() => 'resolved'),
      new Promise<string>((resolve) => setTimeout(() => resolve('deadlocked'), 1500)),
    ]);
    expect(outcome).toBe('resolved');
    // a later inbound message is still processed while the answer is stuck on the network
    await t.deliver(B, handover([keyedLink(2).link]), 'handover-while-held');
    expect(await getInviteLink(nonce(2), A)).toBeDefined();
    expect(t.wraps).toEqual([]);
    release();
    await settle(t);
    expect(ofType(t, B, 'link-handover')).toHaveLength(1);
    await finish(t);
  });

  it('the answer is sent OUTSIDE the library frame (inside it sendInboxRumor rejects reentrant)', async () => {
    const frame = { live: false };
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, frame });
    await saveInviteLink(keyedLink(1, { makerPubkey: A }).link);
    frame.live = true;
    const delivering = t.deliver(B, { type: 'link-sync-request', groupId: GROUP }, 'ask-1');
    await delivering;
    frame.live = false;
    await settle(t);
    expect(ofType(t, B, 'link-handover')).toHaveLength(1);
    await finish(t);
  });

  it('answering twice is harmless: a receiver that gets the same answer twice is unchanged', async () => {
    const sender = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(keyedLink(1, { makerPubkey: A }).link);
    await sender.deliver(B, { type: 'link-sync-request', groupId: GROUP }, 'ask-1');
    await settle(sender);
    const answer = sender.wraps.find((w) => w.to === B)!;
    await finish(sender);
    await clearAllInviteLinks();
    const receiver = await ready({ own: B, roster: { admins: [A, B], members: [A, B] } });
    await receiver.deliver(A, JSON.parse(answer.rumor.content) as AdminMessage, 'a1');
    const once = await getInviteLink(nonce(1), A);
    await receiver.deliver(A, JSON.parse(answer.rumor.content) as AdminMessage, 'a2');
    expect(await getInviteLink(nonce(1), A)).toEqual(once);
    await finish(receiver);
  });
});
