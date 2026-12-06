// @vitest-environment node
/**
 * Reproduction + regression harness for "key package missing after adding a relay": REAL library clients over
 * FakeRelays.
 *  (A) the library accepts a key-package publish when ANY relay acks, so a refusing new relay was skipped silently;
 *  (B) an interrupted relay-settings save left a configured relay that plain boot never repaired.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import { createPrivateKeySigner as createAppSigner } from '@/src/lib/marmot/signerAdapter';
import {
  bootstrapAccountClient,
  inboxRelayList,
  rebuildAccountForRelays,
  type AccountClient,
  type BootstrapInput,
} from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { keyPackageProfile } from '@/src/lib/marmot/client/keyPackageEnsure';
import { coverageStorageKey } from '@/src/lib/marmot/client/keyPackageCoverage';

const SECRET = '11'.repeat(32);
const opened: AccountClient[] = [];
const relays: FakeRelay[] = [];
let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const a of opened.splice(0)) await a.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
});

/** A relay that counts every kind-30443 publish attempt and may refuse some of them. */
async function startRelay(refuse: (attempt: number) => boolean = () => false) {
  const attempts = { count: 0 };
  const relay = new FakeRelay({
    publishOk: (event) => {
      if (event.kind !== 30443) return { ok: true, message: '' };
      attempts.count++;
      return refuse(attempts.count) ? { ok: false, message: 'blocked: key packages disabled' } : { ok: true, message: '' };
    },
  });
  relays.push(relay);
  return { relay, url: await relay.start(), attempts };
}

function baseInput(persistence = createMemoryPersistence(), relayUrls: string[] = []): BootstrapInput {
  const backend = createMemoryStorage({ persistence, leaseTimeoutMs: 200 });
  return {
    eventSigner: createAppSigner(SECRET),
    signerKind: 'local',
    relays: relayUrls,
    history: Object.assign(createMemoryHistoryBackend(), { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: {
      groupRemoved: () => undefined, inboxDisposition: () => undefined, welcomeDeclined: () => undefined,
      intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined,
    },
    inboxHandlers: { joinRequest: () => undefined, inviteContext: () => undefined, adminChannel: () => undefined, admissionProof: () => undefined },
    onGroupNotification: () => undefined,
    inboxRelayList,
    clientOptions: { historyTimeoutMs: 500, historySilenceThreshold: 1 },
    seams: { isSecureContext: () => true, openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }) },
  };
}

async function boot(input: BootstrapInput): Promise<AccountClient> {
  const result = await bootstrapAccountClient(input);
  if (result.status !== 'ready') throw new Error(`bootstrap not ready: ${JSON.stringify(result)}`);
  opened.push(result.account);
  // Boot-time coverage repair runs after readiness; wait for it so absence assertions are meaningful.
  await result.account.keyPackageCoverageSettled;
  return result.account;
}

const slotEvents = (relay: FakeRelay) => relay.storedEvents.filter((e) => e.kind === 30443);
const profilesOn = (relay: FakeRelay) => slotEvents(relay).map(keyPackageProfile).sort();
const record = () => {
  const key = [...store.keys()].find((k) => k.startsWith(coverageStorageKey('')));
  return JSON.parse(store.get(key ?? '') ?? 'null');
};

describe('save: a new relay that does not take the key packages is reported', () => {
  it('names a refusing relay in rotationErrors and leaves it out of the coverage record (A)', async () => {
    const a = await startRelay();
    const b = await startRelay(() => true);
    const persistence = createMemoryPersistence();
    const old = await boot(baseInput(persistence, [a.url]));
    const result = await rebuildAccountForRelays(old, baseInput(persistence, [a.url, b.url]), [a.url]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    opened.push(result.bootstrap.account);

    expect(result.rotationErrors).toHaveLength(1);
    expect(String(result.rotationErrors[0])).toContain(b.url);
    expect(profilesOn(b.relay)).toEqual([]);
    const currentIds = (await result.bootstrap.account.handle.client.keyPackages.list()).map(({ id }) => id);
    expect(currentIds.every((id) => slotEvents(a.relay).some((event) => event.id === id))).toBe(true);
    expect(record().relays).toEqual([a.url]);
  }, 30_000);

  it('reports nothing and records both relays when the new relay accepts after refusing once (A, retry)', async () => {
    const a = await startRelay();
    // The library's own rotation publish is refused; the coverage pass is then accepted.
    const b = await startRelay((attempt) => attempt <= 2);
    const persistence = createMemoryPersistence();
    const old = await boot(baseInput(persistence, [a.url]));
    const result = await rebuildAccountForRelays(old, baseInput(persistence, [a.url, b.url]), [a.url]);
    if (result.bootstrap.status !== 'ready') throw new Error('Rebuild failed');
    opened.push(result.bootstrap.account);

    expect(result.rotationErrors).toEqual([]);
    const currentIds = (await result.bootstrap.account.handle.client.keyPackages.list()).map(({ id }) => id).sort();
    expect([...new Set(slotEvents(b.relay).map(({ id }) => id))].sort()).toEqual(currentIds);
    expect(record().relays).toEqual([a.url, b.url]);
  }, 30_000);
});

describe('boot: configured relays that never received the current key packages are repaired', () => {
  it('publishes the existing slot events to the missing relay only, without rotate/create (B)', async () => {
    const a = await startRelay();
    const b = await startRelay();
    const persistence = createMemoryPersistence();
    const first = await boot(baseInput(persistence, [a.url]));
    const slotIds = (await first.handle.client.keyPackages.list()).map(({ id }) => id).sort();
    await first.teardown();
    opened.length = 0;
    a.attempts.count = 0;

    // The relay list was persisted with B, but the rotation never ran.
    const second = await boot(baseInput(persistence, [a.url, b.url]));
    expect(second.ensure.keyPackage).toBe('present');
    expect(slotEvents(b.relay).map(({ id }) => id).sort()).toEqual(slotIds);
    expect((await second.handle.client.keyPackages.list()).map(({ id }) => id).sort()).toEqual(slotIds);
    expect(a.attempts.count).toBe(0);
    expect(record().relays).toEqual([a.url, b.url]);
  }, 30_000);

  it('publishes nothing on a later boot once every relay is covered', async () => {
    const a = await startRelay();
    const b = await startRelay();
    const persistence = createMemoryPersistence();
    await (await boot(baseInput(persistence, [a.url, b.url]))).teardown();
    opened.length = 0;
    a.attempts.count = 0;
    b.attempts.count = 0;
    await boot(baseInput(persistence, [a.url, b.url]));
    expect([a.attempts.count, b.attempts.count]).toEqual([0, 0]);
  }, 30_000);

  it('republishes to every configured relay when no record exists', async () => {
    const a = await startRelay();
    const b = await startRelay();
    const persistence = createMemoryPersistence();
    await (await boot(baseInput(persistence, [a.url, b.url]))).teardown();
    opened.length = 0;
    store.clear();
    a.attempts.count = 0;
    b.attempts.count = 0;
    await boot(baseInput(persistence, [a.url, b.url]));
    expect(a.attempts.count).toBeGreaterThan(0);
    expect(b.attempts.count).toBeGreaterThan(0);
    expect(record().relays).toEqual([a.url, b.url]);
  }, 30_000);
});
