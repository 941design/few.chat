// @vitest-environment node
/**
 * Library harness for the client bootstrap: REAL @941design/marmot clients over
 * createMemoryStorage() and a FakeRelay (real WebSocket server), real SimplePool
 * transport. Covers AC-BOOT-1 (order, against the real client), AC-BOOT-2
 * (key-package ensure on the relay), AC-BOOT-3 (two-account isolation) and
 * AC-TRANS-1: the library client's publish/subscribe go through the app-owned
 * pool (a spy over a real SimplePool) and teardown destroys it exactly once,
 * after client.dispose().
 */
import { createKeyPackageLookup } from '@/src/lib/marmot/invitations/keyPackageLookup';
import { keyPackageProfile } from '@/src/lib/marmot/client/keyPackageEnsure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMarmotClient as libCreateMarmotClient, createMemoryHistoryBackend } from '@941design/marmot';
import { wrap } from '@941design/nostr-events/gift-wrap';
import { createPrivateKeySigner } from '@941design/nostr-events/signer/private-key';
import { SimplePool } from 'nostr-tools/pool';
import { getEventHash } from 'nostr-tools/pure';
import { createPrivateKeySigner as createAppSigner } from '@/src/lib/marmot/signerAdapter';
import {
  bootstrapAccountClient,
  inboxRelayList,
  rebuildAccountForRelays,
  type AccountClient,
  type BootstrapInput,
} from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { FOREIGN_INBOX_RELAY_LIST_PREFIX } from '@/src/lib/marmot/client/inboxRelayOwnership';
import { createClientTransport, type ClientPool } from '@/src/lib/marmot/client/transport';
import { buildGroupRumor, createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';

const SECRET_A = '11'.repeat(32);
const SECRET_B = '22'.repeat(32);

let relay: FakeRelay;
let relayUrl: string;
const opened: AccountClient[] = [];

beforeEach(async () => {
  relay = new FakeRelay();
  relayUrl = await relay.start();
});

afterEach(async () => {
  for (const a of opened.splice(0)) await a.teardown().catch(() => undefined);
  await relay.stop();
});

function baseInput(secret: string, persistence = createMemoryPersistence(), calls: string[] = []): BootstrapInput {
  const backend = createMemoryStorage({ persistence, leaseTimeoutMs: 200 });
  return {
    eventSigner: createAppSigner(secret),
    signerKind: 'local',
    relays: [relayUrl],
    history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: {
      groupRemoved: () => calls.push('groupRemoved'),
      inboxDisposition: () => calls.push('inboxDisposition'),
      welcomeDeclined: () => calls.push('welcomeDeclined'),
      intentFailed: () => calls.push('intentFailed'),
      storeIncompatible: () => calls.push('storeIncompatible'),
      groupBranchSwitched: () => calls.push('groupBranchSwitched'),
    },
    inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof: () => undefined },
    onGroupNotification: () => undefined,
    inboxRelayList: { ensure: async () => { calls.push('10050'); } },
    clientOptions: { historyTimeoutMs: 500, historySilenceThreshold: 1 },
    seams: {
      isSecureContext: () => true,
      openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }),
    },
  };
}

async function boot(input: BootstrapInput): Promise<AccountClient> {
  const result = await bootstrapAccountClient(input);
  if (result.status !== 'ready') throw new Error(`bootstrap not ready: ${JSON.stringify(result)}`);
  opened.push(result.account);
  return result.account;
}

describe('bootstrap against real library clients (AC-BOOT-2, AC-TRANS-1)', () => {
  it('publishes a last-resort key package for each group profile and calls the 10050 port once', async () => {
    const calls: string[] = [];
    const account = await boot(baseInput(SECRET_A, undefined, calls));
    expect(account.ensure).toEqual({ keyPackage: 'created', inboxRelayList: 'ok' });
    expect(calls.filter((c) => c === '10050')).toHaveLength(1);

    const kps = relay.storedEvents.filter((e) => e.kind === 30443);
    expect(kps.map(keyPackageProfile).sort()).toEqual(['current', 'legacy']);
    expect(kps[0].pubkey).toBe(account.handle.pubkey);
    expect(relay.storedEvents.filter((e) => e.kind === 443)).toHaveLength(0);
  });

  it('reuses both existing key packages (restart over the same stores)', async () => {
    const persistence = createMemoryPersistence();
    const first = await boot(baseInput(SECRET_A, persistence));
    await first.teardown();
    opened.length = 0;
    const second = await boot(baseInput(SECRET_A, persistence));
    expect(second.ensure.keyPackage).toBe('present');
    expect(relay.storedEvents.filter((e) => e.kind === 30443)).toHaveLength(2);
  });

  it('lets a Legacy group admin invite a fresh account', async () => {
    const legacyInput = baseInput(SECRET_A);
    // The public constructor now creates only Current groups. Seed a real
    // Legacy group using the SDK's own profile fixture seam.
    const { createMarmotClientWith } = await import('../../../../node_modules/@941design/marmot/dist/client/create-client.js');
    legacyInput.seams!.createMarmotClient = options => createMarmotClientWith(options, { protocolProfileForTest: 'legacy' });
    const alice = await boot(legacyInput);
    const bob = await boot(baseInput(SECRET_B));
    const group = await alice.handle.client.groups.create('Legacy');
    expect(group.protocolProfile).toBe('legacy');
    const slots = await bob.handle.client.keyPackages.list();
    const current = slots.find(slot => keyPackageProfile(slot) === 'current')!;
    // Several newer Current slots must not crowd the Legacy slot out of lookup.
    for (let i = 0; i < 7; i++) {
      const event = await bob.handle.client.signer.signEvent({
        kind: current.kind, created_at: current.created_at + i + 1, content: current.content,
        tags: current.tags.map(tag => tag[0] === 'd' ? ['d', `current-${i}`] : tag),
      });
      relay.publish(event);
    }
    const lookup = createKeyPackageLookup({ transport: alice.transport, defaultRelays: [relayUrl] });
    const found = await lookup.lookup(bob.handle.pubkey, { profile: group.protocolProfile });
    if (!found.ok) throw new Error(found.reason);
    expect(found.candidates.map(keyPackageProfile)).toEqual(['legacy']);
    await group.synced();
    expect(await group.invite([found.candidates[0]]))
      .toMatchObject([{ status: 'delivered' }]);
    await expect.poll(async () => (await bob.handle.client.invitations.pending()).length).toBe(1);
    const invite = (await bob.handle.client.invitations.pending())[0];
    expect((await bob.handle.client.invitations.accept(invite.id)).members()).toContain(bob.handle.pubkey);
  });

  it('adds a Current key package alongside a persisted Legacy slot on upgrade', async () => {
    const persistence = createMemoryPersistence();
    const old = baseInput(SECRET_A, persistence);
    old.seams!.ensureKeyPackage = async client => {
      await client.keyPackages.create({ lastResort: true, profile: 'legacy' });
      return 'created';
    };
    const first = await boot(old);
    const [legacy] = await first.handle.client.keyPackages.list();
    await first.teardown();
    const second = await boot(baseInput(SECRET_A, persistence));
    expect(second.ensure.keyPackage).toBe('created');
    const slots = await second.handle.client.keyPackages.list();
    expect(slots).toHaveLength(2);
    expect(slots.map(slot => slot.id)).toContain(legacy.id);
  });

  it('exposes a live handle: leaseHeld flips to false after teardown and the client throws disposed', async () => {
    const account = await boot(baseInput(SECRET_A));
    expect(account.handle.leaseHeld()).toBe(true);
    await account.teardown();
    expect(account.handle.leaseHeld()).toBe(false);
    expect(() => account.handle.client.groups.list()).toThrow(/dispos/i);
  });
});

describe('relay-recovery signal handed to onAccountOpened (S5, AC-HAND-2(c))', () => {
  it('the 4th argument registers a listener on the transport\'s public-relay recovery for the account\'s relays, with the caller\'s abort signal', async () => {
    const input = baseInput(SECRET_A);
    const recovery = vi.fn();
    input.seams!.createTransport = (relays) => ({ ...createClientTransport({ relays }), onPublicRelayRecovered: recovery });
    let register: ((listener: () => void, signal: AbortSignal) => void) | undefined;
    input.onAccountOpened = (_handle, _transport, _attach, onRelayRecovered) => { register = onRelayRecovered; };
    await boot(input);
    expect(register).toBeTypeOf('function');
    const listener = () => undefined;
    const controller = new AbortController();
    register!(listener, controller.signal);
    expect(recovery).toHaveBeenCalledWith([relayUrl], listener, controller.signal);
  });

  it('a transport without a recovery signal yields no registrar (the session start alone asks)', async () => {
    const input = baseInput(SECRET_A);
    input.seams!.createTransport = (relays) => ({ ...createClientTransport({ relays }), onPublicRelayRecovered: undefined });
    let seen = 'unset' as unknown;
    input.onAccountOpened = (_handle, _transport, _attach, onRelayRecovered) => { seen = onRelayRecovered; };
    await boot(input);
    expect(seen).toBeUndefined();
  });
});

