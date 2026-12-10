// @vitest-environment node
/**
 * AC-INV-6 (property) through the REAL group session (`membership.recreate`), the real key-package lookup and inviter,
 * the real current-format codec check over REAL key packages published by real library clients (FakeRelay), the real
 * legacy kind-30443 event of the S2 fixture, the real recreation module and the real overlay storage:
 *
 *   - for any stop point (the process dies at the n-th library call or overlay write) and any mix of key-package outcomes
 *     (valid, none-found, timed-out, legacy kind-30443) among the pre-selected members,
 *   - no invitation (library invite call or inbox rumor) starts before the `recreatedTo` / `recreatedFrom` link is stored;
 *   - once stored, a restart (a new session over the same stores) does not offer "Recreate group" again (view and action);
 *   - a legacy or otherwise unusable member is never passed to the library's invite call and is recorded as waiting;
 *   - nobody is invited beyond the pre-selected set, and a restart never invites anybody on its own.
 *
 * Stand-ins: the library group handle (a recording object; `invite` answers delivered and adds the member to its roster)
 * and the transport's `requestWithDeadline`, which answers each lookup with the member's outcome. Faults are injected by
 * wrappers that call through until the stop point.
 */
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import type { NostrEvent } from '@941design/nostr-events/event';
import { getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import * as groupStorage from '@/src/lib/marmot/groupStorage';
import { deleteGroup, loadGroup, reviveStoredGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { archiveContact, rememberContact } from '@/src/lib/contacts';
import { deprecatedGroupView } from '@/src/components/groups/deprecatedGroupView';
import { installLocalStorage } from '../handlers/realApp';
import { hexKey, LEGACY_KEY_PACKAGE, resetOverlay, rowsOf } from '../recreation/recreateHelpers';

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const pub = (hex: string) => getPublicKey(bytes(hex));
const SECRET = { v1: 'b2'.repeat(32), v2: 'c3'.repeat(32) };
const OWN = hexKey(0xa1);
const SOURCE = 'source-group';
const V1 = pub(SECRET.v1);
const V2 = pub(SECRET.v2);
const LEGACY = LEGACY_KEY_PACKAGE.pubkey;
const X1 = hexKey(0xd4);
const X2 = hexKey(0xd5);
/** The pre-selected former members, in the order the recreation walks them. */
const MEMBERS = [V1, V2, LEGACY, X1, X2];

type Outcome = 'valid' | 'none-found' | 'timed-out' | 'legacy';
/** Which outcomes each member can have: a member can only be "valid"/"legacy" if a key package of that kind exists for the pubkey. */
const OUTCOMES: Record<string, Outcome[]> = {
  [V1]: ['valid', 'none-found', 'timed-out'], [V2]: ['valid', 'none-found', 'timed-out'],
  [LEGACY]: ['legacy', 'none-found', 'timed-out'], [X1]: ['none-found', 'timed-out'], [X2]: ['none-found', 'timed-out'],
};
const fateArb = fc.option(fc.record({ kind: fc.constantFrom('revive' as const, 'delete' as const), after: fc.constantFrom('create' as const, 'save' as const, 'link-new' as const) }), { nil: undefined, freq: 3 });
const outcomesArb = fc.tuple(...MEMBERS.map((member) => fc.constantFrom(...OUTCOMES[member])));

let currentKeyPackages: Record<string, NostrEvent> = {};
const relays: FakeRelay[] = [];
const peers: AccountClient[] = [];

beforeAll(async () => {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  for (const secret of Object.values(SECRET)) {
    const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
    const result = await bootstrapAccountClient({
      eventSigner: createPrivateKeySigner(secret), signerKind: 'local', relays: [url],
      history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
      clientEvents: { groupRemoved: () => undefined, inboxDisposition: () => undefined, welcomeDeclined: () => undefined, intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined },
      inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof: () => undefined },
      onGroupNotification: () => undefined, inboxRelayList: { ensure: async () => undefined }, clientOptions: { historyTimeoutMs: 2000 },
      seams: { isSecureContext: () => true, openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }), createTransport: (rs) => createClientTransport({ relays: rs }) },
    });
    if (result.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(result)}`);
    peers.push(result.account);
  }
  await vi.waitFor(() => {
    for (const key of [V1, V2]) {
      const found = relay.storedEvents.filter((event) => event.kind === 30443 && event.pubkey === key);
      if (!found.length) throw new Error(`no key package of ${key} yet`);
      currentKeyPackages[key] = found[found.length - 1];
    }
  }, { timeout: 30_000, interval: 100 });
}, 120_000);

afterAll(async () => {
  for (const peer of peers.splice(0)) await peer.teardown().catch(() => undefined);
  for (const relay of relays.splice(0)) await relay.stop();
});

beforeEach(async () => { installLocalStorage(); await resetOverlay(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

interface Fixture {
  /** Every library or overlay step of this "process": the stop point is an index into it. */
  steps: string[];
  dead: boolean;
  stopAt: number | undefined;
  groups: Map<string, ReturnType<typeof makeGroup>>;
  inviteCalls: Array<{ groupId: string; authors: string[]; ids: string[]; linkDurable: boolean }>;
  inboxCalls: Array<{ linkDurable: boolean }>;
  createdCount: number;
  /** The source is revived or deleted (another tab) right after the named step: the link write must then fail. */
  fate?: { kind: 'revive' | 'delete'; after: 'create' | 'save' | 'link-new' };
  fateFired: boolean;
}

function makeGroup(fixture: Fixture, id: string) {
  const roster = [OWN];
  const linkDurable = async () => {
    const [source, fresh] = [await loadGroup(SOURCE, OWN), await loadGroup(id, OWN)];
    return source?.recreatedTo === id && fresh?.recreatedFrom === SOURCE && Array.isArray(fresh?.waitingMemberPubkeys);
  };
  const group = {
    id, name: 'Old group', epoch: 1n, relays: ['wss://relay.example'],
    members: () => [...roster], activeAdmins: () => [OWN], admins: [OWN], leaves: () => [],
    synced: async () => undefined, pendingIntents: async () => [], publicationOutcomes: async () => [], acknowledgePublicationOutcomes: async () => undefined,
    invite: async (events: NostrEvent[]) => {
      step(fixture, `invite:${events.map((event) => event.pubkey.slice(0, 4)).join(',')}`);
      fixture.inviteCalls.push({ groupId: id, authors: events.map((event) => event.pubkey), ids: events.map((event) => event.id), linkDurable: await linkDurable() });
      for (const event of events) roster.push(event.pubkey);
      return events.map(() => ({ status: 'delivered' }));
    },
    send: async () => undefined, removeMember: async () => undefined, setAdmins: async () => undefined, rename: async () => undefined, leave: async () => undefined, abandon: async () => undefined,
  };
  return { group, linkDurable };
}

async function applyFate(fixture: Fixture, after: 'create' | 'save' | 'link-new') {
  if (!fixture.fate || fixture.fate.after !== after || fixture.fateFired) return;
  fixture.fateFired = true;
  if (fixture.fate.kind === 'revive') await reviveStoredGroup(SOURCE, OWN);
  else await deleteGroup(SOURCE, OWN);
}

class Stopped extends Error { code = 'disposed'; }
function step(fixture: Fixture, name: string) {
  if (fixture.dead) throw new Stopped(`dead before ${name}`);
  const index = fixture.steps.length;
  fixture.steps.push(name);
  if (index === fixture.stopAt) { fixture.dead = true; throw new Stopped(`stopped at ${name}`); }
}

function openSession(fixture: Fixture, outcomes: Record<string, Outcome>) {
  const jobs = createJobQueue();
  const lookups = { count: 0 };
  const deps = {
    handle: {
      pubkey: OWN, leaseHeld: () => true, enqueue: jobs.enqueue,
      client: {
        groups: {
          get: async (id: string) => fixture.groups.get(id)?.group,
          create: async (name: string) => {
            step(fixture, 'create');
            const id = `new-group-${fixture.groups.size + 1}`;
            const made = makeGroup(fixture, id);
            made.group.name = name;
            fixture.groups.set(id, made);
            fixture.createdCount++;
            await applyFate(fixture, 'create');
            return made.group;
          },
        },
        invitations: {
          pending: async () => [], accept: async () => { throw new Error('unused'); }, decline: async () => undefined, outcome: async () => ({ status: 'unknown' }),
          declineCandidates: async () => ({ candidates: [], complete: true }), deliveries: async () => ({ deliveries: [], complete: true }),
          currentIssuance: async () => undefined, cleanupDisposition: async () => undefined,
        },
        extensions: {
          onConfirm: () => () => undefined,
          sendInboxRumor: async () => {
            step(fixture, 'inbox');
            const found = [...fixture.groups.values()].map((made) => made.linkDurable());
            fixture.inboxCalls.push({ linkDurable: (await Promise.all(found)).some(Boolean) });
            return { status: 'delivered' };
          },
        },
      },
    },
    transport: {
      requestWithDeadline: async (_relays: unknown, filters: unknown) => {
        lookups.count++;
        const filter = (Array.isArray(filters) ? filters[0] : filters) as { kinds?: number[]; authors?: string[] };
        const author = filter.authors?.[0];
        if (!filter.kinds?.includes(30443) || !author) return { events: [], timedOut: false };
        const outcome = outcomes[author] ?? 'none-found';
        if (outcome === 'valid') return { events: [currentKeyPackages[author]], timedOut: false };
        if (outcome === 'legacy') return { events: [LEGACY_KEY_PACKAGE], timedOut: false };
        return { events: [], timedOut: outcome === 'timed-out' };
      },
    },
    defaultRelays: ['wss://relay.example'], history: { purge: async () => undefined },
    sender: { sendGroupRumor: async () => undefined, forgetGroup: () => undefined },
    attachGroup: () => undefined, onJoined: () => undefined, onGroupsChanged: () => undefined, onInvitationsChanged: () => undefined,
    onJoinRequestsChanged: () => undefined, onLeaveFailed: () => undefined, onLastAdminBlocked: () => undefined, onError: () => undefined,
  } as unknown as GroupSessionMembershipDeps;
  const session = createGroupSessionMembership(deps);
  return { session, jobs, close: async () => { await session.dispose().catch(() => undefined); jobs.dispose(); } };
}

/** Every overlay write is a step too (the process can die between two of them); calls through until the stop point. */
const saveGroupReal = groupStorage.saveGroup;
const updateReal = groupStorage.updateRecreationFields;
function instrumentStorage(fixture: Fixture) {
  vi.restoreAllMocks();
  vi.spyOn(groupStorage, 'saveGroup').mockImplementation(async (row, lease) => { step(fixture, `save:${row.id}`); const stored = await saveGroupReal(row, lease); if (row.id !== SOURCE) await applyFate(fixture, 'save'); return stored; });
  vi.spyOn(groupStorage, 'updateRecreationFields').mockImplementation(async (id, owner, update, lease) => { step(fixture, `update:${id}`); const stored = await updateReal(id, owner, update, lease); if (id !== SOURCE) await applyFate(fixture, 'link-new'); return stored; });
}

const freshFixture = (stopAt: number | undefined): Fixture => ({ steps: [], dead: false, stopAt, groups: new Map(), inviteCalls: [], inboxCalls: [], createdCount: 0, fateFired: false });

async function seedSource() {
  await saveGroup({ id: SOURCE, name: 'Old group', createdAt: 1, relays: [], accountPubkey: OWN, deprecated: { reason: 'legacy', at: 1 }, memberPubkeys: [OWN, ...MEMBERS], adminPubkeys: [OWN] });
}

interface Extras { blockV2?: boolean; fate?: Fixture['fate'] }

async function check(outcomeList: Outcome[], stopAt: number | undefined, extras: Extras = {}) {
  vi.restoreAllMocks(); // the previous run's spies must not see this run's seeding
  await resetOverlay();
  installLocalStorage();
  // A blocked peer among the former members is never pre-selected: neither invited nor waiting.
  if (extras.blockV2) { rememberContact(V2, '2021-01-01T00:00:00.000Z'); archiveContact(V2); }
  const active = MEMBERS.filter((member) => !(extras.blockV2 && member === V2));
  await seedSource();
  const outcomes = Object.fromEntries(MEMBERS.map((member, index) => [member, outcomeList[index]])) as Record<string, Outcome>;
  const fixture = freshFixture(stopAt);
  fixture.fate = extras.fate;
  instrumentStorage(fixture);

  // Process 1: the recreation, possibly stopped.
  const first = openSession(fixture, outcomes);
  await first.session.recreate(SOURCE).catch(() => undefined);
  await first.close();
  const stepsOfRun = fixture.steps.length;

  const context = `outcomes ${outcomeList.join(',')} stop ${String(stopAt)} block ${String(!!extras.blockV2)} fate ${JSON.stringify(extras.fate)} steps ${fixture.steps.join(' > ')}`;
  if (fixture.fateFired) {
    // The source was revived/deleted before the link could be written: the link write fails and NOTHING is invited.
    expect(fixture.inviteCalls, `invited although the link write failed: ${context}`).toEqual([]);
    expect(fixture.inboxCalls, `inbox rumor although the link write failed: ${context}`).toEqual([]);
    expect(fixture.steps.some((name) => name.startsWith('invite:') || name === 'inbox'), context).toBe(false);
    const after = await loadGroup(SOURCE, OWN);
    expect(after?.recreatedTo, `source linked although it was ${fixture.fate!.kind}d: ${context}`).toBeUndefined();
    // A restart still invites nobody by itself.
    fixture.dead = false;
    const restarted = openSession(fixture, outcomes);
    await restarted.session.start();
    await restarted.session.syncListed([...fixture.groups.values()].map((made) => made.group) as never);
    await restarted.jobs.idle();
    expect(fixture.inviteCalls.length + fixture.inboxCalls.length, `restart invited: ${context}`).toBe(0);
    await restarted.close();
    return { stepsOfRun, steps: fixture.steps.slice(0, stepsOfRun), context, invited: 0, linked: false, fate: true };
  }
  const source = (await loadGroup(SOURCE, OWN))!;
  const fresh = (await rowsOf(OWN)).filter((row) => row.id !== SOURCE);

  // The deprecated row stays deprecated; at most one new group exists.
  expect(source.deprecated, context).toEqual({ reason: 'legacy', at: 1 });
  expect(fresh.length, context).toBeLessThanOrEqual(1);
  // No invitation before both links are durable.
  expect(fixture.inviteCalls.every((call) => call.linkDurable), `library invite before the link: ${context}`).toBe(true);
  expect(fixture.inboxCalls.every((call) => call.linkDurable), `inbox rumor before the link: ${context}`).toBe(true);
  // A legacy / unusable member never reaches the library; nobody outside the pre-selection is invited.
  const invited = fixture.inviteCalls.flatMap((call) => call.authors);
  expect(fixture.inviteCalls.flatMap((call) => call.ids), context).not.toContain(LEGACY_KEY_PACKAGE.id);
  expect(invited.every((key) => active.includes(key) && outcomes[key] === 'valid'), `invited ${invited.join(',')}: ${context}`).toBe(true);
  // A new row exists only with its waiting list (the link is written with the row's first write).
  for (const row of fresh) expect(Array.isArray(row.waitingMemberPubkeys), `new row without waitingMemberPubkeys: ${context}`).toBe(true);
  // Unusable and not-yet-invited members are recorded as waiting.
  if (fresh[0]?.waitingMemberPubkeys) {
    const waiting = fresh[0].waitingMemberPubkeys;
    for (const member of active) {
      if (outcomes[member] !== 'valid') expect(waiting, `${member.slice(0, 4)} must wait: ${context}`).toContain(member);
      if (!invited.includes(member)) expect(waiting, `${member.slice(0, 4)} not invited must wait: ${context}`).toContain(member);
    }
    expect(waiting.every((key) => active.includes(key)), `waiting names a blocked or foreign peer: ${context}`).toBe(true);
  }

  // Process 2: a restart. The link, once stored, removes "Recreate group"; the restart invites nobody by itself.
  fixture.dead = false;
  fixture.stopAt = undefined;
  fixture.fate = undefined; // the other tab's interference belongs to the first process
  const callsBeforeRestart = fixture.inviteCalls.length + fixture.inboxCalls.length;
  const stepsBeforeRestart = fixture.steps.length;
  const second = openSession(fixture, outcomes);
  // A restart really starts the session: pending views seeded, the group list synced, the queue drained. None of that invites.
  await second.session.start();
  await second.session.syncListed([...fixture.groups.values()].map((made) => made.group) as never);
  await second.session.runLinker();
  await second.jobs.idle();
  // The offer is derived from the source row as stored AFTER the restart (not from the pre-restart copy).
  const reread = (await loadGroup(SOURCE, OWN))!;
  expect(reread.recreatedTo, `the link changed across the restart: ${context}`).toBe(source.recreatedTo);
  const view = deprecatedGroupView(reread, OWN, true)!;
  if (reread.recreatedTo) {
    expect(view.recreate, `Recreate group re-offered after the link: ${context}`).toBe('anyway');
    await expect(second.session.recreate(SOURCE), context).rejects.toMatchObject({ code: 'already-recreated' });
    expect(fixture.createdCount, `a second group after the link: ${context}`).toBeLessThanOrEqual(1);
  } else {
    expect(view.recreate, context).toBe('recreate');
    expect(fixture.inviteCalls.length + fixture.inboxCalls.length, `invited before any link: ${context}`).toBe(0);
    // The retry continues the same group (or creates the first one when none was created): never two groups.
    await second.session.recreate(SOURCE).catch(() => undefined);
    // Never two LINKED groups. The one documented residual (S5): a stop between the library's create and the first row write
    // leaves a library group with no link; the restart's sync adopts it as a plain live group, which is not a second recreation.
    const afterRetry = (await rowsOf(OWN)).filter((row) => row.id !== SOURCE);
    expect(afterRetry.filter((row) => row.recreatedFrom === SOURCE).length, `duplicate recreated group after retry: ${context}`).toBe(1);
    const orphans = afterRetry.filter((row) => row.recreatedFrom !== SOURCE);
    if (orphans.length) expect(fixture.steps.slice(0, stepsOfRun).join('>'), `unexpected unlinked group: ${context}`).toBe('create>save:new-group-1');
    expect(fixture.inviteCalls.every((call) => call.linkDurable), `library invite before the link on retry: ${context}`).toBe(true);
  }
  if (source.recreatedTo) {
    expect(fixture.inviteCalls.length + fixture.inboxCalls.length, `restart invited somebody: ${context}`).toBe(callsBeforeRestart);
    expect(fixture.steps.slice(stepsBeforeRestart).filter((name) => name.startsWith('invite:') || name === 'inbox'), `restart invited: ${context}`).toEqual([]);
  }
  await second.close();
  return { stepsOfRun, steps: fixture.steps.slice(0, stepsOfRun), context, invited: invited.length, linked: !!source.recreatedTo };
}

describe('AC-INV-6: recreation stop points and key-package outcomes over the real session', () => {
  it('property: any stop point, any mix of outcomes (fixed seed)', async () => {
    // A full run over five members is about 4 + 2 per usable member steps; stops range beyond the end (no stop).
    const seen = { invited: 0, linked: 0, unlinked: 0, runs: 0, fated: 0, blocked: 0 };
    await fc.assert(fc.asyncProperty(outcomesArb, fc.integer({ min: 0, max: 22 }), fc.boolean(), fateArb, async (outcomes, stopAt, blockV2, fate) => {
      const result = await check(outcomes, stopAt, { blockV2, fate });
      seen.runs++;
      if (result.invited > 0) seen.invited++;
      if ('fate' in result) seen.fated++;
      if (blockV2) seen.blocked++;
      if (result.linked) seen.linked++; else seen.unlinked++;
    }), { seed: 60606, numRuns: 80 });
    // The generator reaches runs that invited somebody, runs stopped before the link and runs stopped after it.
    expect(seen.invited).toBeGreaterThan(3);
    expect(seen.linked).toBeGreaterThan(3);
    expect(seen.unlinked).toBeGreaterThan(3);
    expect(seen.fated).toBeGreaterThan(3);
    expect(seen.blocked).toBeGreaterThan(3);
  }, 600_000);

  it('a run without a stop invites exactly the members with a valid key package, through the real inviter', async () => {
    const { context, steps } = await check(['valid', 'valid', 'legacy', 'none-found', 'timed-out'], undefined);
    expect(steps, context).toEqual([
      'create', 'save:new-group-1', 'update:new-group-1', 'update:source-group',
      'invite:' + V1.slice(0, 4), 'inbox', 'save:new-group-1', 'update:new-group-1',
      'invite:' + V2.slice(0, 4), 'inbox', 'save:new-group-1', 'update:new-group-1',
    ]);
    const fresh = (await rowsOf(OWN)).filter((row) => row.id !== SOURCE);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].waitingMemberPubkeys?.slice().sort(), context).toEqual([LEGACY, X1, X2].sort());
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo, context).toBe(fresh[0].id);
  }, 120_000);

  it('the real key packages used for "valid" are accepted by the current-format check and the fixture event is not', async () => {
    const { isCurrentKeyPackageEvent } = await import('@/src/lib/marmot/invitations');
    expect(isCurrentKeyPackageEvent(currentKeyPackages[V1])).toBe(true);
    expect(isCurrentKeyPackageEvent(currentKeyPackages[V2])).toBe(true);
    expect(isCurrentKeyPackageEvent(LEGACY_KEY_PACKAGE)).toBe(false);
  });
});
