// @vitest-environment node
import { proceedBuildGuard } from '../../helpers/proceedBuildGuard';
import 'fake-indexeddb/auto';
import React, { type Context, type DependencyList, type EffectCallback, type ReactNode } from 'react';
import { MarmotError, type MarmotClient, type MarmotClientEvents } from '@941design/marmot';
import type { StorageBackend, WritableStores, WipeMarker } from '@941design/marmot/storage';
import { createMemoryStorage } from '@941design/marmot/storage/memory';
import fc from 'fast-check';
import { finalizeEvent, getPublicKey, type EventTemplate } from 'nostr-tools/pure';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SettingsPage from '@/pages/settings';
import { MarmotProvider, useMarmot } from '@/src/context/MarmotContext';
import { NostrIdentityProvider, useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { getCopy } from '@/src/lib/i18n';
import { getEffectiveRelays } from '@/src/lib/relay';
import { saveStoredIdentity } from '@/src/lib/nostrKeys';
import { loadGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { activeEventSignerOverride } from '@/src/lib/marmot/signerAdapter';
import { sweepStaleProfiles } from '@/src/lib/marmot/profileRequestRunner';
import { startInviteExpirySweep } from '@/src/lib/marmot/inviteExpirySweep';
import { rememberKnownPeers, markKnownPeersMigrationComplete } from '@/src/lib/knownPeers';
import { purgeStrangerContacts } from '@/src/lib/contacts';
import { purgeStrangerDmThreads } from '@/src/lib/marmot/chatPersistence';
import { purgeStrangerDmReactions } from '@/src/lib/reactions/api';
import { purgeStrangerDmCounters } from '@/src/lib/unreadStore';
import { STORAGE_KEYS } from '@/src/types';

const { openAccountStores } = await vi.importActual<typeof import('@/src/lib/marmot/client/storage')>(
  '@/src/lib/marmot/client/storage',
);

const ports = vi.hoisted(() => ({
  openStores: vi.fn(),
  createClient: vi.fn(),
  publish: vi.fn(),
  toast: vi.fn(),
  reload: vi.fn(),
  wipe: vi.fn(),
}));

vi.mock('@941design/marmot', async (original) => ({
  ...await original<typeof import('@941design/marmot')>(),
  createMarmotClient: ports.createClient,
}));
vi.mock('@/src/lib/marmot/client/keyPackageEnsure', () => ({
  ensureKeyPackage: async () => 'present',
}));
vi.mock('@/src/lib/marmot/client/storage', () => ({ openAccountStores: ports.openStores }));
vi.mock('@/src/lib/marmot/client/transport', () => ({
  createClientTransport: () => ({
    transport: {
      requestWithDeadline: async () => ({ events: [], timedOut: false }),
      publish: ports.publish,
    },
    closePool: () => {},
  }),
}));
// The provider builds its single page guard at module load; route it through `ports.wipe` so each run can swap in a fresh guard.
vi.mock('@/src/lib/marmot/client/wipe', async (original) => ({
  ...await original<typeof import('@/src/lib/marmot/client/wipe')>(),
  createStoreWipeGuard: () => ({ wipe: (...args: unknown[]) => (ports.wipe as (...a: unknown[]) => unknown)(...args) }),
}));
const { createStoreWipeGuard: realCreateStoreWipeGuard } = await vi.importActual<typeof import('@/src/lib/marmot/client/wipe')>(
  '@/src/lib/marmot/client/wipe',
);
vi.mock('@/src/lib/ndkClient', () => ({
  getNdk: () => null,
  applyNdkSigner: () => {},
  releaseNdkExternalSigner: () => {},
  applyRelayChangesToPool: () => {},
}));
vi.mock('@/src/context/LanguageContext', async () => {
  const { getCopy } = await import('@/src/lib/i18n');
  return { useCopy: () => getCopy('en'), useLanguage: () => ({ language: 'en' }) };
});
vi.mock('@/src/context/ProfileContext', () => ({
  useProfile: () => ({ profile: { nickname: 'Test', avatar: null }, saveProfile: () => {} }),
}));
vi.mock('@/src/hooks/useMoodTheme', () => ({ useAppTheme: () => ({}) }));
vi.mock('@/src/lib/theme', async (original) => ({
  ...await original<typeof import('@/src/lib/theme')>(),
  listThemes: () => [],
}));
vi.mock('@chakra-ui/react', async (original) => ({
  ...await original<typeof import('@chakra-ui/react')>(),
  useToast: () => ports.toast,
  useDisclosure: () => ({ isOpen: true }),
}));

// Run the providers' actual effects, including cleanup on dependency changes.
vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  return {
    ...actual,
    useContext: (context: Context<unknown>) => contexts.get(context),
    useState: (initial: unknown) => {
      const slot = rendering.slot(() => typeof initial === 'function' ? initial() : initial);
      return [slot.value, (next: unknown) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
      }];
    },
    useRef: (initial: unknown) => rendering.slot(() => ({ current: initial })).value,
    useMemo: (fn: () => unknown, deps: DependencyList) => rendering.memo(fn, deps),
    useCallback: (fn: unknown, deps: DependencyList) => rendering.memo(() => fn, deps),
    useEffect: (effect: EffectCallback, deps: DependencyList) => rendering.effect(effect, deps),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

type Slot = { value: unknown; deps?: DependencyList; cleanup?: () => void };
const contexts = new Map<Context<unknown>, unknown>();
let rendering: ReturnType<typeof hookHost>;

function hookHost() {
  const slots: Slot[] = [];
  const effects: Array<() => void> = [];
  let index = 0;
  const slot = (init: () => unknown) => {
    const position = index++;
    return slots[position] ??= { value: init() };
  };
  const changed = (current: Slot, deps: DependencyList) =>
    !current.deps || current.deps.length !== deps.length || deps.some((dep, i) => !Object.is(dep, current.deps?.[i]));

  return {
    slot,
    memo(fn: () => unknown, deps: DependencyList) {
      const current = slot(() => undefined);
      if (changed(current, deps)) {
        current.value = fn();
        current.deps = deps;
      }
      return current.value;
    },
    effect(fn: EffectCallback, deps: DependencyList) {
      const current = slot(() => undefined);
      if (!changed(current, deps)) return;
      current.deps = deps;
      effects.push(() => {
        current.cleanup?.();
        current.cleanup = fn() || undefined;
      });
    },
    render<T>(component: () => T): T {
      rendering = this;
      index = 0;
      const result = component();
      effects.splice(0).forEach((effect) => effect());
      return result;
    },
    unmount() {
      for (const { cleanup } of slots.splice(0)) cleanup?.();
    },
  };
}

type ProviderElement<T> = { props: { value: T }; type: { _context: Context<unknown> } };
function publishContext<T>(element: React.ReactElement, value?: T): T {
  const provider = element as unknown as ProviderElement<T>;
  const next = value ?? provider.props.value;
  contexts.set(provider.type._context, next);
  return next;
}

type Control = { 'data-testid'?: string; children?: ReactNode };
function findControl(node: ReactNode, id: string): React.ReactElement<Control> | undefined {
  if (Array.isArray(node)) {
    return node.map((child) => findControl(child, id)).find(Boolean);
  }
  if (!React.isValidElement<Control>(node)) return;
  return node.props['data-testid'] === id ? node : findControl(node.props.children, id);
}

const localSecret = new Uint8Array(32).fill(51);
const extensionSecret = new Uint8Array(32).fill(52);
const localPubkey = getPublicKey(localSecret);
const extensionPubkey = getPublicKey(extensionSecret);
const defaultRelay = 'wss://initial.example';
const noop = () => {};

type Identity = ReturnType<typeof useNostrIdentity>;
type Marmot = ReturnType<typeof useMarmot>;
type Lease = { stores: WritableStores; held: boolean; closed: boolean; pubkey: string; client?: ClientTrace };
type ClientTrace = {
  lease: Lease;
  relays: readonly string[];
  events: string[];
  incompatible(): void;
};

function mountMarmotTab() {
  const host = hookHost();
  return {
    render() {
      publishContext<Marmot>(host.render(() => MarmotProvider({ children: null })));
      return useMarmot();
    },
    unmount: host.unmount,
  };
}

function mountPage(options: { listGate?: Promise<void>; storage?: StorageBackend } = {}) {
  contexts.clear();
  activeEventSignerOverride.current = null;
  const entries = new Map<string, string>([[STORAGE_KEYS.relays, JSON.stringify([defaultRelay])]]);
  vi.stubGlobal('localStorage', {
    get length() { return entries.size; },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
  saveStoredIdentity({ privateKeyHex: '33'.repeat(32), pubkeyHex: localPubkey });
  ports.toast.mockClear();
  ports.reload.mockReset();
  ports.publish.mockClear();

  const identityHost = hookHost(), settingsHost = hookHost();
  const marmotTab = mountMarmotTab();
  const clients: ClientTrace[] = [];
  const attempts: string[] = [];
  const violations: string[] = [];
  const errors: unknown[][] = [];
  const markers = new Map<string, WipeMarker>();
  const storage = options.storage ?? createMemoryStorage();
  let lease: Lease | undefined;
  let blocked = true;
  let signedIn = true;
  let wipes = 0;

  const record = (name: string, owner = lease) => {
    if (!owner?.held || !owner.stores.lease.held || owner.closed || owner !== lease) violations.push(name);
  };
  vi.spyOn(console, 'error').mockImplementation((message: unknown, detail: unknown) => {
    // An already-running membership job can hit its fence after lease loss.
    if (message === '[groupSessionMembership]' && detail instanceof Error &&
        'code' in detail && detail.code === 'disposed') return;
    errors.push([message, detail]);
  });
  vi.spyOn(console, 'warn').mockImplementation((message: unknown, detail: unknown) => {
    if (message === '[NostrIdentity] NIP-07 pubkey differs from local identity.') return;
    if (message === '[Settings] updating group discovery failed:' && detail instanceof Error &&
        ['Group relay update is waiting for the account lease', 'Group account is still resolving'].includes(detail.message)) return;
    errors.push([message, detail]);
  });
  vi.mocked(rememberKnownPeers).mockImplementation(() => { record('known peers'); });
  vi.mocked(markKnownPeersMigrationComplete).mockImplementation(() => { record('known peers completion'); });
  vi.mocked(purgeStrangerContacts).mockImplementation(() => { record('contacts purge'); return { deleted: 0 }; });
  vi.mocked(purgeStrangerDmCounters).mockImplementation(() => { record('unread purge'); });
  vi.mocked(purgeStrangerDmThreads).mockImplementation(async () => { record('DM thread purge'); return { deleted: 0 }; });
  vi.mocked(purgeStrangerDmReactions).mockImplementation(async () => { record('DM reaction purge'); });
  vi.mocked(sweepStaleProfiles).mockImplementation(async () => { record('profile request sweep'); });
  vi.mocked(startInviteExpirySweep).mockImplementation(() => {
    record('invite expiry sweep');
    return async () => {};
  });

  ports.openStores.mockImplementation(async (pubkey: string) => {
    attempts.push(pubkey);
    if (blocked) return { status: 'lease-held' };
    const result = await openAccountStores(pubkey, storage, { leaseTimeoutMs: 10 });
    if (result.status !== 'opened') return result;
    const { stores } = result;
    const realStores = options.storage ? stores : undefined;
    expect(lease?.closed ?? true).toBe(true);
    const opened: Lease = {
      pubkey, held: true, closed: false,
      stores: {
        groupFactory: stores.groupFactory,
        lease: realStores?.lease ?? { get held() { return opened.held; } },
        account: realStores?.account ?? {
          account: pubkey,
          wipeMarker: async () => markers.get(pubkey) ?? null,
          async wipe({ reason }: { reason: WipeMarker['reason'] }) {
            record('store wipe', opened);
            wipes++;
            const marker = { at: Date.now(), reason, engine: 'test', tsMls: 'test' };
            markers.set(pubkey, marker);
            return marker;
          },
        },
        async close() {
          await stores.close();
          opened.client?.events.push('close');
          opened.held = false;
          opened.closed = true;
        },
      } as WritableStores,
    };
    lease = opened;
    return { status: 'opened', stores: opened.stores };
  });

  ports.createClient.mockImplementation(({ signer, stores, relays }: Parameters<typeof import('@941design/marmot').createMarmotClient>[0]) => {
    const opened = lease!;
    expect(stores).toBe(opened.stores);
    const listeners = new Map<string, (event: unknown) => void>();
    const client: ClientTrace = {
      lease: opened, events: [], relays: relays.defaults,
      incompatible: () => listeners.get('storeIncompatible')?.({ key: 'test', error: new MarmotError('envelope-mismatch', 'Incompatible store') } satisfies MarmotClientEvents['storeIncompatible']),
    };
    const group = {
      id: `group-${opened.pubkey}`, name: 'Test', relays: [], leaves: () => [],
      members: () => { record('membership roster read', opened); return [opened.pubkey]; },
      activeAdmins: () => [opened.pubkey],
      onNotification: () => noop, observeAvailability: () => noop,
      pendingIntents: async () => [], publicationOutcomes: async () => [],
      send: async () => { record('group.send', opened); return { status: 'sent' }; },
    };
    clients.push(client);
    opened.client = client;
    return {
      signer,
      on(name: string, listener: (event: unknown) => void) {
        listeners.set(name, listener);
        return () => listeners.delete(name);
      },
      extensions: { registerInboxHandler: () => noop, sendInboxRumor: async () => ({ status: 'delivered' }) },
      groups: {
        async list() {
          record('groups.list', opened);
          client.events.push('list');
          await options.listGate;
          return [group];
        },
        get: async () => group,
        create: async () => { record('groups.create', opened); client.events.push('create'); return group; },
      },
      invitations: {
        pending: async () => { record('pending invitation sweep', opened); return []; },
        accept: async () => { record('invitations.accept', opened); return group; },
        decline: async () => { record('invitations.decline', opened); },
        outcome: async () => ({ status: 'unknown' }),
        declineCandidates: async () => {
          record('decline candidate sweep', opened);
          return { candidates: [], complete: true };
        },
        deliveries: async () => ({ deliveries: [], complete: true }),
      },
      inbox: { start: async () => { client.events.push('inbox'); } },
      keyPackages: {
        count: async () => 1,
        list: async () => [{ id: 'kp', kind: 30443, pubkey: opened.pubkey }],
        rotate: async () => { record('key package rotation', opened); client.events.push('rotate'); },
      },
      dispose: () => { client.events.push('dispose'); },
    } as unknown as MarmotClient;
  });
  ports.publish.mockImplementation(async (relays: string[]) => {
    record('relay publish');
    return Object.fromEntries(relays.map((relay) => [relay, { ok: true }]));
  });
  ports.wipe.mockImplementation(realCreateStoreWipeGuard({ buildGuard: proceedBuildGuard }).wipe);

  function render() {
    const element = identityHost.render(() => NostrIdentityProvider({ children: null }));
    const identity = element.props.value as Identity;
    publishContext<Identity>(element, signedIn ? identity : {
      ...identity, pubkeyHex: null, privateKeyHex: null, signerAccountPubkey: null, npub: null,
    });
    return { identity, marmot: marmotTab.render() };
  }

  function control<P>(id: string): P {
    render();
    const node = findControl(settingsHost.render(SettingsPage), id);
    expect(node, id).toBeDefined();
    return node!.props as P;
  }

  const click = (id: string) => {
    const button = control<{ isDisabled?: boolean; onClick(): void | Promise<void> }>(id);
    expect(button.isDisabled).not.toBe(true);
    return button.onClick();
  };
  const enter = (id: string, value: string) => {
    control<{ onChange(event: { target: { value: string } }): void }>(id).onChange({ target: { value } });
  };
  return {
    render, click, enter, clients, attempts, errors, violations,
    get lease() { return lease; },
    get wipes() { return wipes; },
    setBlocked(next: boolean) {
      blocked = next;
      if (blocked && lease) lease.held = false;
    },
    setSignedIn(value: boolean) { signedIn = value; },
    saveRelay(url: string) {
      enter('add-relay-input', url);
      click('add-relay-btn');
      click('save-relays-btn');
    },
    unmount() {
      settingsHost.unmount();
      marmotTab.unmount();
      identityHost.unmount();
    },
  };
}

vi.mock('@/src/lib/marmot/inviteExpirySweep', { spy: true });
vi.mock('@/src/lib/marmot/profileRequestRunner', { spy: true });
vi.mock('@/src/lib/knownPeers', { spy: true });
vi.mock('@/src/lib/contacts', { spy: true });
vi.mock('@/src/lib/marmot/chatPersistence', { spy: true });
vi.mock('@/src/lib/reactions/api', { spy: true });
vi.mock('@/src/lib/unreadStore', { spy: true });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.stubGlobal('React', React);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    location: { reload: ports.reload },
    nostr: {
      getPublicKey: async () => extensionPubkey,
      signEvent: async (draft: EventTemplate) => finalizeEvent(draft, extensionSecret),
      nip44: {},
    },
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  activeEventSignerOverride.current = null;
  contexts.clear();
});

async function settle<T>(render: () => T, check: (state: T) => boolean, advanceMs = 0) {
  const deadline = performance.now() + 10_000;
  do {
    const state = render();
    if (check(state)) return state;
    await vi.advanceTimersByTimeAsync(advanceMs);
  } while (performance.now() < deadline);
  throw new Error('Lifecycle did not settle');
}

const operations = ['acquire', 'other-tab', 'release', 'incompatible', 'sign-out', 'signer-change', 'relay-save'] as const;
type Operation = typeof operations[number];

async function run(ops: readonly Operation[]) {
  const page = mountPage();
  let signedIn = true;
  let blocked = true;
  let unsupported = false;
  let account = localPubkey;
  let incompatible = 0;
  let expectedWipes = 0;
  const relays = [defaultRelay];

  try {
    await settle(page.render, ({ marmot }) => marmot.waitingForLease);
    for (const op of ops) {
      const before = page.clients.at(-1);
      const attemptsBefore = page.attempts.length;
      const awaitingLease = signedIn && blocked && !unsupported;
      const ready = signedIn && !blocked && !unsupported;
      let rebuilt = false;
      switch (op) {
        case 'acquire':
          blocked = false;
          page.setBlocked(false);
          rebuilt = awaitingLease;
          break;
        case 'other-tab':
        case 'release':
          blocked = true;
          page.setBlocked(true);
          // The public action must already be fenced, even before the poll runs.
          expect(await page.render().marmot.createGroup('While fenced')).toBeNull();
          break;
        case 'incompatible': {
          if (!ready || incompatible === 3) break;
          incompatible++;
          // Composition wiring (AC-DEP-4): the provider's own plan deprecates the wiped account's rows before the library wipe.
          const owner = before!.lease.pubkey;
          const rowId = `incompatible-${owner.slice(0, 8)}-${incompatible}`;
          if (incompatible === 1) {
            await saveGroup({ id: rowId, name: 'Kept', createdAt: 1, memberPubkeys: [owner], relays: [], accountPubkey: owner });
          }
          before!.incompatible();
          expectedWipes = 1;
          unsupported = incompatible > 1;
          rebuilt = !unsupported;
          if (rebuilt) await settle(page.render, () => before!.lease.closed);
          if (incompatible === 1) {
            await vi.waitFor(async () => expect((await loadGroup(rowId, owner))?.deprecated?.reason).toBe('incompatible'));
          }
          break;
        }
        case 'sign-out':
          signedIn = false;
          page.setSignedIn(false);
          break;
        case 'signer-change': {
          const next = account === localPubkey ? extensionPubkey : localPubkey;
          page.setSignedIn(true);
          page.click(next === extensionPubkey ? 'nip07-connect-btn' : 'nip07-disconnect-btn');
          await settle(page.render, ({ identity }) => next === extensionPubkey
            ? identity.signerMode === 'nip07' && identity.signerAccountPubkey === next && identity.signerAvailable
            : identity.signerMode === 'local');
          account = next;
          signedIn = true;
          unsupported = false;
          rebuilt = !blocked;
          break;
        }
        case 'relay-save': {
          const relay = `wss://saved-${relays.length}.example`;
          page.saveRelay(relay);
          relays.push(relay);
          expect(getEffectiveRelays()).toEqual(relays);
          unsupported = false;
          rebuilt = signedIn && !blocked;
          break;
        }
      }

      const shouldBeReady = signedIn && !blocked && !unsupported;
      const shouldBeWaiting = signedIn && blocked && !unsupported;
      page.render();
      await vi.advanceTimersByTimeAsync(500);
      const { marmot } = await settle(page.render, ({ marmot }) =>
        marmot.ready === shouldBeReady && marmot.waitingForLease === shouldBeWaiting &&
        marmot.unsupported === (signedIn && unsupported) &&
        (shouldBeReady ? !rebuilt || page.clients.at(-1) !== before : page.lease?.closed !== false),
        shouldBeReady || shouldBeWaiting ? 500 : 0);

      if (shouldBeReady) {
        const client = page.clients.at(-1)!;
        expect(client.lease.pubkey).toBe(account);
        expect(client.relays).toEqual(relays);
        if (before && before !== client) expect(before.events.slice(-2)).toEqual(['dispose', 'close']);
        if (op === 'signer-change') expect(page.attempts.slice(attemptsBefore)).toEqual([account]);
        if (op === 'relay-save') {
          expect(client.events).toContain('rotate');
          expect(ports.publish).toHaveBeenCalledWith(relays, expect.objectContaining({
            kind: 10050, pubkey: account, tags: expect.arrayContaining(relays.map((relay) => ['relay', relay])),
          }), expect.anything());
          expect(ports.toast).toHaveBeenLastCalledWith(expect.objectContaining({
            title: getCopy('en').advanced.relays.savedSuccess, status: 'success',
          }));
        }
        const writes = client.events.filter((entry) => entry === 'create').length;
        expect(await marmot.createGroup('Writable')).toMatchObject({ accountPubkey: account });
        expect(client.events.filter((entry) => entry === 'create')).toHaveLength(writes + 1);
      } else {
        expect(await marmot.createGroup('Unavailable')).toBeNull();
      }

      if (!signedIn || unsupported) {
        const opens = page.attempts.length;
        await vi.advanceTimersByTimeAsync(2_000);
        expect(page.attempts).toHaveLength(opens);
      }
      expect(page.wipes).toBe(expectedWipes);
      expect(page.violations).toEqual([]);
      expect(page.errors, String(page.errors)).toEqual([]);
    }
  } finally {
    page.unmount();
    for (let i = 0; i < 100 && page.lease?.closed === false; i++) await vi.advanceTimersByTimeAsync(0);
  }
  expect(page.violations).toEqual([]);
  expect(page.errors, String(page.errors)).toEqual([]);
  for (const client of page.clients) {
    expect(client.events.filter((entry) => entry === 'dispose' || entry === 'close')).toEqual(['dispose', 'close']);
  }
}

it('AC-OBS-5 closes and reopens through the provider and Settings across lease transitions', async () => {
  await run(['acquire', 'relay-save', 'signer-change', 'sign-out', 'signer-change',
    'incompatible', 'incompatible', 'other-tab', 'relay-save', 'acquire', 'incompatible']);
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom(...operations), { minLength: 1, maxLength: 12 }),
    async (ops) => run(ops),
  ), { seed: 190608, numRuns: 200 });
}, 60_000);