it('holds legacy pending publications across upgrade and sends ordinary rumors after explicit revocation', async () => {
  const persistence = createMemoryPersistence();
  const oldInput = baseInput(SECRET_A, persistence);
  let blockPublications = false;
  oldInput.seams!.createTransport = (relays) => {
    const network = createClientTransport({ relays });
    const real = network.transport;
    return { ...network, transport: { ...real, async publish(targets, event, opts) {
      if (blockPublications && event.kind === 445) throw new Error('relay unreachable');
      return real.publish(targets, event, opts);
    } } };
  };
  const old = await boot(oldInput);
  const before = await old.handle.client.groups.create('Upgrade');
  await before.synced();
  blockPublications = true;
  const legacy = buildGroupRumor(old.handle.pubkey, 9, 'legacy offline send', [], Math.floor(Date.now() / 1000));
  await expect(before.send({ type: 'application', rumor: legacy })).rejects.toMatchObject({ code: 'publish-failed' });
  expect(await before.pendingIntents()).toEqual([expect.objectContaining({ kind: 'application' })]);
  await old.teardown();

  const input = baseInput(SECRET_A, persistence);
  input.guardApplicationPublications = true;
  const publication = vi.fn();
  input.clientEvents.publication = publication;
  const current = await boot(input);
  const group = current.groups[0];
  await group.synced();
  const [held] = await group.pendingIntents();
  expect(held).toMatchObject({ rumorId: legacy.id, hold: { reason: 'missing-reference' } });
  expect(relay.storedEvents.some((event) => event.id === held.eventId)).toBe(false);
  expect(publication).toHaveBeenCalledWith(expect.objectContaining({
    intentId: held.intentId, outcome: 'held', reason: 'missing-reference',
  }));
  await group.revokeIntent(held.intentId, 'legacy send cancelled');
  expect(await group.publicationOutcomes()).toEqual([expect.objectContaining({ intentId: held.intentId, outcome: 'revoked' })]);
  await group.acknowledgePublicationOutcomes([held.intentId]);

  const tracker = createOwnRowTracker({ ports: { setStatus: () => undefined } });
  try {
    const sender = createGroupRumorSender({ ownPubkey: current.handle.pubkey, guardApplicationPublications: true, tracker });
    await expect(group.send({ type: 'application', rumor: legacy })).rejects.toMatchObject({
      code: 'send-rejected', details: { reason: 'missing-operation-ref' },
    });
    await sender.sendGroupRumor(group, 9, 'ordinary guarded send', []);
    const outcomes = await group.publicationOutcomes();
    expect(outcomes).toEqual([expect.objectContaining({
      operationRef: expect.stringMatching(/^few:send:/), outcome: 'confirmed', handoffs: 1,
    })]);
    expect(relay.storedEvents.some((event) => event.id === outcomes[0].eventId)).toBe(true);

    const unconditioned = `few:decline:${'aa'.repeat(32)}:e7157781-f03c-4e14-a2a4-be62915f2984`;
    await expect(group.send({ type: 'application', rumor: legacy, operationRef: unconditioned }))
      .rejects.toMatchObject({ code: 'publish-failed', details: { reason: 'publication-held' } });
    const [decline] = await group.pendingIntents();
    expect(decline).toMatchObject({ operationRef: unconditioned, handoffs: 0 });
    expect(relay.storedEvents.some((event) => event.id === decline.eventId)).toBe(false);
  } finally {
    tracker.dispose();
  }
});

describe('the app-owned pool carries the library client (AC-TRANS-1)', () => {
  /** A real SimplePool whose members are recorded into `log`. */
  function spyPool(log: string[]): ClientPool {
    const real = new SimplePool();
    return {
      publish: (...a) => { log.push('pool.publish'); return real.publish(...a); },
      subscribeMany: (...a) => { log.push('pool.subscribeMany'); return real.subscribeMany(...a); },
      subscribeManyEose: (...a) => { log.push('pool.subscribeManyEose'); return real.subscribeManyEose(...a); },
      ensureRelay: (...a) => { log.push('pool.ensureRelay'); return real.ensureRelay(...a); },
      get maxWaitForConnection() { return real.maxWaitForConnection; },
      set maxWaitForConnection(v: number) { real.maxWaitForConnection = v; },
      close: (...a) => { log.push('pool.close'); return real.close(...a); },
      destroy: () => { log.push('pool.destroy'); return real.destroy(); },
    } as ClientPool;
  }

  it('publish and subscribe go through the injected pool; teardown destroys it once, after client.dispose()', async () => {
    const log: string[] = [];
    const input = baseInput(SECRET_A);
    input.seams = {
      ...input.seams,
      createTransport: (relays) => createClientTransport({ relays, createPool: () => spyPool(log) }),
      createMarmotClient: ((o: Parameters<typeof libCreateMarmotClient>[0]) => {
        const client = libCreateMarmotClient(o);
        const dispose = client.dispose.bind(client);
        client.dispose = () => { log.push('client.dispose'); return dispose(); };
        return client;
      }) as typeof libCreateMarmotClient,
    };
    const account = await boot(input);
    // Bootstrap created a key package (publish) and started the inbox (subscription): both over our pool.
    expect(relay.storedEvents.some((e) => e.kind === 30443)).toBe(true);
    expect(log).toContain('pool.publish');
    expect(log.some((l) => l === 'pool.subscribeMany' || l === 'pool.subscribeManyEose')).toBe(true);
    expect(log).not.toContain('pool.destroy');

    await account.teardown();
    await account.teardown(); // idempotent
    expect(log.filter((l) => l === 'pool.destroy')).toHaveLength(1);
    expect(log.filter((l) => l === 'client.dispose')).toHaveLength(1);
    expect(log.indexOf('client.dispose')).toBeLessThan(log.indexOf('pool.destroy'));
  });
});

describe('two accounts over one persistence (AC-BOOT-3)', () => {
  it('account B sees none of account A\'s groups', async () => {
    const persistence = createMemoryPersistence();
    const a = await boot(baseInput(SECRET_A, persistence));
    const group = await a.handle.client.groups.create('Only A');
    const groupId = group.id;
    expect((await a.handle.client.groups.list()).map((g) => g.id)).toContain(groupId);
    await a.teardown();
    opened.length = 0;

    const b = await boot(baseInput(SECRET_B, persistence));
    expect(b.handle.pubkey).not.toBe(a.handle.pubkey);
    expect((await b.handle.client.groups.list()).map((g) => g.id)).not.toContain(groupId);
    expect(b.groups).toHaveLength(0);

    // and A, on reopening, still has its group
    await b.teardown();
    opened.length = 0;
    const a2 = await boot(baseInput(SECRET_A, persistence));
    expect(a2.groups.map((g) => g.id)).toContain(groupId);
  });
});

describe('group notifications attach (AC-BOOT-1 step 7)', () => {
  it('attachGroup wires a listener that receives the own confirmed message', async () => {
    const seen: string[] = [];
    const input = baseInput(SECRET_A);
    input.onGroupNotification = (_g, n) => { seen.push(n.type); };
    const account = await boot(input);
    const group = await account.handle.client.groups.create('Chat');
    account.attachGroup(group);
    account.attachGroup(group); // idempotent
    const { getEventHash } = await import('nostr-tools/pure');
    const rumor = { pubkey: account.handle.pubkey, created_at: Math.floor(Date.now() / 1000), kind: 9, tags: [] as string[][], content: 'hello' };
    const id = getEventHash(rumor);
    await group.send({ type: 'application', rumor: { ...rumor, id } });
    await expect.poll(() => seen.filter((t) => t === 'message').length, { timeout: 10_000 }).toBe(1);
  });
});

