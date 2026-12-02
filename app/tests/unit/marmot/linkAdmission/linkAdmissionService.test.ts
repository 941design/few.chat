// @vitest-environment node
/**
 * S12 link-admission service (AC-CHAN-4, AC-HAND-3). Runs the REAL link-records store, tombstone store, parking store and
 * link-key signing over fake-indexeddb; the admin channel is the permanent in-memory double and only the relay publish
 * port and the timers are scripted.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@941design/nostr-events/event';
import { clearAllInviteLinks, getInviteLink, loadInviteLinks } from '@/src/lib/marmot/inviteLinkStorage';
import { insertLinkRecordIfAbsent, deleteInviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { LinkKeyPublishError, type LinkKeyPublish } from '@/src/lib/marmot/linkAdmission/linkKey';
import {
  PRUNE_INTERVAL_MS, SESSION_START_ATTACH_GRACE_MS, createAdminsOf, createLinkAdmissionService,
  type LinkAdmissionHooks, type LinkAdmissionServiceDeps,
} from '@/src/lib/marmot/linkAdmission/linkAdmissionService';
import { createAccountTombstoneStore } from '@/src/lib/marmot/linkAdmission/tombstoneStore';
import { createAccountParkingStore } from '@/src/lib/marmot/linkAdmission/parkingStore';
import type { AdminChannel, AdminMessage, WireLinkRecord } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { createFakeAdminNetwork } from './helpers/fakeAdminChannel';

const OWN = 'ab'.repeat(32);
const B = 'b2'.repeat(32);
const C = 'c3'.repeat(32);
const GROUP = 'group-1';
const NONCE = 'a1'.repeat(16);
const RELAYS = ['wss://r1.example', 'wss://r2.example'];
const T0 = 1_700_000_000_000;

const noSleep = { sleep: async () => undefined };

function build(over: Partial<LinkAdmissionServiceDeps> & { admins?: string[]; writable?: { value: boolean } } = {}) {
  const writable = over.writable ?? { value: true };
  const admins = { current: over.admins ?? [OWN, B, C] };
  const net = createFakeAdminNetwork({ adminsOf: () => admins.current });
  const received: Array<{ to: string; message: AdminMessage }> = [];
  for (const to of [B, C]) net.onReceive(to, (_from, message) => { received.push({ to, message }); });
  const published: NostrEvent[] = [];
  const publish: LinkKeyPublish = vi.fn(async (relays, event) => { published.push(event); return Object.fromEntries(relays.map((r: string) => [r, { ok: true }])); });
  const attached = new Set<string>();
  const held = { ids: [] as string[] };
  const reevaluated: string[] = [];
  const events: string[] = [];
  let serial: Promise<unknown> = Promise.resolve();
  const timers = (() => {
    let nextId = 1;
    const intervals = new Map<number, { fn: () => void; ms: number }>();
    const timeouts = new Map<number, { fn: () => void; ms: number }>();
    return {
      intervals, timeouts,
      impl: {
        setInterval: (fn: () => void, ms: number) => { intervals.set(nextId, { fn, ms }); return nextId++; },
        clearInterval: (h: unknown) => { intervals.delete(h as number); },
        setTimeout: (fn: () => void, ms: number) => { timeouts.set(nextId, { fn, ms }); return nextId++; },
        clearTimeout: (h: unknown) => { timeouts.delete(h as number); },
      },
    };
  })();
  const tombstones = createAccountTombstoneStore(OWN, { allowed: () => writable.value, now: () => T0 });
  const parking = createAccountParkingStore(OWN, { allowed: () => writable.value, now: () => T0 });
  const prunes = { tombstones: 0, parking: 0 };
  const deps: LinkAdmissionServiceDeps = {
    ownPubkey: OWN,
    channel: net.channelFor(OWN),
    linkRelaySet: () => RELAYS,
    publish,
    links: {
      get: (nonce) => getInviteLink(nonce),
      insert: (link, allowed) => insertLinkRecordIfAbsent(link, allowed),
      remove: async (nonce) => { events.push('remove'); await deleteInviteLink(nonce); },
    },
    tombstones: {
      add: async (t) => { events.push('tombstone'); return tombstones.add(t); },
      prune: async (now) => { prunes.tombstones++; return tombstones.prune(now); },
    },
    parking: { prune: async (now) => { prunes.parking++; return parking.prune(now); } },
    inbound: {
      reevaluateParked: async (groupId) => { reevaluated.push(groupId); },
      runExclusive: (job) => { const run = serial.then(() => { events.push('chain-start'); return job(); }); serial = run.catch(() => undefined); return run; },
    },
    allowed: () => writable.value,
    heldUnattachedGroupIds: async () => held.ids.filter((id) => !attached.has(id)),
    attachedGroupIds: () => [...attached],
    now: () => T0,
    // Production runs the job on the session queue; here it starts at once (the composition tests model the frame).
    defer: (job) => { void job(); },
    onError: vi.fn(),
    publishOptions: noSleep,
    timers: timers.impl,
    ...over,
  };
  const service = createLinkAdmissionService(deps);
  return { service, deps, net, received, published, publish, attached, held, reevaluated, events, timers, writable, admins, tombstones, parking, prunes };
}

beforeEach(async () => {
  await clearAllInviteLinks();
});
afterEach(() => { vi.restoreAllMocks(); });

const createInput = { groupId: GROUP, groupName: 'Club', nonce: NONCE, adminNpub: 'npub1own' };

describe('createLink (AC-CHAN-4): 10050 ack, persist, URL, then link-created to every other admin', () => {
  it('stores the record, returns the URL, and sends the full wire record (with the private key) to every OTHER admin', async () => {
    const t = build();
    const { link, url, replication } = await t.service.createLink(createInput);
    const result = await replication;

    expect(await getInviteLink(NONCE)).toMatchObject({ groupId: GROUP, ownerPubkey: OWN, makerPubkey: OWN, relays: RELAYS, privateKey: link.privateKey });
    expect(url).toContain(`join=${NONCE}`);
    expect(t.received.map((r) => r.to).sort()).toEqual([B, C].sort());
    expect(result?.outcomes.map((o) => o.status)).toEqual(['delivered', 'delivered']);
    for (const { message } of t.received) {
      expect(message).toEqual({
        type: 'link-created',
        groupId: GROUP,
        link: {
          nonce: NONCE, createdAt: T0, expiresAt: T0 + 86_400_000, makerPubkey: OWN, privateKey: link.privateKey, relays: RELAYS,
          relayListEventId: link.relayListEventId,
        },
      });
    }
  });

  it('never replicates usageCount, label, muted, expiryNotified, expiryAcknowledged or the account scope', async () => {
    const t = build();
    const { replication } = await t.service.createLink(createInput);
    await replication;
    const wire = (t.received[0].message as { link: WireLinkRecord }).link as unknown as Record<string, unknown>;
    for (const local of ['usageCount', 'label', 'muted', 'expiryNotified', 'expiryAcknowledged', 'ownerPubkey', 'groupId']) expect(wire).not.toHaveProperty(local);
  });

  it('sends link-created only AFTER the 10050 is acknowledged and the record stored (an unacknowledged 10050 sends nothing)', async () => {
    const t = build({ publish: vi.fn(async (relays) => Object.fromEntries(relays.map((r: string) => [r, { ok: false }]))) as LinkKeyPublish });
    await expect(t.service.createLink(createInput)).rejects.toBeInstanceOf(LinkKeyPublishError);
    expect(t.net.sent).toEqual([]);
    expect(await getInviteLink(NONCE)).toBeUndefined();
  });

  it('takes the relay set and the publish port from the session: the 10050 tags are the session relays and go through deps.publish', async () => {
    const t = build();
    const { link, replication } = await t.service.createLink(createInput);
    await replication;
    expect(t.publish).toHaveBeenCalledTimes(1);
    expect(t.published[0].kind).toBe(10050);
    expect(t.published[0].tags.map((tag) => tag[1])).toEqual(RELAYS);
    expect(link.relays).toEqual(RELAYS);
  });

  it('an empty session relay set fails visibly as a publish error before anything is published or stored', async () => {
    const t = build({ linkRelaySet: () => [] });
    await expect(t.service.createLink(createInput)).rejects.toBeInstanceOf(LinkKeyPublishError);
    expect(t.published).toEqual([]);
    expect(await loadInviteLinks(GROUP)).toEqual([]);
  });

  it('refuses without a writable session (nothing published, nothing stored)', async () => {
    const t = build();
    t.writable.value = false;
    await expect(t.service.createLink(createInput)).rejects.toMatchObject({ code: 'disposed' });
    expect(t.published).toEqual([]);
  });

  it('the dialog gate (isStillWanted) refuses the write inside the lock: no record, no link-created, the orphan 10050 is deleted', async () => {
    const t = build();
    await expect(t.service.createLink({ ...createInput, isStillWanted: () => false })).rejects.toMatchObject({ outcome: 'not-allowed' });
    expect(await getInviteLink(NONCE)).toBeUndefined();
    expect(t.published.map((e) => e.kind)).toEqual([10050, 5]);
    expect(t.net.sent).toEqual([]);
  });

  it('the session-bound allowed() refuses the write even when the dialog still wants the link', async () => {
    const t = build({ publish: vi.fn(async (relays, event) => { t.writable.value = event.kind !== 10050; return Object.fromEntries(relays.map((r: string) => [r, { ok: true }])); }) as LinkKeyPublish });
    await expect(t.service.createLink(createInput)).rejects.toMatchObject({ outcome: 'not-allowed' });
    expect(await getInviteLink(NONCE)).toBeUndefined();
  });

  it('a failing or refused link-created never fails the creation (AC-HAND-6): the URL and record stand and the failure is reported without key material', async () => {
    const throwing: AdminChannel = { send: async () => { throw Object.assign(new Error('boom'), { code: 'x' }); }, sendTo: async () => { throw new Error('unused'); } };
    const t = build({ channel: throwing });
    const { link, url, replication } = await t.service.createLink(createInput);
    expect(await replication).toBeNull();
    expect(url).toContain(NONCE);
    expect(await getInviteLink(NONCE)).toBeDefined();
    const reported = JSON.stringify((t.deps.onError as ReturnType<typeof vi.fn>).mock.calls.map(([e]) => String((e as Error).message)));
    expect(reported).toContain('link-created send');
    expect(reported).not.toContain(link.privateKey as string);
  });

  it('an unreadable admin list refuses the send (admin-list-unavailable) without failing the creation', async () => {
    const t = build({ channel: createFakeAdminNetwork({ adminsOf: () => { throw new Error('not held'); } }).channelFor(OWN) });
    const { replication } = await t.service.createLink(createInput);
    expect(await replication).toEqual({ outcomes: [], refused: 'admin-list-unavailable' });
    expect(await getInviteLink(NONCE)).toBeDefined();
  });

  it('a sole admin sends to nobody and still creates the link', async () => {
    const t = build({ admins: [OWN] });
    const { replication } = await t.service.createLink(createInput);
    expect(await replication).toEqual({ outcomes: [] });
  });

  it('notifies the link-key hook slot that a link was added', async () => {
    const t = build();
    const onLinksChanged = vi.fn();
    t.service.registerHooks({ onLinksChanged });
    await (await t.service.createLink(createInput)).replication;
    await vi.waitFor(() => expect(onLinksChanged).toHaveBeenCalledWith({ groupId: GROUP, nonce: NONCE, change: 'added' }));
  });
});

describe('deleteLink: tombstone then removal on the inbound chain, then link-deleted', () => {
  async function seed(t: ReturnType<typeof build>, awaitSend = true) {
    const { replication } = await t.service.createLink(createInput);
    if (awaitSend) await replication;
    t.net.sent.length = 0;
    t.received.length = 0;
    t.events.length = 0;
    t.published.length = 0;
  }

  it('adds the AC-ADM-7 deletion tombstone BEFORE removing the record, both inside one serial-chain job', async () => {
    const t = build();
    await seed(t);
    await t.service.deleteLink({ nonce: NONCE });
    expect(t.events).toEqual(['chain-start', 'tombstone', 'remove']);
    expect(await getInviteLink(NONCE)).toBeUndefined();
    expect(await t.tombstones.isDeleted(GROUP, NONCE)).toBe(true);
  });

  it('sends link-deleted to every other admin from onRemoved, and publishes the NIP-09 deletion of the link 10050', async () => {
    const t = build();
    await seed(t);
    const { deletionPublished, replication } = await t.service.deleteLink({ nonce: NONCE });
    await replication;
    expect(deletionPublished).toBe(true);
    expect(t.published.map((e) => e.kind)).toEqual([5]);
    expect(t.received.map((r) => r.message)).toEqual([{ type: 'link-deleted', groupId: GROUP, nonce: NONCE }, { type: 'link-deleted', groupId: GROUP, nonce: NONCE }]);
  });

  it('local deletion never waits on the admin channel: the removal and UI callback happen even when the send hangs', async () => {
    const hanging: AdminChannel = { send: () => new Promise(() => undefined), sendTo: async () => { throw new Error('unused'); } };
    const t = build({ channel: hanging });
    await seed(t, false);
    const onRemoved = vi.fn();
    await t.service.deleteLink({ nonce: NONCE, onRemoved });
    expect(onRemoved).toHaveBeenCalledWith(expect.objectContaining({ nonce: NONCE, groupId: GROUP }));
    expect(await getInviteLink(NONCE)).toBeUndefined();
  });

  it('a throwing UI callback is isolated: link-deleted is still sent', async () => {
    const t = build();
    await seed(t);
    const { replication } = await t.service.deleteLink({ nonce: NONCE, onRemoved: () => { throw new Error('ui'); } });
    await replication;
    expect(t.received).toHaveLength(2);
  });

  it('a rejecting send (async error inside onRemoved) is caught: the delete resolves and the failure is reported', async () => {
    const t = build({ channel: { send: async () => { throw new Error('relay down'); }, sendTo: async () => { throw new Error('unused'); } } });
    await seed(t);
    const { replication } = await t.service.deleteLink({ nonce: NONCE });
    expect(await replication).toBeNull();
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it('an unknown nonce is a no-op: no tombstone (no group known), nothing announced', async () => {
    const t = build();
    const { replication, deletionPublished } = await t.service.deleteLink({ nonce: 'f'.repeat(32) });
    expect(await replication).toBeNull();
    expect(deletionPublished).toBe(false);
    expect(t.net.sent).toEqual([]);
    expect(t.events).not.toContain('tombstone');
  });

  it('a tombstone that cannot be stored never blocks the deletion', async () => {
    const t = build({ tombstones: { add: async () => { throw new Error('quota'); }, prune: async () => ({ tombstones: 0, stubs: 0 }) } });
    await seed(t);
    await t.service.deleteLink({ nonce: NONCE });
    expect(await getInviteLink(NONCE)).toBeUndefined();
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it.each([
    ['evicted', { outcome: 'evicted', evictedTombstones: 1, evictedStubs: 0 }],
    ['rejected', { outcome: 'rejected', reason: 'invalid-expiry' }],
    ['expired', { outcome: 'expired' }],
  ] as const)('a %s tombstone outcome is reported with its reason code only and the removal still proceeds', async (code, result) => {
    const t = build({ tombstones: { add: async () => result as never, prune: async () => ({ tombstones: 0, stubs: 0 }) } });
    await seed(t);
    await t.service.deleteLink({ nonce: NONCE });
    expect(await getInviteLink(NONCE)).toBeUndefined();
    const reported = (t.deps.onError as ReturnType<typeof vi.fn>).mock.calls.map(([e]) => String((e as Error).message));
    expect(reported.some((message) => message.includes('deletion tombstone not stored') && message.includes(result.outcome === 'rejected' ? 'invalid-expiry' : code))).toBe(true);
  });

  it.each(['added', 'merged', 'unchanged'] as const)('a stored %s outcome reports nothing', async (outcome) => {
    const t = build({ tombstones: { add: async () => ({ outcome }) as never, prune: async () => ({ tombstones: 0, stubs: 0 }) } });
    await seed(t);
    await t.service.deleteLink({ nonce: NONCE });
    expect(t.deps.onError).not.toHaveBeenCalled();
  });

  it('a link-created that arrives after the local deletion cannot revive the link (the tombstone is there before the record is gone)', async () => {
    const t = build();
    await seed(t);
    await t.service.deleteLink({ nonce: NONCE });
    expect(await t.tombstones.isDeleted(GROUP, NONCE)).toBe(true);
  });

  it('refuses without a writable session', async () => {
    const t = build();
    await seed(t);
    t.writable.value = false;
    await expect(t.service.deleteLink({ nonce: NONCE })).rejects.toMatchObject({ code: 'disposed' });
    expect(await getInviteLink(NONCE)).toBeDefined();
  });
});

describe('roster changes (AC-HAND-3)', () => {
  it('onAdminsChanged and onMembersChanged re-evaluate the group parked messages, then run the hooks', async () => {
    const t = build();
    const order: string[] = [];
    t.deps.inbound.reevaluateParked = async (id) => { order.push(`reevaluate:${id}`); };
    const hooks: LinkAdmissionHooks = { onAdminsChanged: () => { order.push('hook:admins'); }, onMembersChanged: () => { order.push('hook:members'); } };
    t.service.registerHooks(hooks);
    await t.service.onAdminsChanged({ groupId: GROUP, previous: [B], current: [OWN, B] });
    await t.service.onMembersChanged({ groupId: GROUP, previous: [B], current: [OWN, B] });
    expect(order).toEqual(['reevaluate:group-1', 'hook:admins', 'reevaluate:group-1', 'hook:members']);
  });

  it('does nothing once the session is not writable', async () => {
    const t = build();
    const hook = vi.fn();
    t.service.registerHooks({ onAdminsChanged: hook });
    t.writable.value = false;
    await t.service.onAdminsChanged({ groupId: GROUP, previous: undefined, current: [OWN] });
    expect(t.reevaluated).toEqual([]);
    expect(hook).not.toHaveBeenCalled();
  });

  it('a failing re-evaluation is reported, never thrown, and the hooks still run', async () => {
    const t = build();
    t.deps.inbound.reevaluateParked = async () => { throw new Error('idb'); };
    const hook = vi.fn();
    const service = createLinkAdmissionService({ ...t.deps });
    service.registerHooks({ onAdminsChanged: hook });
    await expect(service.onAdminsChanged({ groupId: GROUP, previous: undefined, current: [OWN] })).resolves.toBeUndefined();
    expect(hook).toHaveBeenCalledTimes(1);
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it('detects the own demotion (previous held own, current does not) and runs onOwnDemotion; an empty list is unknown, not a demotion', async () => {
    const t = build();
    const demoted = vi.fn();
    t.service.registerHooks({ onOwnDemotion: demoted });
    await t.service.onAdminsChanged({ groupId: GROUP, previous: [OWN, B], current: [B] });
    expect(demoted).toHaveBeenCalledWith(GROUP);
    demoted.mockClear();
    await t.service.onAdminsChanged({ groupId: GROUP, previous: [OWN, B], current: [] });
    await t.service.onAdminsChanged({ groupId: GROUP, previous: undefined, current: [B] });
    await t.service.onAdminsChanged({ groupId: GROUP, previous: [B], current: [B, OWN] });
    expect(demoted).not.toHaveBeenCalled();
  });

  it('a throwing hook is reported and does not stop the other hooks', async () => {
    const t = build();
    const second = vi.fn();
    t.service.registerHooks({ onAdminsChanged: () => { throw new Error('s5'); } });
    t.service.registerHooks({ onAdminsChanged: second });
    await t.service.onAdminsChanged({ groupId: GROUP, previous: undefined, current: [OWN] });
    expect(second).toHaveBeenCalled();
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it('registerHooks returns an unregister; with no hooks every slot is a quiet no-op', async () => {
    const t = build();
    const hook = vi.fn();
    const off = t.service.registerHooks({ onAdminsChanged: hook });
    off();
    await t.service.onAdminsChanged({ groupId: GROUP, previous: undefined, current: [OWN] });
    expect(hook).not.toHaveBeenCalled();
    expect(t.reevaluated).toEqual([GROUP]);
  });

  it('forwards inbound link changes to the link-key hook slot', async () => {
    const t = build();
    const onLinksChanged = vi.fn();
    t.service.registerHooks({ onLinksChanged });
    t.service.onLinksChanged({ groupId: GROUP, nonce: NONCE, change: 'removed' });
    await vi.waitFor(() => expect(onLinksChanged).toHaveBeenCalledWith({ groupId: GROUP, nonce: NONCE, change: 'removed' }));
  });
});

describe('prune schedule', () => {
  it('prunes both stores at session start and again on every interval tick, with the documented interval', async () => {
    const t = build();
    await t.service.onSessionStart();
    expect(t.prunes).toEqual({ tombstones: 1, parking: 1 });
    expect([...t.timers.intervals.values()].map((i) => i.ms)).toEqual([PRUNE_INTERVAL_MS]);
    const tick = [...t.timers.intervals.values()][0].fn;
    tick();
    await vi.waitFor(() => expect(t.prunes).toEqual({ tombstones: 2, parking: 2 }));
  });

  it('runs the onPrune hooks after every sweep (session start and each interval tick); a throwing hook is reported and the next still runs', async () => {
    const t = build();
    const calls: string[] = [];
    t.service.registerHooks({ onPrune: () => { calls.push('first'); throw new Error('boom'); } });
    t.service.registerHooks({ onPrune: async () => { calls.push('second'); } });
    await t.service.onSessionStart();
    expect(calls).toEqual(['first', 'second']);
    [...t.timers.intervals.values()][0].fn();
    await vi.waitFor(() => expect(calls).toEqual(['first', 'second', 'first', 'second']));
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it('starts the interval sweep through the defer port (a hook never starts from a timer callback)', async () => {
    const deferred: Array<() => Promise<void>> = [];
    const t = build({ defer: (job) => { deferred.push(job); } });
    await t.service.onSessionStart();
    const before = t.prunes.tombstones;
    [...t.timers.intervals.values()][0].fn();
    expect(t.prunes.tombstones).toBe(before);
    await deferred.at(-1)!();
    expect(t.prunes.tombstones).toBe(before + 1);
  });

  it('actually removes lapsed rows (real stores): a parked message past its TTL is gone after the session-start prune', async () => {
    const t = build();
    const parkedAt = T0 - 3 * 86_400_000;
    const old = createAccountParkingStore(OWN, { allowed: () => true, now: () => parkedAt });
    await old.park({ author: B, groupId: GROUP, message: { type: 'link-sync-request', groupId: GROUP }, sourceId: 'p1' });
    // Read through the clock the row was parked under: the live clock already hides a lapsed row.
    expect(await old.listForGroup(GROUP)).toHaveLength(1);
    await t.service.onSessionStart();
    expect(await old.listForGroup(GROUP)).toHaveLength(0);
  });

  it('a prune failure is reported, never thrown, and the other store is still pruned', async () => {
    const t = build({ tombstones: { add: async () => ({ outcome: 'added', evictedTombstones: 0, evictedStubs: 0 }), prune: async () => { throw new Error('idb'); } } });
    await expect(t.service.onSessionStart()).resolves.toBeUndefined();
    expect(t.prunes.parking).toBe(1);
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it('does not prune without a writable session, and dispose stops the interval', async () => {
    const t = build();
    t.writable.value = false;
    await t.service.onSessionStart();
    expect(t.prunes).toEqual({ tombstones: 0, parking: 0 });
    const live = build();
    await live.service.onSessionStart();
    await live.service.dispose();
    expect(live.timers.intervals.size).toBe(0);
    expect(live.timers.timeouts.size).toBe(0);
  });

  it('is single flight: a tick during a running prune starts no second sweep', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const t = build({ tombstones: { add: async () => ({ outcome: 'added', evictedTombstones: 0, evictedStubs: 0 }), prune: async () => { calls++; await gate; return { tombstones: 0, stubs: 0 }; } } });
    const starting = t.service.onSessionStart();
    await vi.waitFor(() => expect(calls).toBe(1));
    [...t.timers.intervals.values()][0].fn();
    expect(calls).toBe(1);
    release();
    await starting;
  });
});

describe('session start gate: hooks run only after the held groups attached', () => {
  it('waits while a held group is unattached, then fires once when it attaches, with the attached ids', async () => {
    const t = build();
    t.held.ids = [GROUP, 'group-2'];
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    t.attached.add(GROUP);
    await t.service.onSessionStart();
    expect(onSessionStart).not.toHaveBeenCalled();

    t.attached.add('group-2');
    t.service.onGroupAttached();
    await vi.waitFor(() => expect(onSessionStart).toHaveBeenCalledTimes(1));
    expect(onSessionStart).toHaveBeenCalledWith({ groupIds: [GROUP, 'group-2'] });

    t.service.onGroupAttached();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(onSessionStart).toHaveBeenCalledTimes(1);
  });

  it('fires at once when nothing is held-but-unattached', async () => {
    const t = build();
    t.attached.add(GROUP);
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    await t.service.onSessionStart();
    expect(onSessionStart).toHaveBeenCalledTimes(1);
  });

  it('a group that never attaches cannot silence the hooks forever: the grace timer fires them', async () => {
    const t = build();
    t.held.ids = ['stuck'];
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    await t.service.onSessionStart();
    expect(onSessionStart).not.toHaveBeenCalled();
    const [timeout] = [...t.timers.timeouts.values()];
    expect(timeout.ms).toBe(SESSION_START_ATTACH_GRACE_MS);
    timeout.fn();
    await vi.waitFor(() => expect(onSessionStart).toHaveBeenCalledTimes(1));
  });

  it('fires only once per session even when onSessionStart is called again', async () => {
    const t = build();
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    await t.service.onSessionStart();
    await t.service.onSessionStart();
    expect(onSessionStart).toHaveBeenCalledTimes(1);
  });

  it('a failing held-groups read is reported and the grace timer still covers it', async () => {
    const t = build({ heldUnattachedGroupIds: async () => { throw new Error('idb'); } });
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    await t.service.onSessionStart();
    expect(onSessionStart).not.toHaveBeenCalled();
    [...t.timers.timeouts.values()][0].fn();
    await vi.waitFor(() => expect(onSessionStart).toHaveBeenCalledTimes(1));
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it('never fires after dispose', async () => {
    const t = build();
    t.held.ids = ['g'];
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    await t.service.onSessionStart();
    await t.service.dispose();
    t.service.onGroupAttached();
    expect(onSessionStart).not.toHaveBeenCalled();
  });
});

describe('hooks start through the defer port (never inline from a listener, a timer or the inbound handler)', () => {
  /** A defer that parks jobs so a test can see what ran inline and what only ran once the queue turned. */
  function parked() {
    const jobs: Array<() => Promise<void>> = [];
    return { jobs, defer: (job: () => Promise<void>) => { jobs.push(job); }, run: async () => { for (const job of jobs.splice(0)) await job(); } };
  }

  it('onGroupAttached does not check the gate or fire onSessionStart inline: only the deferred job does', async () => {
    const q = parked();
    const t = build({ defer: q.defer });
    t.held.ids = ['group-2'];
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    await t.service.onSessionStart();
    t.attached.add('group-2');
    t.service.onGroupAttached();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(onSessionStart).not.toHaveBeenCalled();
    expect(q.jobs).toHaveLength(1);
    await q.run();
    expect(onSessionStart).toHaveBeenCalledTimes(1);
  });

  it('the grace timer starts the hooks through defer, not from the timer callback', async () => {
    const q = parked();
    const t = build({ defer: q.defer });
    t.held.ids = ['stuck'];
    const onSessionStart = vi.fn();
    t.service.registerHooks({ onSessionStart });
    await t.service.onSessionStart();
    [...t.timers.timeouts.values()][0].fn();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(onSessionStart).not.toHaveBeenCalled();
    await q.run();
    expect(onSessionStart).toHaveBeenCalledTimes(1);
  });

  it('link changes reported from inbound handling reach the link hooks only through defer', async () => {
    const q = parked();
    const t = build({ defer: q.defer });
    const onLinksChanged = vi.fn();
    t.service.registerHooks({ onLinksChanged });
    t.service.onLinksChanged({ groupId: GROUP, nonce: NONCE, change: 'added' });
    expect(onLinksChanged).not.toHaveBeenCalled();
    await q.run();
    expect(onLinksChanged).toHaveBeenCalledTimes(1);
  });

  it('a defer port that throws is reported and never propagates to the listener that called it', async () => {
    const t = build({ defer: () => { throw new Error('queue gone'); } });
    expect(() => t.service.onLinksChanged({ groupId: GROUP, nonce: NONCE, change: 'added' })).not.toThrow();
    expect(t.deps.onError).toHaveBeenCalled();
  });

  it('a deferred job that rejects is reported, not thrown', async () => {
    const t = build({ defer: (job) => { void job(); } });
    t.service.registerHooks({ onLinksChanged: () => { throw new Error('hook'); } });
    t.service.onLinksChanged({ groupId: GROUP, nonce: NONCE, change: 'added' });
    await vi.waitFor(() => expect(t.deps.onError).toHaveBeenCalled());
  });
});