it('closes the client before Settings reloads the page after device reset', async () => {
  const page = mountPage();
  try {
    await settle(page.render, ({ marmot }) => marmot.waitingForLease);
    page.setBlocked(false);
    await vi.advanceTimersByTimeAsync(500);
    await settle(page.render, ({ marmot }) => marmot.ready, 500);
    const client = page.clients.at(-1)!;
    ports.reload.mockImplementation(() => {
      expect(client.events.slice(-2)).toEqual(['dispose', 'close']);
      expect(localStorage.getItem(STORAGE_KEYS.nostrIdentity)).toBeNull();
    });

    page.enter('danger-zone-confirm-input', getCopy('en').advanced.dangerZone.wipeConfirmWord);
    await page.click('danger-zone-confirm-btn');

    expect(ports.reload).toHaveBeenCalledOnce();
    expect(await page.render().marmot.createGroup('After reset')).toBeNull();
    expect(page.violations).toEqual([]);
    expect(page.errors, String(page.errors)).toEqual([]);
  } finally {
    page.unmount();
  }
});

it.each(['sign-out', 'signer replacement'])('aborts an in-flight bootstrap on %s', async (transition) => {
  let release!: () => void;
  const page = mountPage({ listGate: new Promise<void>((resolve) => { release = resolve; }) });
  try {
    await settle(page.render, ({ marmot }) => marmot.waitingForLease);
    page.setBlocked(false);
    await settle(page.render, () => page.clients.at(-1)?.events.includes('list') === true, 500);
    const client = page.clients.at(-1)!;

    const replacing = transition === 'signer replacement';
    if (replacing) {
      page.click('nip07-connect-btn');
      await settle(page.render, ({ identity }) => identity.signerMode === 'nip07' && identity.signerAvailable);
    } else {
      page.setSignedIn(false);
    }
    expect(await page.render().marmot.createGroup('During handoff')).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.clients).toEqual([client]);
    expect(page.attempts.every((pubkey) => pubkey === localPubkey)).toBe(true);

    const attemptsBeforeRelease = page.attempts.length;
    release();
    await settle(page.render, () => client.lease.closed);
    expect(client.events).toEqual(['list', 'dispose', 'close']);

    if (replacing) {
      await settle(page.render, ({ marmot }) => marmot.ready);
      expect(page.attempts.slice(attemptsBeforeRelease)).toEqual([extensionPubkey]);
      expect(page.clients).toHaveLength(2);
      expect(page.clients[1].lease.pubkey).toBe(extensionPubkey);
    } else {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(page.attempts).toHaveLength(attemptsBeforeRelease);
      expect(page.clients).toEqual([client]);
    }
  } finally {
    release();
    page.unmount();
    if (page.lease?.closed === false) {
      await settle(() => page.lease?.closed, Boolean);
    }
  }
  expect(page.violations).toEqual([]);
  expect(page.errors, String(page.errors)).toEqual([]);
});