describe('structural attach against the real library (groupCreated / groupJoined, rejoin)', () => {
  async function keyPackageOf(from: AccountClient, pubkey: string) {
    return new Promise<import('@941design/nostr-events/event').NostrEvent>((resolve, reject) => {
      const timer = setTimeout(() => { stop(); reject(new Error('no key package observed')); }, 15_000);
      const stop = from.handle.client.keyPackages.observe(pubkey, (event) => {
        if (keyPackageProfile(event) !== 'current') return;
        clearTimeout(timer);
        queueMicrotask(stop);
        resolve(event);
      });
    });
  }
  async function sendKind9(account: AccountClient, group: Awaited<ReturnType<AccountClient['handle']['client']['groups']['create']>>, content: string) {
    const { getEventHash } = await import('nostr-tools/pure');
    const rumor = { pubkey: account.handle.pubkey, created_at: Math.floor(Date.now() / 1000), kind: 9, tags: [] as string[][], content };
    await group.send({ type: 'application', rumor: { ...rumor, id: getEventHash(rumor) } });
  }

  it('repairs signed transitions lost after expansion without changing epoch or copying chat', async ({ onTestFinished }) => {
    const other = new FakeRelay();
    const second = await other.start();
    onTestFinished(() => other.stop());
    const input = baseInput(SECRET_A);
    input.groupRecovery = {
      peerRelays: [relayUrl], recoveryRelays: routes => routes.includes(second) ? [] : [second],
    };
    const a = await boot(input);
    const group = await a.handle.client.groups.create('Recover copies', { relays: [relayUrl] });
    await group.synced();
    for (let i = 0; i < 7; i++) await group.rename('Change ' + i);
    expect(other.storedEvents.filter(e => e.kind === 445)).toHaveLength(0);
    await group.expandRelays();
    expect(group.relays).toContain(second);
    const originals = other.storedEvents.filter(e => e.kind === 445).map(e => e.id);
    expect(originals.length).toBe(8);
    await sendKind9(a, group, 'Do not copy this chat');
    const all = other.storedEvents.filter(e => e.kind === 445);
    relay.storedEvents.splice(0);
    expect(all.length).toBe(9);
    const before = group.epoch;
    other.storedEvents.splice(0);
    const control = new AbortController();
    expect(await group.repairTransitionCopies(control.signal)).toContain(second);
    expect(other.storedEvents.filter(e => e.kind === 445).map(e => e.id).sort()).toEqual(originals.sort());
    expect(await group.repairTransitionCopies(control.signal, true)).toContain(second);
    expect(other.storedEvents.filter(e => e.kind === 445).map(e => e.id).sort()).toEqual(all.map(e => e.id).sort());
    expect(relay.storedEvents.filter(e => e.kind === 445).map(e => e.id).sort()).toEqual(all.map(e => e.id).sort());
    expect(group.epoch).toBe(before);
    control.abort();
    await expect(group.repairTransitionCopies(control.signal)).rejects.toThrow();
  }, 20_000);

  for (const scenario of ['lost ACK', 'lost mirror', 'retired parent']) it(`rotates one persistently failing route (${scenario})`, async ({ onTestFinished }) => {
    const retire = scenario === 'retired parent';
    const loseAck = scenario !== 'lost mirror';
    const degraded = new FakeRelay();
    const standby = new FakeRelay();
    const old = await degraded.start();
    const next = await standby.start();
    let stopped = false;
    onTestFinished(async () => { if (!stopped) await degraded.stop(); });
    onTestFinished(() => standby.stop());
    let now = Date.now();
    let fail = true;
    let offline = false;
    let readable = false;
    let hideCommit = true;
    let ascended = false;
    let standbyProbe: (() => void) | undefined;
    const memberStore = createMemoryPersistence();
    const liveRoutes: string[][] = [];
    const publications: { targets: string[]; id: string }[] = [];
    const persistence = createMemoryPersistence();
    function configured(secret = SECRET_A) {
      const input = baseInput(secret, secret === SECRET_A ? persistence : memberStore);
      input.groupRecovery = {
        peerRelays: [relayUrl], recoveryRelays: () => [],
        rotationRelays: routes => routes.includes(old) && routes.includes(relayUrl) ? [next] : [],
      };
      input.clientOptions = { ...input.clientOptions, maxPublishAttempts: 1, clock: { now: () => now }, timers: {
        set(callback, ms) {
          if (ms === 900000 && secret === SECRET_B) standbyProbe = callback;
          return setTimeout(callback, ms === 5000 && secret === SECRET_B ? 5 : ms);
        },
        clear(timer) { clearTimeout(timer as ReturnType<typeof setTimeout>); },
      } };
      input.seams!.createTransport = relays => {
        const base = createClientTransport({ relays });
        const network = base.transport;
        const connect = base.pool.ensureRelay.bind(base.pool);
        // Keep live traffic independent of this failed maintenance connection.
        const pool = Object.create(base.pool);
        pool.ensureRelay = (url: string) => {
          if (url === old && offline && loseAck) return Promise.reject('connection timed out');
          return connect(url);
        };
        return { ...base, pool, transport: { ...network,
          async publish(targets, event, opts) {
            publications.push({ targets, id: event.id });
            if (targets.includes(old) && standby.storedEvents.some(e => e.id === event.id)) return {};
            const responses = await network.publish(targets, event, opts);
            if (loseAck && hideCommit && targets.includes(next) && new Set(standby.storedEvents.filter(e => e.kind === 445).map(e => e.id)).size > (retire ? 2 : 1)) return {};
            return responses;
          },
          subscription(targets, filter) {
            liveRoutes.push([...targets]);
            return network.subscription(targets, filter);
          },
          async requestWithDeadline(targets, filters, opts) {
            if (targets.includes(next) && hideCommit && new Set(standby.storedEvents.filter(e => e.kind === 445).map(e => e.id)).size > (retire ? 2 : 1))
              return { events: [], timedOut: false, eosedRelays: targets, silentRelays: [] };
            if (offline && loseAck && targets.includes(old) && [filters].flat().some(f => f.ids))
              return { events: [], timedOut: loseAck, eosedRelays: [], silentRelays: [old] };
            if ([filters].flat().some(f => f.ids) && ((targets.includes(old) && fail && (!offline || loseAck)) || (targets.includes(next) && !readable)))
              return { events: [], timedOut: false, eosedRelays: targets, silentRelays: [] };
            const result = await network.requestWithDeadline(targets, filters, opts);
            const filter = [filters].flat()[0];
            if (secret === SECRET_B && targets.includes(next) && filter.kinds?.includes(445)) {
              if ((filter.since ?? 0) > 0) ascended = true;
              return { ...result, events: [...result.events].sort((a, b) => b.created_at - a.created_at).slice(0, 3) };
            }
            if (targets.includes(relayUrl) && [filters].flat().some(f => f.ids))
              return { ...result, timedOut: true };
            return result;
        } } };
      };
      return input;
    }
    const a = await boot(configured());
    const b = await boot(configured(SECRET_B));
    const group = await a.handle.client.groups.create('Managed', { relays: [relayUrl, old] });
    await group.synced();
    await group.invite([await keyPackageOf(a, b.handle.pubkey)]);
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length).toBe(1);
    const joined = await b.handle.client.invitations.accept((await b.handle.client.invitations.pending())[0].id);
    await joined.synced();
    if (retire) {
      await group.setAdmins([a.handle.pubkey, b.handle.pubkey]);
      await expect.poll(() => joined.isActiveAdmin(b.handle.pubkey)).toBe(true);
    }
    const id = group.id;
    const epoch = group.epoch;
    const signal = new AbortController().signal;
    await sendKind9(a, group, 'Pre-rotation chat');
    const before = relay.storedEvents.filter(e => e.kind === 445);
    expect(before).toHaveLength(retire ? 3 : 2);
    const hour = 3600_000;
    // A responsive relay with an incomplete archive must never be rotated.
    for (let i = 0; i <= 12; i++) {
      await group.repairTransitionCopies(signal, true, true);
      now += 2 * hour;
    }
    expect(standby.storedEvents).toHaveLength(0);
    offline = true;
    await group.repairTransitionCopies(signal, true, true);
    now += hour;
    offline = fail = false;
    await group.repairTransitionCopies(signal, true, true);
    if (!loseAck) {
      await degraded.stop(); // Real refused connection through SimplePool, including synthetic EOSE.
      stopped = true;
    }
    offline = fail = true;
    await group.repairTransitionCopies(signal, true, true);
    now += 3 * hour; // A long offline gap breaks even an established failure streak.
    for (let i = 0; i < 12; i++) {
      await group.repairTransitionCopies(signal, true, true);
      now += 2 * hour;
    }
    expect(standby.storedEvents).toHaveLength(0);
    await a.teardown();
    let admin = await boot(configured());
    let restored = (await admin.handle.client.groups.get(id))!;
    await restored.synced();
    await restored.repairTransitionCopies(signal, true, true);
    expect(standby.storedEvents.map(e => e.id)).toContain(before[0].id);
    expect(restored.epoch).toBe(epoch);
    expect(liveRoutes.some(route => route.includes(next))).toBe(false);
    readable = true;
    now += 300000;
    await expect(restored.repairTransitionCopies(signal, true, true)).rejects.toMatchObject({ code: 'publish-failed' });
    expect(restored.epoch).toBe(epoch);
    expect(joined.epoch).toBe(epoch);
    expect(await restored.rotationPending()).toBe(true);
    const writes = standby.storedEvents.length;
    await restored.recheckRotation();
    expect(standby.storedEvents).toHaveLength(writes);
    expect(await restored.rotationPending()).toBe(true);
    await expect(restored.rename('Blocked')).rejects.toMatchObject({ code: 'commit-pending' });
    if (retire) {
      await joined.rename('Competing update');
      await expect.poll(() => restored.epoch).toBe(epoch + BigInt(1));
      await restored.recheckRotation();
      expect(await restored.rotationPending()).toBe(true);
      for (let n = 0; n < 7; n++) await joined.rename('Move forward ' + n);
      await expect.poll(() => restored.epoch).toBe(joined.epoch);
      await restored.recheckRotation();
      expect(await restored.rotationPending()).toBe(false);
      await restored.rename('Unblocked');
      expect(restored.relays).toContain(old);
      return;
    }
    if (loseAck) {
      await admin.teardown();
      hideCommit = false;
      admin = await boot(configured());
      restored = (await admin.handle.client.groups.get(id))!;
      await restored.synced();
    } else {
      hideCommit = false;
      const commit = standby.storedEvents.find(e => !before.some(oldEvent => oldEvent.id === e.id))!;
      publications.length = 0;
      await restored.recheckRotation();
      expect(publications.filter(p => p.id === commit.id)).toEqual([{ targets: expect.arrayContaining([old, relayUrl]), id: commit.id }]);
      expect(publications.some(p => p.targets.includes(next))).toBe(false);
    }
    await expect.poll(() => restored.epoch, { timeout: 8000 }).toBe(epoch + BigInt(1));
    expect(await restored.rotationPending()).toBe(false);
    expect(restored.relays).toEqual([relayUrl, next].sort());
    // The mirror was lost on both old relays, but they still answer requests.
    expect(joined.relays).toContain(old);
    expect(standbyProbe).toBeDefined();
    const signer = createAppSigner(SECRET_A);
    const filler = await Promise.all(Array.from({ length: 20 }, (_, index) => signer.signEvent({
      kind: 445, created_at: Math.floor(Date.now() / 1000) - 600 + index,
      tags: [['h', restored.nostrGroupId]], content: 'unrelated',
    })));
    standby.storedEvents.push(...filler);
    standbyProbe!();
    await expect.poll(() => joined.relays, { timeout: 5000 }).toEqual(restored.relays);
    expect(ascended).toBe(true);
    await restored.repairTransitionCopies(signal, true, true);
    expect(standby.storedEvents.map(e => e.id)).not.toContain(before[1].id);
    const count = new Set(standby.storedEvents.filter(e => e.kind === 445).map(e => e.id)).size;
    await sendKind9(admin, restored, 'New route');
    expect(new Set(standby.storedEvents.filter(e => e.kind === 445).map(e => e.id)).size).toBe(count + 1);
  }, 20_000);

  it('replaces only the approved member device in one epoch with an exact private offer', async () => {
    const a = await boot(baseInput(SECRET_A));
    const b = await boot(baseInput(SECRET_B));
    const witness = await boot(baseInput('33'.repeat(32)));
    const account = b.handle.pubkey;
    const group = await a.handle.client.groups.create('Replace', { relays: [relayUrl] });
    await group.synced();
    await group.invite([await keyPackageOf(a, account), await keyPackageOf(a, witness.handle.pubkey)]);
    await expect.poll(async () => (await witness.handle.client.invitations.pending()).length).toBe(1);
    const observer = await witness.handle.client.invitations.accept((await witness.handle.client.invitations.pending())[0].id);
    await observer.synced();
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length).toBe(1);
    const prior = await b.handle.client.invitations.accept((await b.handle.client.invitations.pending())[0].id);
    await prior.synced();
    const old = group.leaves(account)[0].leafKey;
    await group.setAdmins([a.handle.pubkey, account]);
    expect(group.isActiveAdmin(account)).toBe(true);
    await expect.poll(() => prior.isActiveAdmin(account)).toBe(true);
    const fresh = await boot(baseInput(SECRET_B));
    const { beginRecovery, requestRecovery, approveRecovery } = await import('@/src/lib/marmot/deviceRecovery');
    const challenge = await beginRecovery(a.handle, group.id, account);
    await expect(requestRecovery(a.handle, challenge.code)).rejects.toThrow();
    const response = await requestRecovery(fresh.handle, challenge.code);
    await expect.poll(async () => (await a.handle.client.invitations.offers(group.id)).length).toBe(1);
    const [offer] = await a.handle.client.invitations.offers(group.id);
    await expect(approveRecovery(a.handle, { ...challenge, code: challenge.code + 'x' }, response)).rejects.toThrow();
    const epoch = group.epoch;
    await expect(approveRecovery(a.handle, challenge, '00'.repeat(32))).rejects.toThrow();
    await expect(approveRecovery(a.handle, { ...challenge, parent: '00'.repeat(32) }, response)).rejects.toThrow();
    await expect(group.replaceDevice(offer.keyPackageEvent, '00'.repeat(32), epoch, challenge.parent)).rejects.toThrow();
    expect(group.leaves(account)[0].leafKey).toBe(old);
    expect(await approveRecovery(a.handle, challenge, response)).toBe('delivered');
    await expect.poll(() => observer.epoch).toBe(epoch + BigInt(1));
    expect(observer.leaves(account)).toEqual(group.leaves(account));
    expect(group.epoch).toBe(epoch + BigInt(1));
    expect(group.leaves(account)).toHaveLength(1);
    expect(group.isActiveAdmin(account)).toBe(false);
    expect(group.leaves(account)[0].leafKey).not.toBe(old);
    await expect(group.replaceDevice(offer.keyPackageEvent, old, epoch, challenge.parent)).rejects.toThrow();
    await expect.poll(async () => (await fresh.handle.client.invitations.pending()).length).toBe(1);
    const joined = await fresh.handle.client.invitations.accept((await fresh.handle.client.invitations.pending())[0].id);
    await joined.synced();
    expect(joined.id).toBe(group.id);
    expect(joined.isActiveAdmin(account)).toBe(false);
    await sendKind9(fresh, joined, 'Back');
    await expect(sendKind9(b, prior, 'Retired')).rejects.toThrow();
  }, 20_000);

  it('repairs incoming chat after restart and suppresses a deleted original', async () => {
    const persistence = createMemoryPersistence();
    const input = baseInput(SECRET_A, persistence);
    input.groupRecovery = { peerRelays: [relayUrl], recoveryRelays: () => [] };
    const seen: string[] = [];
    input.onGroupNotification = (_g, n) => { if (n.type === 'message') seen.push(n.eventId); };
    const a = await boot(input);
    const b = await boot(baseInput(SECRET_B));
    const group = await a.handle.client.groups.create('Copies', { relays: [relayUrl] });
    await group.synced();
    a.attachGroup(group);
    await group.invite([await keyPackageOf(a, b.handle.pubkey)]);
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length).toBe(1);
    const joined = await b.handle.client.invitations.accept((await b.handle.client.invitations.pending())[0].id);
    await joined.synced();
    const { getEventHash } = await import('nostr-tools/pure');
    async function send(kind: number, content: string, tags: string[][] = []) {
      const rumor = { pubkey: b.handle.pubkey, created_at: Math.floor(Date.now() / 1000), kind, tags, content };
      const id = getEventHash(rumor);
      await joined.send({ type: 'application', rumor: { ...rumor, id } });
      return id;
    }
    await send(9, 'keep');
    const id = await send(9, 'remove');
    await send(5, '', [['e', id]]);
    await expect.poll(() => seen.length).toBe(3);
    const groupId = group.id;
    await b.teardown();
    await a.teardown();
    relay.storedEvents.splice(0);
    const admin = await boot({ ...baseInput(SECRET_A, persistence), groupRecovery: input.groupRecovery });
    const restored = (await admin.handle.client.groups.get(groupId))!;
    await restored.synced();
    await restored.repairTransitionCopies(new AbortController().signal, true);
    const ids = relay.storedEvents.map(e => e.id);
    expect(ids).toContain(seen[0]);
    expect(ids).not.toContain(seen[1]);
    expect(ids).toContain(seen[2]);
  }, 20_000);

  it('withholds the expansion when a replacement acknowledges but cannot serve the parent', async ({ onTestFinished }) => {
    const next = new FakeRelay();
    const url = await next.start();
    onTestFinished(() => next.stop());
    const input = baseInput(SECRET_A);
    input.seams!.createMarmotClient = options => libCreateMarmotClient({
      ...options, relays: { ...options.relays, recoveryRelays: () => [url] },
    });
    input.seams!.createTransport = relays => {
      const base = createClientTransport({ relays });
      const network = base.transport;
      return { ...base, transport: { ...network, async requestWithDeadline(targets, filters, opts) {
        if (targets.includes(url) && [filters].flat().some(f => f.ids)) {
          return { events: [], timedOut: false, eosedRelays: targets, silentRelays: [] };
        }
        return network.requestWithDeadline(targets, filters, opts);
      } } };
    };
    const a = await boot(input);
    const group = await a.handle.client.groups.create('Parent');
    await group.synced();
    await group.rename('Before expansion');
    const before = group.epoch;
    const ids = new Set(relay.storedEvents.filter(e => e.kind === 445).map(e => e.id));
    await expect(group.expandRelays()).rejects.toThrow();
    expect(group.epoch).toBe(before);
    expect(group.relays).toEqual([relayUrl]);
    expect(next.storedEvents.length).toBeGreaterThan(0);
    expect(next.storedEvents.every(e => ids.has(e.id))).toBe(true);
  });

  it('recovers authenticated routing after every old group relay disappears, even with the admin offline', async ({ onTestFinished }) => {
    const original = new FakeRelay();
    const old = await original.start();
    const refusing = new FakeRelay({ publishOk: () => ({ ok: false, message: 'blocked: unavailable' }) });
    const refused = await refusing.start();
    onTestFinished(() => refusing.stop());
    let stopped = false;
    onTestFinished(async () => { if (!stopped) await original.stop(); });
    const alice = createMemoryPersistence();
    const bob = createMemoryPersistence();
    function configured(secret: string, persistence: typeof alice) {
      const input = baseInput(secret, persistence);
      input.groupRecovery = {
        peerRelays: [relayUrl],
        recoveryRelays: current => current.includes(old) && !current.includes(relayUrl) ? [relayUrl, refused] : [],
      };
      return input;
    }
    const a = await boot(configured(SECRET_A, alice));
    const b = await boot(configured(SECRET_B, bob));
    const group = await a.handle.client.groups.create('Isolated', { relays: [old] });
    const id = group.id;
    const route = group.nostrGroupId;
    await group.synced();
    await group.invite([await keyPackageOf(a, b.handle.pubkey)]);
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length).toBe(1);
    const joined = await b.handle.client.invitations.accept((await b.handle.client.invitations.pending())[0].id);
    await joined.synced();
    await expect(joined.repairTransitionCopies(new AbortController().signal)).rejects.toMatchObject({ details: { reason: 'not-admin' } });
    await expect(joined.expandRelays()).rejects.toMatchObject({ details: { reason: 'not-admin' } });
    await b.teardown();
    // Cross the five-epoch SDK rewind horizon before losing the only relay.
    for (let index = 0; index < 8; index++) await group.rename('Missed ' + index);
    await group.rename('While away');
    await a.teardown();
    await original.stop();
    stopped = true;

    const admin = await boot(configured(SECRET_A, alice));
    const restored = (await admin.handle.client.groups.get(id))!;
    await restored.synced();
    // No action by the returning admin. Bootstrap performs the authenticated upgrade.
    await expect.poll(() => restored.relays, { timeout: 20_000 }).toEqual([old, relayUrl, refused].sort());
    expect(restored.nostrGroupId).toBe(route);
    const epoch = restored.epoch;
    await restored.expandRelays();
    expect(restored.epoch).toBe(epoch);
    expect(relay.storedEvents.some(e => e.kind === 445)).toBe(true);
    await admin.teardown();

    const returning = configured(SECRET_B, bob);
    // Force descending and ascending history windows. Signed unrelated ciphertext
    // must not prevent the member reaching the transition in the newest window.
    const signer = createAppSigner(SECRET_A);
    const filler = await Promise.all(Array.from({ length: 48 }, (_, index) => signer.signEvent({
      kind: 445, created_at: Math.floor(Date.now() / 1000) - 600 + index,
      tags: [['h', route]], content: 'unrelated',
    })));
    let ascended = false;
    returning.seams!.createTransport = relays => {
      const base = createClientTransport({ relays });
      const network = base.transport;
      return { ...base, transport: { ...network, async requestWithDeadline(targets, filters, opts) {
        const result = await network.requestWithDeadline(targets, filters, opts);
        const filter = [filters].flat()[0];
        if (!targets.includes(relayUrl) || !filter.kinds?.includes(445)) return result;
        const since = filter.since ?? 0;
        if (since > filler[0].created_at && since <= filler[filler.length - 1].created_at) ascended = true;
        const events = [...result.events, ...filler.filter(e => e.created_at >= since && e.created_at <= (filter.until ?? Infinity))]
          .sort((a, b) => b.created_at - a.created_at).slice(0, 3);
        return { ...result, events };
      } } };
    };
    const member = await boot(returning);
    const recovered = (await member.handle.client.groups.get(id))!;
    await expect.poll(() => recovered.relays, { timeout: 15_000 }).toEqual([old, relayUrl, refused].sort());
    await recovered.synced();
    expect(recovered.epoch).toBe(epoch);
    expect(ascended).toBe(true);
    expect(recovered.name).toBe('While away');
    expect(recovered.nostrGroupId).toBe(route);
    const count = relay.storedEvents.filter(e => e.kind === 445).length;
    await sendKind9(member, recovered, 'Recovered');
    expect(relay.storedEvents.filter(e => e.kind === 445)).toHaveLength(count + 1);
  }, 45_000);

  it('recovers a commit made after the Welcome was sent and before it was accepted', async () => {
    const a = await boot(baseInput(SECRET_A));
    const b = await boot(baseInput(SECRET_B));
    const group = await a.handle.client.groups.create('Before');
    await group.synced();
    await group.invite([await keyPackageOf(a, b.handle.pubkey)]);
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length).toBe(1);
    await group.rename('After');
    for (let i = relay.storedEvents.length - 1; i >= 0; i--) {
      if (relay.storedEvents[i].kind === 445) relay.storedEvents.splice(i, 1);
    }
    const [welcome] = await b.handle.client.invitations.pending();
    const joined = await b.handle.client.invitations.accept(welcome.id);
    b.attachGroup(joined);
    await expect.poll(() => joined.name, { timeout: 15_000 }).toBe('After');
    expect(relay.storedEvents.some(e => e.kind === 4464)).toBe(true);
  }, 30_000);

  it.each([false, true])('recovers a missed rename through a peer (group history stalled: %s)', async stalled => {
    const persistence = createMemoryPersistence();
    const a = await boot(baseInput(SECRET_A));
    const b = await boot(baseInput(SECRET_B, persistence));
    const group = await a.handle.client.groups.create('Before');
    await group.synced();
    await group.invite([await keyPackageOf(a, b.handle.pubkey)]);
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length).toBe(1);
    const joined = await b.handle.client.invitations.accept((await b.handle.client.invitations.pending())[0].id);
    await joined.synced();
    await b.teardown();
    await group.rename('After');
    await expect.poll(() => group.name).toBe('After');
    for (let i = relay.storedEvents.length - 1; i >= 0; i--) {
      if (relay.storedEvents[i].kind === 445) relay.storedEvents.splice(i, 1);
    }
    const input = baseInput(SECRET_B, persistence);
    let historyStarted = false;
    let releaseHistory!: () => void;
    const gate = new Promise<void>(resolve => { releaseHistory = resolve; });
    if (stalled) {
      input.seams!.createTransport = relays => {
        const base = createClientTransport({ relays });
        const network = base.transport;
        return { ...base, transport: { ...network, async requestWithDeadline(targets, filters, opts) {
          if ([filters].flat().some(f => f.kinds?.includes(445))) {
            historyStarted = true;
            await gate;
          }
          return network.requestWithDeadline(targets, filters, opts);
        } } };
      };
    }
    try {
      const returning = await boot(input);
      const restored = await returning.handle.client.groups.get(group.id);
      await expect.poll(() => restored?.name, { timeout: 15_000 }).toBe('After');
      expect(relay.storedEvents.some(e => e.kind === 4464)).toBe(true);
      if (stalled) expect(historyStarted).toBe(true);
    } finally {
      releaseHistory();
    }
  }, 30_000);

  it('create -> join -> abandon -> rejoin the same group id: the notification listener is attached to every handle without any attachGroup call', async () => {
    const seenA: string[] = [];
    const seenB: string[] = [];
    const inputA = baseInput(SECRET_A);
    inputA.onGroupNotification = (g, n) => { seenA.push(`${g.id}:${n.type}`); };
    const inputB = baseInput(SECRET_B);
    inputB.onGroupNotification = (g, n) => { seenB.push(`${g.id}:${n.type}`); };
    const a = await boot(inputA);
    const b = await boot(inputB);

    // created group: attached structurally (the app never calls attachGroup here)
    const groupA = await a.handle.client.groups.create('Rejoin', { admins: [b.handle.pubkey] });
    const gid = groupA.id;
    const kp = await keyPackageOf(a, b.handle.pubkey);
    await groupA.synced();
    expect((await groupA.invite([kp]))[0].status).toBe('delivered');
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length, { timeout: 15_000 }).toBe(1);
    const joined1 = await b.handle.client.invitations.accept((await b.handle.client.invitations.pending())[0].id);
    expect(joined1.id).toBe(gid);

    await sendKind9(a, groupA, 'one');
    await expect.poll(() => seenB.filter((s) => s === `${gid}:message`).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    expect(seenA.some((s) => s === `${gid}:message`)).toBe(true);

    // B abandons; A removes B and invites again; B rejoins the SAME group id with a NEW handle
    await joined1.abandon();
    await groupA.removeMember(b.handle.pubkey);
    await groupA.synced();
    expect((await groupA.invite([await keyPackageOf(a, b.handle.pubkey)]))[0].status).toBe('delivered');
    await expect.poll(async () => (await b.handle.client.invitations.pending()).length, { timeout: 15_000 }).toBe(1);
    const joined2 = await b.handle.client.invitations.accept((await b.handle.client.invitations.pending())[0].id);
    expect(joined2.id).toBe(gid);
    expect(joined2 === joined1).toBe(false);

    const before = seenB.filter((s) => s === `${gid}:message`).length;
    await sendKind9(a, groupA, 'two');
    await expect.poll(() => seenB.filter((s) => s === `${gid}:message`).length, { timeout: 15_000 }).toBeGreaterThan(before);
  });
});