describe('UI-facing seam inputs carry no link private key', () => {
  it('isStillWanted receives the nonce and owner only, never the record', async () => {
    const t = build();
    const seen: unknown[] = [];
    const { link, replication } = await t.service.createLink({ ...createInput, isStillWanted: (candidate) => { seen.push(candidate); return true; } });
    await replication;
    expect(link.privateKey).toBeTruthy();
    expect(seen).toEqual([{ nonce: NONCE, ownerPubkey: OWN }]);
    for (const candidate of seen) {
      expect(candidate).not.toHaveProperty('privateKey');
      expect(JSON.stringify(candidate)).not.toContain(link.privateKey as string);
    }
  });

  it('onRemoved receives the group and nonce only, never the record', async () => {
    const t = build();
    const { link, replication } = await t.service.createLink(createInput);
    await replication;
    const seen: unknown[] = [];
    await t.service.deleteLink({ nonce: NONCE, onRemoved: (removed) => { seen.push(removed); } });
    expect(seen).toEqual([{ groupId: GROUP, nonce: NONCE }]);
    expect(seen[0]).not.toHaveProperty('privateKey');
    expect(JSON.stringify(seen)).not.toContain(link.privateKey as string);
  });

  it('onRemoved gets undefined for an unknown nonce', async () => {
    const t = build();
    const onRemoved = vi.fn();
    await t.service.deleteLink({ nonce: 'f'.repeat(32), onRemoved });
    expect(onRemoved).toHaveBeenCalledWith(undefined);
  });
});

