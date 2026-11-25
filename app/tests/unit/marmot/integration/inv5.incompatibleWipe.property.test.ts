// @vitest-environment node
/**
 * AC-INV-5 (property): over any generated incompatible-wipe run (one to three accounts, any stop point, any number of
 * restarts, a build guard that passes or refuses on each page load, a stub that raises `storeIncompatible` on every
 * build or only until the library was wiped):
 *   (1) no destructive step (attempt checkpoint, library wipe) precedes a passing build guard, and a refusing page with
 *       no wipe in flight leaves the account's rows byte-identical;
 *   (2) at the instant the library store is wiped every row of the wiped account is already deprecated;
 *   (3) after the account's next completed startup every row of it is deprecated with its FIRST `reason` and `at`;
 *   (4) at most one library wipe runs per page load;
 *   (5) rows of other accounts are unchanged by a page load of this one.
 *
 * Real collaborators: `startAccountLifecycle`, the real `createStoreWipeGuard`, the real idb wipe checkpoint, the real
 * `createIncompatibleWipePlan` / `claimLegacyGroups` / `deprecateAccountRows`, the real overlay and history stores and the
 * library's memory store (its wipe marker is the durable truth across page loads). The only stand-ins are the client
 * bootstrap (it raises `storeIncompatible`, as a stub would) and the build guard's verdict. Seeded from the legacy
 * fixture, so each account also owns unclaimed legacy rows.
 */
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryPersistence, createMemoryStorage } from '@941design/marmot/storage/memory';
import type { WritableStores } from '@941design/marmot/storage';
import {
  createStoreWipeGuard, startAccountLifecycle,
  type AccountClient, type AccountLifecycleOptions, type BootstrapInput, type BuildGuard, type IncompatibleWipePlan,
} from '@/src/lib/marmot/client';
import type { WipeCheckpoint } from '@/src/lib/marmot/client/wipe';
import { claimLegacyGroups, createIncompatibleWipePlan, deprecateAccountRows } from '@/src/lib/marmot/deprecation';
import { defaultStatePorts } from '@/src/lib/marmot/deprecation/clearDeprecatedState';
import { groupSessionWipeCheckpoint } from '@/src/lib/marmot/groupSessionWipeCheckpoint';
import { bareRowBelongsTo, loadAllGroups, saveGroup } from '@/src/lib/marmot/groupStorage';
import { readLegacyAdmins } from '@/src/lib/marmot/legacy';
import { createAccountHistoryStore } from '@/src/lib/marmot/history';
import type { Group } from '@/src/types';
import { snapshotHistory } from '../deprecation/legacySeed';
import { ACCOUNTS, seedDevice, teardownDevice, type AccountLabel } from './world';

type Verdict = 'proceed' | 'stale-build' | 'unverifiable';
type Fault =
  | 'checkpoint-write' | 'pre-start' | 'pre-mid' | 'pre-end' | 'wipe-before' | 'wipe-after'
  | 'tail-start' | 'tail-end' | 'checkpoint-clear';
const FAULTS: readonly Fault[] = ['checkpoint-write', 'pre-start', 'pre-mid', 'pre-end', 'wipe-before', 'wipe-after', 'tail-start', 'tail-end', 'checkpoint-clear'];
const LABELS: readonly AccountLabel[] = ['a', 'b', 'c'];

interface Page { who: AccountLabel; fault: Fault | undefined; verdict: Verdict }
const pageArb: fc.Arbitrary<Page> = fc.record({
  who: fc.constantFrom(...LABELS),
  fault: fc.constantFrom<Fault | undefined>(undefined, undefined, ...FAULTS),
  verdict: fc.constantFrom<Verdict>('proceed', 'proceed', 'stale-build', 'unverifiable'),
});

class Crash extends Error {}
const containsCrash = (error: unknown): boolean => error instanceof Crash || (error instanceof AggregateError && error.errors.some(containsCrash));

interface Env {
  persistence: Record<AccountLabel, ReturnType<typeof createMemoryPersistence>>;
  /** Stub raises `storeIncompatible` on every build, or only while the library has not been wiped. */
  everyBuild: boolean;
  log: string[];
  violations: string[];
  /** The first `deprecated` mark seen per `<account>:<id>` (it must survive every later page). */
  firstMarks: Map<string, Group['deprecated']>;
  seeded: Record<AccountLabel, string[]>;
  /** Fresh ids per run: the history stores are not cleared between runs (their counters are monotonic). */
  tag: string;
}