it('disposes the old client and rotates each key-package slot onto new relays on relay-settings save', async () => {
  const other = new FakeRelay();
  const otherUrl = await other.start();
  try {
    const persistence = createMemoryPersistence();
    const old = await boot({ ...baseInput(SECRET_A, persistence), inboxRelayList });
    await old.handle.client.keyPackages.create();
    const original = await old.handle.client.keyPackages.list();
    expect(original).toHaveLength(3);

    const transitions: string[] = [];
    const input = baseInput(SECRET_A, persistence);
    const next = await rebuildAccountForRelays({
      async teardown() {
        await old.teardown();
        expect(old.handle.leaseHeld()).toBe(false);
        transitions.push('disposed');
      },
    }, {
      ...input,
      relays: [otherUrl],
      seams: {
        ...input.seams,
        createMarmotClient(params) {
          expect(transitions).toEqual(['disposed']);
          expect(params.relays.defaults).toEqual([otherUrl]);
          transitions.push('created');
          return libCreateMarmotClient(params);
        },
      },
    }, [relayUrl]);
    expect(next.bootstrap.status).toBe('ready');
    if (next.bootstrap.status !== 'ready') throw new Error('Replacement bootstrap failed');
    opened.push(next.bootstrap.account);
    expect(next.rotationErrors).toEqual([]);
    expect(next.bootstrap.account.ensure.inboxRelayList).toBe('ok');
    expect(transitions).toEqual(['disposed', 'created']);

    const replacements = await next.bootstrap.account.handle.client.keyPackages.list();
    expect(replacements).toHaveLength(3);
    expect(replacements.every(({ id }) => !original.some((oldEvent) => oldEvent.id === id))).toBe(true);
    expect([...new Set(other.storedEvents.filter((event) => event.kind === 30443).map(({ id }) => id))].sort())
      .toEqual(replacements.map(({ id }) => id).sort());
    expect(other.storedEvents.find((event) => event.kind === 10050)).toMatchObject({
      content: '', tags: [['relay', otherUrl], ['client', 'few']],
    });
  } finally {
    await other.stop();
  }
}, 20_000);

