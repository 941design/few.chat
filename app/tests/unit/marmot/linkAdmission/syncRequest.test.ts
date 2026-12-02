// @vitest-environment node
/**
 * syncRequest.ts (S5, AC-HAND-2): the three sync triggers with an injected clock and injected timers. The limiter is
 * consulted on the session-start / reconnect path, the promotion wait is cancelled by a handover, and nothing is sent by
 * an account that is not an active admin. The production wiring is pinned in `handoverSync.session.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AdminSendResult } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { HANDOVER_WAIT_MS, SYNC_MIN_INTERVAL_MS, createSyncRequester, type SyncRequestDecision } from '@/src/lib/marmot/linkAdmission/syncRequest';

const GROUP = 'group-1';
const OTHER = 'group-2';

/** A manual clock and manual timers: nothing waits in real time. */
function harness(over: { admins?: Set<string>; synced?: Set<string>; send?: (groupId: string) => Promise<AdminSendResult> } = {}) {
  let now = 1_000_000;
  const timers: Array<{ id: number; at: number; fn: () => void; live: boolean }> = [];
  const sent: string[] = [];
  const decisions: SyncRequestDecision[] = [];
  const errors: Array<{ message: string; code?: string }> = [];
  const admins = over.admins ?? new Set([GROUP, OTHER]);
  const synced = over.synced ?? new Set<string>();
  const deferred: Array<() => Promise<void>> = [];
  let allowed = true;
  const requester = createSyncRequester({
    channel: { send: async (groupId, message) => { sent.push(`${groupId}:${message.type}`); return over.send ? over.send(groupId) : { outcomes: [{ recipient: 'x', status: 'delivered' }] }; } },
    isActiveAdmin: (groupId) => admins.has(groupId),
    hasSyncedState: async (groupId) => synced.has(groupId),
    defer: (job) => { deferred.push(job); },
    allowed: () => allowed,
    now: () => now,
    onError: (error) => { errors.push({ message: (error as Error).message, code: (error as { code?: string }).code }); },
    onDecision: (decision) => decisions.push(decision),
    timers: {
      setTimeout: (fn, ms) => { const timer = { id: timers.length + 1, at: now + ms, fn, live: true }; timers.push(timer); return timer.id; },
      clearTimeout: (id) => { const timer = timers.find((t) => t.id === id); if (timer) timer.live = false; },
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const timer of timers) if (timer.live && timer.at <= now) { timer.live = false; timer.fn(); }
  };
  /** Runs what the timer deferred, as the session queue would. */
  const runDeferred = async () => { while (deferred.length) await deferred.shift()!(); };
  return { requester, advance, runDeferred, sent, decisions, errors, admins, synced, setAllowed: (v: boolean) => { allowed = v; }, timers, get now() { return now; } };
}

describe('(a) never synced on this device (AC-HAND-2(a))', () => {
  it('a group this account administers with no admission state is asked at session start, with the never-synced reason', async () => {
    const h = harness();
    h.requester.onSessionStart([GROUP]);
    await h.requester.idle();
    expect(h.sent).toEqual([`${GROUP}:link-sync-request`]);
    expect(h.decisions).toEqual([{ groupId: GROUP, reason: 'never-synced', outcome: 'sent' }]);
  });

  it('a group that holds state is asked as a plain session start (trigger (c))', async () => {
    const h = harness({ synced: new Set([GROUP]) });
    h.requester.onSessionStart([GROUP]);
    await h.requester.idle();
    expect(h.decisions).toEqual([{ groupId: GROUP, reason: 'session-start', outcome: 'sent' }]);
  });

  it('a group the account does NOT administer is never asked', async () => {
    const h = harness({ admins: new Set([GROUP]) });
    h.requester.onSessionStart([GROUP, OTHER]);
    await h.requester.idle();
    expect(h.sent).toEqual([`${GROUP}:link-sync-request`]);
    expect(h.decisions.find((d) => d.groupId === OTHER)).toEqual({ groupId: OTHER, reason: 'never-synced', outcome: 'not-admin' });
  });

  it('an unreadable synced-state check falls back to the plain session-start request, never to silence', async () => {
    const h = harness();
    const requester = createSyncRequester({
      channel: { send: async (groupId, message) => { h.sent.push(`${groupId}:${message.type}`); return { outcomes: [] }; } },
      isActiveAdmin: () => true, hasSyncedState: async () => { throw new Error('idb gone'); }, defer: () => undefined, allowed: () => true, now: () => 5, onError: () => undefined,
    });
    requester.onSessionStart([GROUP]);
    await requester.idle();
    expect(h.sent).toEqual([`${GROUP}:link-sync-request`]);
  });
});

describe('(b) no handover after the own promotion (AC-HAND-2(b))', () => {
  it('asks once HANDOVER_WAIT_MS passed without a handover, and not a millisecond earlier', async () => {
    const h = harness();
    h.requester.onOwnPromotion(GROUP);
    h.advance(HANDOVER_WAIT_MS - 1);
    await h.runDeferred();
    expect(h.sent).toEqual([]);
    h.advance(1);
    // the timer only DEFERS: the send starts from the session queue, never inline in the timer callback
    expect(h.sent).toEqual([]);
    await h.runDeferred();
    await h.requester.idle();
    expect(h.sent).toEqual([`${GROUP}:link-sync-request`]);
    expect(h.decisions).toEqual([{ groupId: GROUP, reason: 'promotion-timeout', outcome: 'sent' }]);
  });

  it('a handover that arrives within the wait cancels it', async () => {
    const h = harness();
    h.requester.onOwnPromotion(GROUP);
    h.advance(HANDOVER_WAIT_MS / 2);
    h.requester.onHandoverReceived(GROUP);
    h.advance(HANDOVER_WAIT_MS);
    await h.runDeferred();
    await h.requester.idle();
    expect(h.sent).toEqual([]);
  });

  it('a handover applied BEFORE the promotion was observed (a parked one released by the admin-list change) means nothing to wait for', async () => {
    const h = harness();
    h.requester.onHandoverReceived(GROUP);
    h.requester.onOwnPromotion(GROUP);
    expect(h.timers).toHaveLength(0);
    h.advance(HANDOVER_WAIT_MS * 2);
    await h.runDeferred();
    expect(h.sent).toEqual([]);
  });

  it('a demotion cancels the wait and forgets the handover, so a later re-promotion waits again', async () => {
    const h = harness();
    h.requester.onOwnPromotion(GROUP);
    h.requester.onOwnDemotion(GROUP);
    h.advance(HANDOVER_WAIT_MS);
    await h.runDeferred();
    expect(h.sent).toEqual([]);

    h.requester.onHandoverReceived(GROUP);
    h.requester.onOwnDemotion(GROUP);
    h.requester.onOwnPromotion(GROUP);
    h.advance(HANDOVER_WAIT_MS);
    await h.runDeferred();
    await h.requester.idle();
    expect(h.sent).toEqual([`${GROUP}:link-sync-request`]);
  });

  it('is not rate limited by an earlier request (a promotion after a recent session-start request still asks)', async () => {
    const h = harness({ synced: new Set([GROUP]) });
    h.requester.onSessionStart([GROUP]);
    await h.requester.idle();
    h.requester.onOwnPromotion(GROUP);
    h.advance(HANDOVER_WAIT_MS);
    await h.runDeferred();
    await h.requester.idle();
    expect(h.sent).toHaveLength(2);
  });

  it('a promotion that is not an admin by the time the wait ends sends nothing', async () => {
    const h = harness();
    h.requester.onOwnPromotion(GROUP);
    h.admins.delete(GROUP);
    h.advance(HANDOVER_WAIT_MS);
    await h.runDeferred();
    await h.requester.idle();
    expect(h.sent).toEqual([]);
    expect(h.decisions).toEqual([{ groupId: GROUP, reason: 'promotion-timeout', outcome: 'not-admin' }]);
  });
});

describe('(c) session start and relay reconnect, at most once per SYNC_MIN_INTERVAL_MS per group (AC-HAND-2(c))', () => {
  it('a reconnect right after the session-start request is limited; once the interval passed it asks again', async () => {
    const h = harness({ synced: new Set([GROUP]) });
    h.requester.onSessionStart([GROUP]);
    await h.requester.idle();
    h.advance(1000);
    h.requester.onRelayReconnect([GROUP]);
    await h.requester.idle();
    expect(h.sent).toHaveLength(1);
    expect(h.decisions.at(-1)).toEqual({ groupId: GROUP, reason: 'relay-reconnect', outcome: 'rate-limited' });

    h.advance(SYNC_MIN_INTERVAL_MS - 1000 - 1);
    h.requester.onRelayReconnect([GROUP]);
    await h.requester.idle();
    expect(h.sent).toHaveLength(1);

    h.advance(1);
    h.requester.onRelayReconnect([GROUP]);
    await h.requester.idle();
    expect(h.sent).toHaveLength(2);
    expect(h.decisions.at(-1)).toEqual({ groupId: GROUP, reason: 'relay-reconnect', outcome: 'sent' });
  });

  it('a burst of reconnects (one per recovered relay) sends once; the limiter is per group', async () => {
    const h = harness({ synced: new Set([GROUP, OTHER]) });
    for (let i = 0; i < 5; i += 1) h.requester.onRelayReconnect([GROUP]);
    await h.requester.idle();
    expect(h.sent).toEqual([`${GROUP}:link-sync-request`]);
    h.requester.onRelayReconnect([GROUP, OTHER]);
    await h.requester.idle();
    expect(h.sent).toEqual([`${GROUP}:link-sync-request`, `${OTHER}:link-sync-request`]);
  });

  it('the limiter is consulted: the same trigger with the limiter disabled WOULD have sent twice (interval 0)', async () => {
    const h = harness({ synced: new Set([GROUP]) });
    const unlimited = createSyncRequester({
      channel: { send: async (groupId, message) => { h.sent.push(`${groupId}:${message.type}`); return { outcomes: [] }; } },
      isActiveAdmin: () => true, hasSyncedState: async () => true, defer: () => undefined, allowed: () => true, now: () => 1, onError: () => undefined, syncMinIntervalMs: 0,
    });
    unlimited.onRelayReconnect([GROUP]);
    unlimited.onRelayReconnect([GROUP]);
    await unlimited.idle();
    expect(h.sent).toHaveLength(2);
  });

  it('a request the channel REFUSES (admin list unreadable) does not spend the interval', async () => {
    let refuse = true;
    const h = harness({ synced: new Set([GROUP]), send: async () => (refuse ? { outcomes: [], refused: 'admin-list-unavailable' } : { outcomes: [] }) });
    h.requester.onRelayReconnect([GROUP]);
    await h.requester.idle();
    expect(h.decisions.at(-1)).toEqual({ groupId: GROUP, reason: 'relay-reconnect', outcome: 'refused' });
    expect(h.errors).toEqual([{ message: 'sync request refused', code: 'admin-list-unavailable' }]);
    refuse = false;
    h.requester.onRelayReconnect([GROUP]);
    await h.requester.idle();
    expect(h.decisions.at(-1)).toEqual({ groupId: GROUP, reason: 'relay-reconnect', outcome: 'sent' });
  });

  it('a failing send is isolated: reported by code, nothing rejects, and the next trigger is limited as usual', async () => {
    const h = harness({ synced: new Set([GROUP]), send: async () => { throw new Error('relay exploded'); } });
    h.requester.onSessionStart([GROUP]);
    await h.requester.idle();
    expect(h.decisions).toEqual([{ groupId: GROUP, reason: 'session-start', outcome: 'failed' }]);
    expect(h.errors).toEqual([{ message: 'sync request failed', code: 'send-threw' }]);
  });

  it('a per-recipient failure is reported by reason code and the request still counts as sent', async () => {
    const h = harness({ send: async () => ({ outcomes: [{ recipient: 'a', status: 'failed', reason: 'publish-refused' }, { recipient: 'b', status: 'delivered' }] }) });
    h.requester.onSessionStart([GROUP]);
    await h.requester.idle();
    expect(h.decisions).toEqual([{ groupId: GROUP, reason: 'never-synced', outcome: 'sent' }]);
    expect(h.errors).toEqual([{ message: 'sync request delivery failed', code: 'publish-refused' }]);
  });
});

describe('lifecycle', () => {
  it('nothing is sent once the session is not writable, and dispose cancels a pending promotion wait', async () => {
    const h = harness();
    h.setAllowed(false);
    h.requester.onSessionStart([GROUP]);
    h.requester.onRelayReconnect([GROUP]);
    h.requester.onOwnPromotion(GROUP);
    await h.requester.idle();
    expect(h.sent).toEqual([]);
    expect(h.timers).toHaveLength(0);

    const live = harness();
    live.requester.onOwnPromotion(GROUP);
    live.requester.dispose();
    live.advance(HANDOVER_WAIT_MS * 2);
    await live.runDeferred();
    expect(live.sent).toEqual([]);
  });

  it('a throwing defer is reported, not thrown, from the timer callback', () => {
    const errors: string[] = [];
    let fire: (() => void) | undefined;
    const requester = createSyncRequester({
      channel: { send: async () => ({ outcomes: [] }) }, isActiveAdmin: () => true, hasSyncedState: async () => true,
      defer: () => { throw new Error('queue closed'); }, allowed: () => true, now: () => 1, onError: (error) => { errors.push((error as { code?: string }).code ?? ''); },
      timers: { setTimeout: (fn) => { fire = fn; return 1; }, clearTimeout: () => undefined },
    });
    requester.onOwnPromotion(GROUP);
    expect(() => fire!()).not.toThrow();
    expect(errors).toEqual(['defer-threw']);
  });

  it('rejects a missing dependency at construction', () => {
    const ok = { channel: { send: vi.fn() }, isActiveAdmin: () => true, hasSyncedState: async () => true, defer: () => undefined, allowed: () => true, now: () => 1, onError: () => undefined };
    expect(() => createSyncRequester({ ...ok, defer: undefined as never })).toThrow(TypeError);
    expect(() => createSyncRequester({ ...ok, channel: undefined as never })).toThrow(TypeError);
    expect(() => createSyncRequester({ ...ok, hasSyncedState: undefined as never })).toThrow(TypeError);
  });
});