const ownedBy = async (who: AccountLabel) => (await loadAllGroups()).filter((row) => row.accountPubkey === ACCOUNTS[who]);
/** Rows that are not the wiped account's: other accounts' rows AND ownerless (legacy) rows that do not name this account. */
const foreignRows = async (who: AccountLabel) => (await loadAllGroups())
  .filter((row) => row.accountPubkey ? row.accountPubkey !== ACCOUNTS[who] : !bareRowBelongsTo(row, ACCOUNTS[who]))
  .sort((x, y) => `${x.accountPubkey ?? ''}:${x.id}`.localeCompare(`${y.accountPubkey ?? ''}:${y.id}`));

function withWipe(stores: WritableStores, wrap: (real: WritableStores['account']['wipe']) => WritableStores['account']['wipe']): WritableStores {
  const real = stores.account.wipe.bind(stores.account);
  const account = new Proxy(stores.account, {
    get(target, prop) {
      if (prop === 'wipe') return wrap(real);
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return Object.create(stores, { account: { value: account } }) as WritableStores;
}

/** One page load of `page.who`: a fresh guard and lifecycle over the same durable app and library state. */
async function runPage(env: Env, pageNo: number, page: Page) {
  const owner = ACCOUNTS[page.who];
  const tag = `p${pageNo}:${page.who}`;
  const log = (event: string) => env.log.push(`${tag}:${event}`);
  let wipesThisPage = 0;
  let dead = false;
  const crash = (at: Fault) => {
    if (dead) throw new Crash('dead');
    if (page.fault === at) { dead = true; throw new Crash(at); }
  };
  const intentAtStart = await groupSessionWipeCheckpoint.read(owner);
  const buildGuard: BuildGuard = { check: async () => { log(`guard:${page.verdict}`); return page.verdict; } };
  const checkpoint: WipeCheckpoint = {
    read: (pk) => groupSessionWipeCheckpoint.read(pk),
    async write(pk, marker) { crash('checkpoint-write'); log('checkpoint-write'); await groupSessionWipeCheckpoint.write(pk, marker); },
    async clear(pk) { crash('checkpoint-clear'); log('checkpoint-clear'); await groupSessionWipeCheckpoint.clear(pk); },
  };
  let deprecateCalls = 0;
  const realPlan = (statePorts?: Parameters<typeof deprecateAccountRows>[2]) => createIncompatibleWipePlan({
    claim: (account) => claimLegacyGroups(account, { readLegacyAdmins }),
    deprecate: (account) => deprecateAccountRows(account, 'incompatible', statePorts),
    warn: () => undefined,
  });
  const plan: IncompatibleWipePlan = {
    async deprecateAccount(account) {
      const call = ++deprecateCalls;
      log('deprecate');
      if (call === 1) {
        crash('pre-start');
        if (page.fault === 'pre-mid') {
          // Half-way: clearing the library-dependent state of the second row fails after the first is marked.
          let seen = 0;
          await realPlan({
            statePorts: { ...defaultStatePorts, clearSponsorDirectInvites: async (groupId, acct) => { if (++seen === 2) { dead = true; throw new Crash('pre-mid'); } await defaultStatePorts.clearSponsorDirectInvites(groupId, acct); } },
          }).deprecateAccount(account);
          return;
        }
        await realPlan().deprecateAccount(account);
        crash('pre-end');
        return;
      }
      crash('tail-start');
      await realPlan().deprecateAccount(account);
      crash('tail-end');
    },
  };
  const start: NonNullable<AccountLifecycleOptions['start']> = async (input) => {
    if (dead) throw new Crash('dead');
    const opened = await createMemoryStorage({ persistence: env.persistence[page.who] }).openForWrite(owner);
    const stores = withWipe(opened, (realWipe) => async (options) => {
      crash('wipe-before');
      // Clause 2, observed AT the library wipe: every row the account owns is already deprecated.
      const notYet = (await ownedBy(page.who)).filter((row) => !row.deprecated).map((row) => row.id);
      if (notYet.length) env.violations.push(`${tag}: library wiped while ${notYet.join(',')} not deprecated`);
      log('library-wipe');
      const marker = await realWipe(options);
      wipesThisPage++;
      crash('wipe-after');
      return marker;
    });
    try {
      await input.beforeClientConstruction!(stores);
      const wiped = (await stores.account.wipeMarker())?.reason === 'incompatible';
      if (env.everyBuild || !wiped) {
        input.clientEvents.storeIncompatible({ error: new Error('incompatible store') } as never);
        await input.beforeStoresClose!(stores);
        return { status: 'aborted' };
      }
      return { status: 'ready', account: { handle: { leaseHeld: () => true }, ensure: { keyPackage: 'present' }, teardown: async () => {} } as unknown as AccountClient };
    } finally {
      await opened.close();
    }
  };
  const errors: unknown[] = [];
  const lifecycle = startAccountLifecycle({
    makeInput: (signal) => ({ signal, clientEvents: { storeIncompatible: () => {} } }) as unknown as BootstrapInput,
    start,
    wipeGuard: createStoreWipeGuard({ buildGuard }),
    incompatibleWipe: plan,
    wipeCheckpoint: checkpoint,
    onState: () => undefined,
    onError: (error) => errors.push(error),
    pollMs: 2,
    startupRetryMs: 2,
  });
  const hung = Symbol('hung');
  let ceiling: ReturnType<typeof setTimeout> | undefined;
  const before = { mine: JSON.stringify((await ownedBy(page.who)).sort((x, y) => x.id.localeCompare(y.id))), foreign: JSON.stringify(await foreignRows(page.who)), history: JSON.stringify(await snapshotHistory()) };
  const settled = await Promise.race([lifecycle.whenReady(), new Promise((resolve) => { ceiling = setTimeout(() => resolve(hung), 120_000); })]);
  clearTimeout(ceiling);
  await lifecycle.stop();
  if (settled === hung) throw new Error(`page ${tag} did not settle (fault ${page.fault}, verdict ${page.verdict})`);
  if (errors.some((error) => !containsCrash(error))) throw new Error(`page ${tag} raised ${errors.map(String)}`);

  // (4) at most one library wipe per page load.
  if (wipesThisPage > 1) env.violations.push(`${tag}: ${wipesThisPage} library wipes in one page load`);
  // (1) no destructive step before a passing guard; a refusing page without a wipe in flight changes nothing of the account's.
  const mine = env.log.filter((entry) => entry.startsWith(`${tag}:`)).map((entry) => entry.slice(tag.length + 1));
  const proceeded = mine.indexOf('guard:proceed');
  for (const destructive of ['checkpoint-write', 'library-wipe']) {
    const at = mine.indexOf(destructive);
    if (at >= 0 && (proceeded < 0 || proceeded > at)) env.violations.push(`${tag}: ${destructive} before a passing guard (${mine.join(' > ')})`);
  }
  if (page.verdict !== 'proceed' && !intentAtStart) {
    const after = JSON.stringify((await ownedBy(page.who)).sort((x, y) => x.id.localeCompare(y.id)));
    // Claims never run on a refusing page: the claim is part of the guarded plan.
    if (after !== before.mine) env.violations.push(`${tag}: a refusing page without a wipe in flight changed the account's rows`);
    if (mine.some((entry) => entry === 'checkpoint-write' || entry === 'library-wipe' || entry === 'deprecate')) env.violations.push(`${tag}: refusing page ran ${mine.join(' > ')}`);
  }
  // (5) other accounts' rows unchanged.
  if (JSON.stringify(await foreignRows(page.who)) !== before.foreign) env.violations.push(`${tag}: another account's (or an unclaimed legacy) rows changed`);
  // The id-keyed history of every group (shared with the foreign rows) is never touched by a wipe.
  if (JSON.stringify(await snapshotHistory()) !== before.history) env.violations.push(`${tag}: id-keyed group history changed`);
  // First marks.
  for (const row of await ownedBy(page.who)) {
    const key = `${row.accountPubkey}:${row.id}`;
    if (row.deprecated && !env.firstMarks.has(key)) env.firstMarks.set(key, row.deprecated);
    if (env.firstMarks.has(key)) {
      if (JSON.stringify(row.deprecated) !== JSON.stringify(env.firstMarks.get(key))) env.violations.push(`${tag}: ${key} lost its first mark ${JSON.stringify(env.firstMarks.get(key))} -> ${JSON.stringify(row.deprecated)}`);
    }
  }
}

/** Live rows (some with history, one already deprecated by an earlier legacy claim) for each account on top of the fixture's bare rows. */
async function seedAccounts(env: Env) {
  for (const who of LABELS) {
    const owner = ACCOUNTS[who];
    env.seeded[who] = [];
    for (const n of [1, 2]) {
      const id = `${env.tag}-${who}-live-${n}`;
      await saveGroup({ id, name: `Live ${id}`, createdAt: 1, relays: [], accountPubkey: owner, memberPubkeys: Object.values(ACCOUNTS), adminPubkeys: [owner] });
      for (let i = 0; i < 2; i++) await createAccountHistoryStore(owner).nextSeq(id);
      env.seeded[who].push(id);
    }
    const id = `${env.tag}-${who}-old-deprecated`;
    await saveGroup({ id, name: id, createdAt: 1, relays: [], accountPubkey: owner, memberPubkeys: [owner], deprecated: { reason: 'legacy', at: 7 } });
    env.seeded[who].push(id);
  }
}

let runCounter = 0;
async function runScenario(pages: Page[], everyBuild: boolean) {
  await seedDevice();
  const env: Env = {
    persistence: { a: createMemoryPersistence(), b: createMemoryPersistence(), c: createMemoryPersistence() },
    everyBuild, log: [], violations: [], firstMarks: new Map(), seeded: { a: [], b: [], c: [] }, tag: `run${++runCounter}`,
  };
  await seedAccounts(env);
  const trace = (note: string) => `${note}; pages ${JSON.stringify(pages)}; log ${env.log.join(' | ')}`;
  let pageNo = 0;
  for (const page of pages) {
    await runPage(env, ++pageNo, page);
    // A stub raising on every build wipes again on every proceeding page; spacing keeps the library's ms marker clock distinct.
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  expect(env.violations, trace('during the run')).toEqual([]);
  // (3) the next completed startup of each account that was loaded: every row deprecated with its first reason and at.
  const touched = [...new Set(pages.map((page) => page.who))];
  for (const who of touched) {
    await runPage(env, ++pageNo, { who, fault: undefined, verdict: 'proceed' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const rows = await ownedBy(who);
    expect(rows.length, trace(`rows of ${who}`)).toBeGreaterThanOrEqual(env.seeded[who].length);
    for (const row of rows) {
      expect(row.deprecated, trace(`${who}:${row.id} after the next completed startup`)).toBeDefined();
      expect(row.deprecated, trace(`${who}:${row.id} first mark`)).toEqual(env.firstMarks.get(`${row.accountPubkey}:${row.id}`));
    }
    const old = rows.find((row) => row.id === `${env.tag}-${who}-old-deprecated`);
    expect(old?.deprecated, trace('earlier mark')).toEqual({ reason: 'legacy', at: 7 });
    // History is never touched by the wipe.
    for (const id of env.seeded[who].slice(0, 2)) expect(await createAccountHistoryStore(ACCOUNTS[who]).nextSeq(id), trace(`history of ${id}`)).toBe(3);
    expect(await groupSessionWipeCheckpoint.read(ACCOUNTS[who]), trace('checkpoint cleared')).toBeUndefined();
  }
  expect(env.violations, trace('after the final startups')).toEqual([]);
  // Accounts never loaded keep every row exactly as seeded (live, no deprecation).
  for (const who of LABELS.filter((l) => !touched.includes(l))) {
    const rows = await ownedBy(who);
    expect(rows.filter((row) => row.deprecated).map((row) => row.id), trace(`untouched ${who}`)).toEqual([`${env.tag}-${who}-old-deprecated`]);
  }
  return env;
}

beforeEach(teardownDevice);
afterEach(teardownDevice);

describe('AC-INV-5: the incompatible wipe ordering holds over generated runs', () => {
  it('fixed seed, 25 runs of up to 5 page loads over up to three accounts', async () => {
    await fc.assert(fc.asyncProperty(fc.array(pageArb, { minLength: 1, maxLength: 5 }), fc.boolean(), (pages, everyBuild) => runScenario(pages, everyBuild).then(() => undefined)),
      { seed: 50505, numRuns: 25 });
  }, 900_000);

  it('the generator covers every fault, every verdict and several accounts (guards the property against a degenerate generator)', () => {
    const faults = new Set<unknown>();
    const verdicts = new Set<string>();
    const accounts = new Set<string>();
    fc.assert(fc.property(fc.array(pageArb, { minLength: 1, maxLength: 5 }), (pages) => {
      for (const page of pages) { faults.add(page.fault); verdicts.add(page.verdict); accounts.add(page.who); }
    }), { seed: 50505, numRuns: 25 });
    expect([...faults].filter((f) => f !== undefined).sort()).toEqual([...FAULTS].sort());
    expect(verdicts.size).toBe(3);
    expect(accounts.size).toBe(3);
  });

  it('a refusing guard on the first page and a clean page after it: nothing ran before the guard passed, then everything is deprecated', async () => {
    const env = await runScenario([{ who: 'a', fault: undefined, verdict: 'stale-build' }, { who: 'a', fault: 'wipe-after', verdict: 'proceed' }], false);
    expect(env.log.filter((entry) => entry.startsWith('p1:'))).toEqual(['p1:a:guard:stale-build']);
  });
});