it('receives a B-only inbox rumor after replacing the tagged A list on rebuild', async () => {
  const b = new FakeRelay();
  const bUrl = await b.start();
  try {
    const persistence = createMemoryPersistence();
    const old = await boot({ ...baseInput(SECRET_A, persistence), inboxRelayList });
    expect(relay.storedEvents.find((event) => event.kind === 10050)?.tags)
      .toEqual([['relay', relayUrl], ['client', 'few']]);
    const seen: string[] = [];
    const input = baseInput(SECRET_A, persistence);
    input.relays = [bUrl];
    input.inboxHandlers.inviteContext = (rumor) => { seen.push(rumor.content); };
    const result = await rebuildAccountForRelays(old, input, [relayUrl]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    opened.push(result.bootstrap.account);
    expect(result.bootstrap.account.ensure.inboxRelayList).toBe('ok');
    const sender = await boot({ ...baseInput(SECRET_B), relays: [bUrl] });
    const draft = { pubkey: sender.handle.pubkey, kind: 21064, created_at: Math.floor(Date.now() / 1000), content: 'B-only delivery', tags: [] as string[][] };
    expect(await sender.handle.client.extensions.sendInboxRumor({
      to: old.handle.pubkey, rumor: { ...draft, id: getEventHash(draft) },
    })).toMatchObject({ status: 'delivered', relays: [bUrl] });
    await expect.poll(() => seen, { timeout: 5_000 }).toEqual(['B-only delivery']);
    expect(b.storedEvents.filter((event) => event.kind === 1059)).toHaveLength(1);
    expect(relay.storedEvents.filter((event) => event.kind === 1059)).toEqual([]);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await b.stop();
  }
}, 20_000);

it.each([
  { mode: 'ordinary startup', rebuild: false, moves: true },
  { mode: 'explicit rebuild', rebuild: true, moves: true },
  { mode: 'unchanged targets', rebuild: false, moves: false },
])('refreshes only changed inbox targets when ensure discovers foreign ownership during $mode', async ({ rebuild, moves }) => {
  const c = new FakeRelay();
  const cUrl = await c.start();
  try {
    const input = { ...baseInput(SECRET_A), inboxRelayList };
    const pubkey = await input.eventSigner.getPublicKey();
    const target = moves ? cUrl : relayUrl;
    const foreign = await input.eventSigner.signEvent({
      kind: 10050, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['relay', target]],
    });
    const timeline: string[] = [];
    const received: string[] = [];
    input.inboxHandlers.inviteContext = (rumor) => { received.push(rumor.content); };
    input.seams!.createMarmotClient = (params) => {
      const client = libCreateMarmotClient(params);
      const { start, stop } = client.inbox;
      vi.spyOn(client.inbox, 'start').mockImplementation(() => { timeline.push('start'); return start(); });
      vi.spyOn(client.inbox, 'stop').mockImplementation(() => { timeline.push('stop'); return stop(); });
      return client;
    };
    input.seams!.createTransport = (relays) => {
      const network = createClientTransport({ relays });
      const real = network.transport;
      return { ...network, transport: { ...real, requestWithDeadline(targets, filters, opts) {
        const queries = Array.isArray(filters) ? filters : [filters];
        if (queries.some((query) => query.kinds?.includes(10050) && query.limit === undefined) &&
            !timeline.includes('ensure')) {
          timeline.push('ensure');
          relay.publish(foreign);
        }
        return real.requestWithDeadline(targets, filters, opts);
      }, subscription(targets, filters) {
        const queries = Array.isArray(filters) ? filters : [filters];
        if (queries.some((query) => query.kinds?.includes(1059))) timeline.push(...targets);
        return real.subscription(targets, filters);
      } } };
    };
    const result = rebuild ? (await rebuildAccountForRelays(null, input)).bootstrap : await bootstrapAccountClient(input);
    if (result.status !== 'ready') throw new Error('Bootstrap failed');
    opened.push(result.account);
    expect(result.account.ensure.inboxRelayList).toBe('ok');
    expect(timeline).toEqual(['start', relayUrl, 'ensure', ...(moves ? ['stop', 'start', cUrl] : [])]);
    expect(relay.storedEvents.filter((event) => event.kind === 10050)).toEqual([foreign]);

    const sender = await boot(baseInput(SECRET_B));
    const draft = {
      pubkey: sender.handle.pubkey, kind: 21064, created_at: foreign.created_at, content: 'after ensure', tags: [] as string[][],
    };
    expect(await sender.handle.client.extensions.sendInboxRumor({
      to: pubkey, rumor: { ...draft, id: getEventHash(draft) },
    })).toMatchObject({ status: 'delivered', relays: [target] });
    await expect.poll(() => received, { timeout: 5_000 }).toEqual(['after ensure']);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await c.stop();
  }
}, 20_000);