it('AC-MT-1/2 exposes the overlay while another tab holds the lease, then takes over', async () => {
  const first = mountPage({ storage: createMemoryStorage() });
  const second = mountMarmotTab();
  const sweepSpies = [
    purgeStrangerContacts, purgeStrangerDmCounters, purgeStrangerDmThreads, purgeStrangerDmReactions,
    rememberKnownPeers, markKnownPeersMigrationComplete, startInviteExpirySweep, sweepStaleProfiles,
  ].map((sweep) => vi.mocked(sweep));
  for (const sweep of sweepSpies) sweep.mockClear();
  const sweeps = () => sweepSpies.map((sweep) => sweep.mock.calls.length);
  first.setBlocked(false);
  try {
    const { marmot } = await settle(first.render, ({ marmot }) => marmot.ready && sweeps().every((calls) => calls > 0));
    const group = await marmot.createGroup('Shared group');
    expect(group).toMatchObject({ accountPubkey: localPubkey });
    const client = first.clients[0];
    const activeWrites = client.events.filter((event) => event === 'create');
    const activeSweeps = sweeps();

    const ready = vi.fn();
    void second.render().whenReady().then(ready);
    await settle(second.render, () => first.attempts.length === 2);
    expect(ready).not.toHaveBeenCalled();
    const waiting = await settle(second.render, (marmot) =>
      marmot.waitingForLease && marmot.groups.some(({ id }) => id === group?.id), 10);
    expect(waiting).toMatchObject({ ready: false, unsupported: false });
    expect(waiting.groups).toContainEqual(group);
    expect(ready).toHaveBeenCalledOnce();
    expect(await waiting.getGroup(group!.id)).toBeNull();
    expect(await waiting.createGroup('Read-only')).toBeNull();
    expect(first.clients).toEqual([client]);
    expect(client.events.filter((event) => event === 'create')).toEqual(activeWrites);
    expect(sweeps()).toEqual(activeSweeps);

    first.unmount();
    await settle(() => client.lease.closed && !client.lease.stores.lease.held, Boolean);
    const promoted = await settle(second.render, (marmot) => marmot.ready, 500);
    expect(promoted.waitingForLease).toBe(false);
    expect(first.attempts).toEqual([localPubkey, localPubkey, localPubkey]);
    expect(first.clients[1].lease.pubkey).toBe(localPubkey);
    expect(client.events.slice(-2)).toEqual(['dispose', 'close']);
    await settle(sweeps, (counts) => counts.every((calls, index) => calls > activeSweeps[index]));
    expect(await promoted.createGroup('After handoff')).toMatchObject({ accountPubkey: localPubkey });
    expect(first.clients[1].events).toContain('create');
    expect(ports.reload).not.toHaveBeenCalled();
  } finally {
    second.unmount();
    first.unmount();
    await settle(() => first.clients.every(({ lease }) => lease.closed && !lease.stores.lease.held), Boolean);
  }
  expect(first.violations).toEqual([]);
  expect(first.errors, String(first.errors)).toEqual([]);
});