describe('createAdminsOf (the v1 transport adminsOf)', () => {
  it('resolves the live admins lowercased', async () => {
    await expect(createAdminsOf(() => ({ activeAdmins: () => [OWN.toUpperCase(), B] }))(GROUP)).resolves.toEqual([OWN, B]);
  });
  it('reads activeAdmins() and never the raw admins list: a listed admin without a leaf is not addressed', async () => {
    const group = { admins: [OWN, B, C], activeAdmins: () => [OWN, B] };
    await expect(createAdminsOf(() => group)(GROUP)).resolves.toEqual([OWN, B]);
  });
  it('REJECTS when activeAdmins() throws (a handle that is no longer live), like a group that is not held', async () => {
    const adminsOf = createAdminsOf(() => ({ activeAdmins: () => { throw new Error('group handle is not live'); } }));
    await expect(adminsOf(GROUP)).rejects.toThrow('not live');
  });
  it('REJECTS when the group is not held (never []), so the channel refuses with admin-list-unavailable', async () => {
    const adminsOf = createAdminsOf(() => undefined);
    await expect(adminsOf(GROUP)).rejects.toMatchObject({ code: 'group-not-held' });
  });
});

describe('construction', () => {
  it('refuses a missing dependency or a non-hex own pubkey', () => {
    const t = build();
    expect(() => createLinkAdmissionService({ ...t.deps, ownPubkey: 'short' })).toThrow(TypeError);
    expect(() => createLinkAdmissionService({ ...t.deps, publish: undefined as never })).toThrow(/publish/);
    expect(() => createLinkAdmissionService({ ...t.deps, inbound: { reevaluateParked: async () => undefined } as never })).toThrow(/runExclusive/);
  });
});