it.each([10050, 10002])('recovers a stored join request from the protected inbox in its own signed kind-%i list', async kind => {
  const inbox = new FakeRelay({ requireAuth: true });
  const address = await inbox.start();
  try {
    const input = baseInput(SECRET_A);
    const pubkey = await input.eventSigner.getPublicKey();
    const at = Math.floor(Date.now() / 1000);
    const tags = kind === 10050 ? [['relay', address]] : [['r', address, 'read']];
    relay.publish(await input.eventSigner.signEvent({ kind, tags, content: '', created_at: at }));
    const sender = createPrivateKeySigner(new Uint8Array(32).fill(2));
    const draft = {
      kind: APP_INBOX_KINDS.joinRequest, pubkey: await sender.getPublicKey(), created_at: at, tags: [], content: 'protected inbox',
    };
    inbox.publish(await wrap({ senderSigner: sender, recipientPubkey: pubkey, rumor: { ...draft, id: getEventHash(draft) } }));

    const received: string[] = [];
    input.inboxHandlers.joinRequest = rumor => { received.push(rumor.content); };
    await boot(input);
    await expect.poll(() => received, { timeout: 5000 }).toEqual(['protected inbox']);
    expect(inbox.receivedAuthEvents.map(event => event.pubkey)).toContain(pubkey);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await inbox.stop();
  }
}, 15_000);

it('receives on foreign inbox C after migrating A to B and reloading without querying A', async () => {
  const b = new FakeRelay();
  const c = new FakeRelay();
  const bUrl = await b.start();
  const cUrl = await c.start();
  const cache = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => cache.get(key) ?? null,
    setItem: (key: string, value: string) => { cache.set(key, value); },
    removeItem: (key: string) => { cache.delete(key); },
  });
  try {
    const persistence = createMemoryPersistence();
    const signer = createAppSigner(SECRET_A);
    const old = await boot(baseInput(SECRET_A, persistence));
    const foreignList = await signer.signEvent({
      kind: 10050, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['relay', cUrl]],
    });
    relay.publish(foreignList);
    const key = FOREIGN_INBOX_RELAY_LIST_PREFIX + old.handle.pubkey;
    expect(cache.has(key)).toBe(false);
    const seen: string[] = [];
    const input = baseInput(SECRET_A, persistence);
    input.relays = [bUrl];
    input.inboxHandlers.inviteContext = (rumor) => { seen.push(rumor.content); };
    input.seams!.createMarmotClient = (params) => {
      expect(params.relays.defaults).toEqual([bUrl]);
      return libCreateMarmotClient(params);
    };
    const result = await rebuildAccountForRelays(old, input, [relayUrl]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    opened.push(result.bootstrap.account);
    expect(result.bootstrap.account.ensure.inboxRelayList).toBe('ok');
    expect(JSON.parse(cache.get(key)!)).toEqual(JSON.parse(JSON.stringify(foreignList)));

    const sender = await boot(baseInput(SECRET_B));
    const draft = {
      pubkey: sender.handle.pubkey, kind: 21064, created_at: Math.floor(Date.now() / 1000),
      content: 'C-only delivery', tags: [] as string[][],
    };
    expect(await sender.handle.client.extensions.sendInboxRumor({
      to: old.handle.pubkey, rumor: { ...draft, id: getEventHash(draft) },
    })).toMatchObject({ status: 'delivered', relays: [cUrl] });
    await expect.poll(() => seen, { timeout: 10_000 }).toEqual(['C-only delivery']);
    expect(c.storedEvents.filter((event) => event.kind === 1059)).toHaveLength(1);

    await result.bootstrap.account.teardown();
    const cold = { ...baseInput(SECRET_A, persistence), relays: [bUrl], inboxRelayList };
    const lookups: string[][] = [];
    const signEvent = vi.spyOn(cold.eventSigner, 'signEvent');
    cold.inboxHandlers.inviteContext = (rumor) => { seen.push(rumor.content); };
    cold.seams!.createTransport = (relays) => {
      const network = createClientTransport({ relays });
      const real = network.transport;
      return { ...network, transport: { ...real, requestWithDeadline(targets, filters, opts) {
        expect(targets).not.toContain(relayUrl);
        const queries = Array.isArray(filters) ? filters : [filters];
        if (queries.some((filter) => filter.kinds?.includes(10050))) lookups.push([...targets]);
        return real.requestWithDeadline(targets, filters, opts);
      } } };
    };
    const reloaded = await boot(cold);
    expect(reloaded.ensure.inboxRelayList).toBe('ok');
    expect(lookups).toEqual([[bUrl], [bUrl]]);
    expect(signEvent.mock.calls.filter(([event]) => event.kind === 10050)).toHaveLength(0);

    const afterReload = { ...draft, content: 'C-only after reload' };
    expect(await sender.handle.client.extensions.sendInboxRumor({
      to: reloaded.handle.pubkey, rumor: { ...afterReload, id: getEventHash(afterReload) },
    })).toMatchObject({ status: 'delivered', relays: [cUrl] });
    await expect.poll(() => seen, { timeout: 10_000 }).toEqual(['C-only delivery', 'C-only after reload']);
    expect(c.storedEvents.filter((event) => event.kind === 1059)).toHaveLength(2);
    expect([relay, b].flatMap((r) => r.storedEvents).filter((event) => event.kind === 1059)).toEqual([]);
    expect(b.storedEvents.filter((event) => event.kind === 10050 && event.pubkey === old.handle.pubkey)).toEqual([]);
    expect(relay.storedEvents.filter((event) => event.kind === 10050 && event.pubkey === old.handle.pubkey))
      .toEqual([foreignList]);

    await reloaded.teardown();
    const newerFewList = await signer.signEvent({
      kind: 10050, created_at: foreignList.created_at + 1, content: '', tags: [['relay', bUrl], ['client', 'few']],
    });
    b.publish(newerFewList);
    const superseded = await boot({ ...baseInput(SECRET_A, persistence), relays: [bUrl], inboxRelayList });
    expect(superseded.ensure.inboxRelayList).toBe('ok');
    expect(cache.has(key)).toBe(false);
    expect(b.storedEvents.filter((event) => event.kind === 10050)).toEqual([newerFewList]);
  } finally {
    vi.unstubAllGlobals();
    for (const account of opened.splice(0)) await account.teardown();
    await b.stop();
    await c.stop();
  }
}, 20_000);

it.each([true, false])('rotation uses the new relay acknowledgments when old NIP-65 writes reject (new accepts: %s)', async (acceptNew) => {
  const rejecting = new FakeRelay({ publishOk: () => ({ ok: false, message: 'blocked: old writes disabled' }) });
  const b = new FakeRelay({ publishOk: (event) => ({
    ok: event.kind !== 30443 || acceptNew, message: 'blocked: new writes disabled',
  }) });
  const oldWriteUrl = await rejecting.start();
  const bUrl = await b.start();
  try {
    const persistence = createMemoryPersistence();
    const old = await boot({ ...baseInput(SECRET_A, persistence), inboxRelayList });
    const originals = await old.handle.client.keyPackages.list();
    const nip65 = await createAppSigner(SECRET_A).signEvent({
      kind: 10002, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['r', oldWriteUrl, 'write']],
    });
    b.publish(nip65);
    const result = await rebuildAccountForRelays(old, {
      ...baseInput(SECRET_A, persistence), relays: [bUrl],
    }, [relayUrl]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    const account = result.bootstrap.account;
    opened.push(account);
    // Compare by id: the coverage pass re-sends each slot to every relay (idempotent on a real relay;
    // FakeRelay keeps the duplicates).
    const replacements = [...new Map(b.storedEvents.filter((event) => event.kind === 30443)
      .map((event) => [event.id, event])).values()];
    if (acceptNew) {
      expect(result.rotationErrors).toEqual([]);
      expect(replacements).toHaveLength(originals.length);
      expect(replacements.every((event) => !originals.some((oldEvent) => oldEvent.id === event.id))).toBe(true);
      expect((await account.handle.client.keyPackages.list()).map(({ id }) => id).sort())
        .toEqual(replacements.map(({ id }) => id).sort());
    } else {
      expect(result.rotationErrors).toHaveLength(originals.length);
      expect(replacements).toEqual([]);
      expect((await account.handle.client.keyPackages.list()).map(({ id }) => id))
        .toEqual(originals.map(({ id }) => id));
    }
    // The override ends with the rebuild; normal own NIP-65 discovery survives.
    const lookup = await account.transport.requestWithDeadline([bUrl], {
      kinds: [10002], authors: [account.handle.pubkey],
    }, { timeoutMs: 500 });
    expect(lookup.events.map(({ id }) => id)).toContain(nip65.id);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await rejecting.stop();
    await b.stop();
  }
}, 20_000);

it.each(['first boot', 'rebuild'] as const)('receives on a foreign C inbox during %s when a configured relay times out', async (mode) => {
  const b = new FakeRelay();
  const c = new FakeRelay();
  const bUrl = await b.start();
  const cUrl = await c.start();
  const silentUrl = 'wss://silent-current.example';
  try {
    const foreignList = await createAppSigner(SECRET_A).signEvent({
      kind: 10050, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['relay', cUrl]],
    });
    b.publish(foreignList);
    const seen: string[] = [];
    const input = baseInput(SECRET_A);
    input.relays = [bUrl, silentUrl];
    input.inboxRelayList = inboxRelayList;
    input.inboxHandlers.inviteContext = (rumor) => { seen.push(rumor.content); };
    input.seams!.createTransport = (relays) => {
      const network = createClientTransport({ relays });
      const real = network.transport;
      return { ...network, transport: { ...real, async requestWithDeadline(targets, filters, opts) {
        const available = targets.filter((target) => target !== silentUrl);
        const result = available.length ? await real.requestWithDeadline(available, filters, opts)
          : { events: [], timedOut: false, eosedRelays: [], silentRelays: [] };
        return targets.includes(silentUrl)
          ? { ...result, timedOut: true, silentRelays: [...result.silentRelays, silentUrl] }
          : result;
      } } };
    };
    let account: AccountClient;
    if (mode === 'first boot') {
      account = await boot(input);
    } else {
      const result = await rebuildAccountForRelays(null, input, [relayUrl]);
      if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
      expect(result.inboxRelayListFailure).toBeUndefined();
      account = result.bootstrap.account;
      opened.push(account);
    }
    expect(account.ensure.inboxRelayList).toBe('ok');
    const sender = await boot({ ...baseInput(SECRET_B), relays: [bUrl] });
    const draft = { pubkey: sender.handle.pubkey, kind: 21064, created_at: Math.floor(Date.now() / 1000), content: 'partial C delivery', tags: [] as string[][] };
    expect(await sender.handle.client.extensions.sendInboxRumor({
      to: account.handle.pubkey, rumor: { ...draft, id: getEventHash(draft) },
    })).toMatchObject({ status: 'delivered', relays: [cUrl] });
    await expect.poll(() => seen, { timeout: 5_000 }).toEqual(['partial C delivery']);
    expect(c.storedEvents.filter((event) => event.kind === 1059)).toHaveLength(1);
    expect(b.storedEvents.filter((event) => event.kind === 10050)).toEqual([foreignList]);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await b.stop();
    await c.stop();
  }
}, 20_000);

it('receives on the verified B inbox when the previous relay times out', async () => {
  const b = new FakeRelay();
  const c = new FakeRelay();
  const bUrl = await b.start();
  const cUrl = await c.start();
  const oldUrl = 'wss://old-timeout.example';
  try {
    const foreignList = await createAppSigner(SECRET_A).signEvent({
      kind: 10050, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['relay', cUrl]],
    });
    b.publish(foreignList);
    relay.publish(foreignList);
    const seen: string[] = [];
    const input = baseInput(SECRET_A);
    input.relays = [bUrl];
    input.inboxHandlers.inviteContext = (rumor) => { seen.push(rumor.content); };
    input.seams!.createTransport = (relays) => {
      const network = createClientTransport({ relays });
      const real = network.transport;
      return { ...network, transport: { ...real, async requestWithDeadline(targets, filters, opts) {
        const current = targets.filter((target) => target !== oldUrl);
        const result = current.length ? await real.requestWithDeadline(current, filters, opts)
          : { events: [], timedOut: false, eosedRelays: [], silentRelays: [] };
        return targets.includes(oldUrl)
          ? { ...result, timedOut: true, silentRelays: [...result.silentRelays, oldUrl] }
          : result;
      } } };
    };
    const result = await rebuildAccountForRelays({ teardown: async () => {} }, input, [oldUrl]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    opened.push(result.bootstrap.account);
    const sender = await boot(baseInput(SECRET_B));
    const draft = { pubkey: sender.handle.pubkey, kind: 21064, created_at: Math.floor(Date.now() / 1000), content: 'delivery on C', tags: [] as string[][] };
    expect(await sender.handle.client.extensions.sendInboxRumor({
      to: result.bootstrap.account.handle.pubkey, rumor: { ...draft, id: getEventHash(draft) },
    })).toMatchObject({ status: 'delivered', relays: [cUrl] });
    await expect.poll(() => seen, { timeout: 10_000 }).toContain('delivery on C');
    expect(b.storedEvents.filter((event) => event.kind === 10050)).toEqual([foreignList]);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await b.stop();
    await c.stop();
  }
}, 20_000);

it('bootstraps an empty key-package store on B despite an obsolete NIP-65 write list', async () => {
  const b = new FakeRelay();
  const oldWrite = new FakeRelay({ publishOk: () => ({ ok: false, message: 'blocked' }) });
  const bUrl = await b.start();
  const oldWriteUrl = await oldWrite.start();
  try {
    b.publish(await createAppSigner(SECRET_A).signEvent({
      kind: 10002, created_at: Math.floor(Date.now() / 1000), content: '', tags: [['r', oldWriteUrl, 'write']],
    }));
    const result = await rebuildAccountForRelays({ teardown: async () => {} }, {
      ...baseInput(SECRET_A), relays: [bUrl],
    }, [relayUrl]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    opened.push(result.bootstrap.account);
    expect(result.bootstrap.account.ensure.keyPackage).toBe('created');
    expect(result.rotationErrors).toEqual([]);
    expect(b.storedEvents.some((event) => event.kind === 30443)).toBe(true);
    expect(await result.bootstrap.account.handle.client.keyPackages.list()).toHaveLength(2);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await b.stop();
    await oldWrite.stop();
  }
}, 20_000);

it.each(['previous', 'configured'] as const)('waits for a complete %s relay lookup before republishing B on retry', async (silentSet) => {
  const b = new FakeRelay();
  const bUrl = await b.start();
  const oldUrl = 'wss://old-timeout.example';
  try {
    const existing = await createAppSigner(SECRET_A).signEvent({
      kind: 10050, created_at: Math.floor(Date.now() / 1000), content: '',
      tags: [['relay', bUrl], ['client', 'few']],
    });
    b.publish(existing);
    const input = baseInput(SECRET_A);
    input.relays = silentSet === 'configured' ? [bUrl, oldUrl] : [bUrl];
    input.onError = () => {};
    let silent = true;
    let oldLookups = 0;
    let inboxStart: ReturnType<typeof vi.spyOn>;
    let inboxStop: ReturnType<typeof vi.spyOn>;
    input.seams!.createMarmotClient = (params) => {
      const client = libCreateMarmotClient(params);
      inboxStart = vi.spyOn(client.inbox, 'start');
      inboxStop = vi.spyOn(client.inbox, 'stop');
      return client;
    };
    input.seams!.createTransport = (relays) => {
      const network = createClientTransport({ relays });
      const real = network.transport;
      return { ...network, transport: { ...real, async requestWithDeadline(targets, filters, opts) {
        const current = targets.filter((target) => target !== oldUrl);
        const result = current.length ? await real.requestWithDeadline(current, filters, opts)
          : { events: [], timedOut: false, eosedRelays: [], silentRelays: [] };
        if (!targets.includes(oldUrl)) return result;
        oldLookups++;
        return silent
          ? { ...result, timedOut: true, silentRelays: [...result.silentRelays, oldUrl] }
          : { ...result, eosedRelays: [...result.eosedRelays, oldUrl] };
      }, publish(targets, event, opts) {
        return real.publish(targets.filter((target) => target !== oldUrl), event, opts);
      } } };
    };
    const result = await rebuildAccountForRelays({ teardown: async () => {} }, input, silentSet === 'configured' ? [relayUrl] : [oldUrl]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    opened.push(result.bootstrap.account);
    expect(result.bootstrap.account.ensure.inboxRelayList).toBe('failed');
    const pendingLegacy = silentSet === 'previous';
    expect(result.bootstrap.account.legacyInboxDiscoveryPending).toBe(pendingLegacy);
    expect(result.inboxRelayListFailure?.error).toEqual(expect.objectContaining({
      message: pendingLegacy ? 'Previous relay ownership is unresolved. Save relay settings to retry.' : 'Inbox relay list lookup did not complete',
    }));
    expect(inboxStart!).toHaveBeenCalledTimes(1);
    expect(inboxStop!).not.toHaveBeenCalled();
    const lookup = await result.bootstrap.account.transport.requestWithDeadline([...input.relays], {
      kinds: [10050], authors: [result.bootstrap.account.handle.pubkey],
    }, { timeoutMs: 500 });
    expect(lookup.timedOut).toBe(silentSet === 'configured');
    if (pendingLegacy) expect(oldLookups).toBe(1);
    expect(b.storedEvents.filter((event) => event.kind === 10050)).toEqual([existing]);

    silent = false;
    const { account } = result.bootstrap;
    if (pendingLegacy) {
      expect(account.retryInboxRelayList).toBeUndefined();
      await expect(account.retryLegacyInboxDiscovery!()).resolves.toBeUndefined();
      expect(oldLookups).toBe(2);
    } else {
      await expect(account.retryInboxRelayList!()).resolves.toBeUndefined();
    }
    expect(account.ensure.inboxRelayList).toBe('ok');
    expect(inboxStart!).toHaveBeenCalledTimes(1);
    expect(inboxStop!).not.toHaveBeenCalled();
    expect(b.storedEvents.find((event) => event.kind === 10050 && event.created_at > existing.created_at)).toMatchObject({
      tags: [...input.relays.map((target) => ['relay', target]), ['client', 'few']],
    });
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    await b.stop();
  }
}, 20_000);

it.each([
  ['malformed JSON', '{'],
  ['invalid shape', '{"relays":[]}'],
  ['invalid URLs', JSON.stringify(['https://example.com', 'wss://user:pw@example.com', 42])],
])('uses only current relays on cold boot with legacy %s', async (_name, state) => {
  const pubkey = await createAppSigner(SECRET_A).getPublicKey();
  const getItem = vi.fn(() => state);
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { getItem, setItem });
  try {
    const input: BootstrapInput = { ...baseInput(SECRET_A), inboxRelayList };
    const sourceLookups: string[][] = [];
    input.seams!.createTransport = (relays) => {
      const network = createClientTransport({ relays });
      const real = network.transport;
      return { ...network, transport: { ...real, async requestWithDeadline(targets, filters, opts) {
        const queries = Array.isArray(filters) ? filters : [filters];
        if (queries.some((query) => query.kinds?.includes(10050) && query.authors?.includes(pubkey))) {
          sourceLookups.push([...targets]);
          if (targets.some((target) => target !== relayUrl)) {
            return { events: [], timedOut: true, eosedRelays: [], silentRelays: targets };
          }
        }
        return real.requestWithDeadline(targets, filters, opts);
      } } };
    };

    const account = await boot(input);
    expect(account.ensure.inboxRelayList).toBe('ok');
    expect(account.retryInboxRelayList).toBeUndefined();
    expect(sourceLookups).toEqual([[relayUrl], [relayUrl]]);
    expect(relay.storedEvents.filter((event) => event.kind === 10050 && event.pubkey === pubkey)).toHaveLength(1);
    expect(getItem).toHaveBeenCalledWith(`lp_marmotInboxDiscovery:${pubkey}`);
    expect(setItem).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['foreign', 'empty'] as const)('upgrades on a completed historical lookup with %s results', async (outcome) => {
  const oldRelay = new FakeRelay();
  const oldUrl = await oldRelay.start();
  const signer = createAppSigner(SECRET_A);
  const pubkey = await signer.getPublicKey();
  const key = `lp_marmotInboxDiscovery:${pubkey}`;
  const cache = new Map([[key, JSON.stringify([oldUrl, 'malformed', relayUrl])]]);
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => cache.get(name) ?? null,
    setItem: (name: string, value: string) => { cache.set(name, value); },
    removeItem: (name: string) => { cache.delete(name); },
  });
  try {
    if (outcome === 'foreign') {
      oldRelay.publish(await signer.signEvent({ kind: 10050, content: '', created_at: 42, tags: [['relay', oldUrl]] }));
    }
    const first = await boot({ ...baseInput(SECRET_A), inboxRelayList });
    expect(first.legacyInboxDiscoveryPending).toBe(false);
    expect(first.ensure.inboxRelayList).toBe('ok');
    expect(cache.has(key)).toBe(false);
    expect(cache.has(FOREIGN_INBOX_RELAY_LIST_PREFIX + pubkey)).toBe(outcome === 'foreign');
    expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(outcome === 'foreign' ? 0 : 1);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    vi.unstubAllGlobals();
    await oldRelay.stop();
  }
});

it('remembers a silent historical attempt across reloads and coalesces explicit retries', async () => {
  const oldUrl = 'wss://silent-discovery.example';
  const signer = createAppSigner(SECRET_A);
  const pubkey = await signer.getPublicKey();
  const key = `lp_marmotInboxDiscovery:${pubkey}`;
  const cache = new Map([[key, JSON.stringify([oldUrl])]]);
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => cache.get(name) ?? null,
    setItem: (name: string, value: string) => { cache.set(name, value); },
    removeItem: (name: string) => { cache.delete(name); },
  });
  let oldLookups = 0;
  let silent = true;
  let configuredSilent = false;
  const input = (): BootstrapInput => {
    const config = { ...baseInput(SECRET_A), inboxRelayList, onError: vi.fn() };
    config.seams!.createTransport = (relays) => {
      const network = createClientTransport({ relays });
      const real = network.transport;
      return { ...network, transport: { ...real, async requestWithDeadline(targets, filters, opts) {
        if (targets.includes(oldUrl)) {
          oldLookups++;
          return { events: [], timedOut: silent, eosedRelays: silent ? [] : targets, silentRelays: silent ? targets : [] };
        }
        const queries = Array.isArray(filters) ? filters : [filters];
        if (configuredSilent && queries.some((query) => query.kinds?.includes(10050))) {
          return { events: [], timedOut: true, eosedRelays: [], silentRelays: targets };
        }
        return real.requestWithDeadline(targets, filters, opts);
      } } };
    };
    return config;
  };
  try {
    const first = await boot(input());
    expect(first.legacyInboxDiscoveryPending).toBe(true);
    expect(first.retryInboxRelayList).toBeUndefined();
    expect(oldLookups).toBe(1);
    await first.teardown();

    const second = await boot(input());
    expect(second.legacyInboxDiscoveryPending).toBe(true);
    expect(second.retryInboxRelayList).toBeUndefined();
    expect(oldLookups).toBe(1);
    expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(0);

    silent = false;
    configuredSilent = true;
    const retry = second.retryLegacyInboxDiscovery!;
    const pending = retry();
    expect(retry()).toBe(pending);
    await expect(pending).rejects.toThrow('Inbox relay list lookup did not complete');
    expect(oldLookups).toBe(2);
    expect(cache.has(key)).toBe(false);
    expect(second.legacyInboxDiscoveryPending).toBe(false);
    expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(0);

    configuredSilent = false;
    await expect(retry()).resolves.toBeUndefined();
    expect(oldLookups).toBe(2);
    expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(1);
  } finally {
    for (const account of opened.splice(0)) await account.teardown();
    vi.unstubAllGlobals();
  }
});

it('does not sign the same inbox list again on a subsequent startup', async () => {
  const persistence = createMemoryPersistence();
  const first = await boot({ ...baseInput(SECRET_A, persistence), inboxRelayList });
  await first.teardown();
  const input = { ...baseInput(SECRET_A, persistence), inboxRelayList };
  const signEvent = vi.spyOn(input.eventSigner, 'signEvent');
  const second = await boot(input);
  expect(second.ensure.inboxRelayList).toBe('ok');
  expect(signEvent.mock.calls.filter(([draft]) => draft.kind === 10050)).toHaveLength(0);
  expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(1);
});

it('rejects a stale publication when the device resets while the account signer is working', async () => {
  let current = true;
  const input = { ...baseInput(SECRET_A), inboxRelayList, isCurrent: () => current };
  const signEvent = input.eventSigner.signEvent.bind(input.eventSigner);
  input.eventSigner.signEvent = async (draft) => {
    const signed = await signEvent(draft);
    if (draft.kind === 10050) current = false;
    return signed;
  };
  input.onError = vi.fn();
  await expect(bootstrapAccountClient(input)).resolves.toEqual({ status: 'aborted' });
  expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(0);
});

it('ignores a historical lookup completed after the device reset cleared discovery storage', async () => {
  const oldUrl = 'wss://removed.example';
  const signer = createAppSigner(SECRET_A);
  const pubkey = await signer.getPublicKey();
  const event = await signer.signEvent({ kind: 10050, content: '', created_at: 42, tags: [['relay', oldUrl]] });
  const cache = new Map([[`lp_marmotInboxDiscovery:${pubkey}`, JSON.stringify([oldUrl])]]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => cache.get(key) ?? null,
    setItem: (key: string, value: string) => { cache.set(key, value); },
    removeItem: (key: string) => { cache.delete(key); },
  });
  let current = true;
  const input = { ...baseInput(SECRET_A), inboxRelayList, isCurrent: () => current };
  input.seams!.createTransport = (relays) => {
    const network = createClientTransport({ relays });
    const real = network.transport;
    return { ...network, transport: { ...real, requestWithDeadline(targets, filters, opts) {
      if (!targets.includes(oldUrl)) return real.requestWithDeadline(targets, filters, opts);
      current = false;
      cache.clear();
      return Promise.resolve({ events: [event], timedOut: false, eosedRelays: targets, silentRelays: [] });
    } } };
  };
  try {
    await expect(bootstrapAccountClient(input)).resolves.toEqual({ status: 'aborted' });
    expect(cache.size).toBe(0);
    expect(relay.storedEvents.filter((entry) => entry.kind === 10050)).toHaveLength(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('retries a failed inbox advertisement in the same account and stops on bootstrap abort', async () => {
  const abort = new AbortController();
  const onError = vi.fn();
  const input: BootstrapInput = { ...baseInput(SECRET_A), inboxRelayList, onError, signal: abort.signal };
  let rejected = 0;
  input.seams!.createTransport = (relays) => {
    const network = createClientTransport({ relays });
    const real = network.transport;
    return { ...network, transport: { ...real, async publish(targets, event, opts) {
      if (event.kind === 10050 && rejected < 2) {
        rejected++;
        return { [relayUrl]: { ok: false, from: relayUrl, message: 'Temporary rejection' } };
      }
      return real.publish(targets, event, opts);
    } } };
  };

  const account = await boot(input);
  expect(account.ensure.inboxRelayList).toBe('failed');
  expect(onError).toHaveBeenCalledExactlyOnceWith('inboxRelayListEnsure', expect.any(Error));
  expect(account.handle.leaseHeld()).toBe(true);
  const retry = account.retryInboxRelayList!;
  await expect(retry()).rejects.toThrow('No relay accepted the inbox relay list');
  expect(account.ensure.inboxRelayList).toBe('failed');
  await expect(retry()).resolves.toBeUndefined();
  expect(account.ensure.inboxRelayList).toBe('ok');
  expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(1);
  await expect(retry()).resolves.toBeUndefined();
  abort.abort();
  await expect(retry()).rejects.toMatchObject({ name: 'AbortError' });
  expect(relay.storedEvents.filter((event) => event.kind === 10050)).toHaveLength(1);
});
