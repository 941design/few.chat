// @vitest-environment node
/**
 * Crash replay of a withdraw that drops delete / edit signals (ruling matrix item 11, AC-WDR-7): wherever the
 * withdraw is interrupted - after the rows were marked `withdrawing`, in the middle of the slot recompute (after the
 * reset, before / after the fold wrote), or after the retract but before the rows were deleted - a NEW sink instance
 * finishes it (startup recovery) and the stores converge to the oracle (dispatching only the survivors into empty
 * stores), and a later unrelated recompute does not resurrect what the interrupted withdraw dropped.
 *
 * Real collaborators: chatPersistence, messageEdits, the sink and dispatcher (realApp.ts) over fake-indexeddb. The
 * crash is injected at the seams: a handler wrapper (crash before / after the real retract) and a failing idb write
 * (crash inside the recompute).
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// One-shot failure injection of an idb write: the (skip+1)th write of `key` after arming rejects.
const fault = vi.hoisted(() => ({ key: null as string | null, skip: 0, afterCommit: false }));
vi.mock('idb-keyval', async (importOriginal) => {
  const real = await importOriginal<typeof import('idb-keyval')>();
  return {
    ...real,
    set: (key: IDBValidKey, value: unknown, store?: Parameters<typeof real.set>[2]) => {
      if (fault.key !== null && key === fault.key) {
        if (fault.skip > 0) fault.skip -= 1;
        else {
          fault.key = null;
          if (fault.afterCommit) {
            return real.set(key, value, store).then(() => { throw new Error('interrupted after write'); });
          }
          return Promise.reject(new Error('disk full'));
        }
      }
      return real.set(key, value, store);
    },
  };
});
vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }));

import { createHistoryBackend, createIdbHistoryStore, type AppHistoryBackend, type GroupHistoryHandlers } from '@/src/lib/marmot/history';
import { applyDeleteEditSignal, clearAllMessageEditsState, groupIdFor, PENDING_SIGNAL_CAP, resolvePendingSignalsForSlot, snapshotMessageEditsState } from '@/src/lib/messageEdits/api';
import { get, set } from 'idb-keyval';
import { PRESSURE_EVENT_CAP, PRESSURE_KEY, recordRelease, type PendingSignal } from '@/src/lib/messageEdits/pendingQueue';
import { appendMessage, clearMessages, loadMessages } from '@/src/lib/marmot/chatPersistence';
import { ALICE, BOB, buildRealApp, ev, installLocalStorage, type RealApp } from './realApp';
import { append, expectOracle, runOracle, runSteps, snapshot, withdraw, type Step } from './oracle';

const T = 1_700_000_000;
const SLOT_META = 'few:messageEditsSlotMeta:v1';

let apps: RealApp[] = [];
let sinks: AppHistoryBackend[] = [];
const make = () => {
  const app = buildRealApp();
  apps.push(app);
  return app;
};
beforeEach(async () => {
  installLocalStorage();
  apps = [];
  sinks = [];
  fault.key = null;
  fault.skip = 0;
  fault.afterCommit = false;
  await clearAllMessageEditsState();
});
afterEach(async () => {
  for (const sink of sinks) await sink.dispose();
  for (const app of apps) await app.sink.dispose();
});

const message = (app: RealApp) => app.entry({ eventId: 'eb', account: ALICE, rumorId: 'm1', content: 'orig m1', at: T - 100 });
const edit = (app: RealApp, label: string, rev: number, content: string) =>
  app.entry({ eventId: label, kind: 9, account: ALICE, rumorId: `r-${label}`, content, tags: [['e', 'm1', '', 'edit'], ['rev', String(rev)]], at: rev });
const del = (app: RealApp, label: string, rev: number) =>
  app.entry({ eventId: label, kind: 5, account: ALICE, rumorId: `r-${label}`, content: '', tags: [['e', 'm1']], at: rev });
const row = async (app: RealApp) => (await app.messages()).find((m) => m.id === 'm1');

/** The app's group store opened by ANOTHER sink instance (a "second session" over the same rows). */
const openSink = (app: RealApp, handlers: GroupHistoryHandlers): AppHistoryBackend => {
  const sink = createHistoryBackend({ handlers, store: createIdbHistoryStore(`s5-${app.groupId}`), onError: () => undefined });
  sinks.push(sink);
  return sink;
};

type Crash = 'after-mark' | 'after-retract' | 'after-reset' | 'after-fold-row-write';
const CRASHES: Crash[] = ['after-mark', 'after-reset', 'after-fold-row-write', 'after-retract'];

/**
 * Appends `build(app)` through the app's sink, then withdraws `labels` through a sink whose withdraw is interrupted
 * at `crash`; returns the app after a second sink instance recovered the group.
 */
async function interrupted(
  build: (app: RealApp) => Step[],
  labels: string[],
  crash: Crash,
  /** Chat-row writes that complete before `after-reset` fails the next one (the reset itself, unless the retract only removes a row). */
  rowWritesBeforeCrash = 1,
): Promise<{ app: RealApp; steps: Step[]; recovered: AppHistoryBackend }> {
  const app = make();
  const steps = build(app);
  await runSteps(app, steps);

  let crashed = false;
  const faulty: GroupHistoryHandlers = {
    dispatch: (input) => app.dispatcher.dispatch(input),
    retract: async (input) => {
      if (crash === 'after-mark') throw new Error('crash after the mark');
      if (crash === 'after-reset') {
        // the 1st write of the chat rows during the recompute is the reset, the 2nd is the fold's
        fault.key = `few:messages:${app.groupId}`;
        fault.skip = rowWritesBeforeCrash;
      }
      if (crash === 'after-fold-row-write') fault.key = SLOT_META; // the fold's row write landed, its meta write fails
      try {
        await app.dispatcher.retract(input);
      } finally {
        fault.key = null;
      }
      if (crash === 'after-retract' && !crashed) {
        crashed = true;
        throw new Error('crash after the retract, before the rows were deleted');
      }
    },
  };
  await app.sink.dispose();
  const first = openSink(app, faulty);
  try {
    await expect(first.withdraw(app.groupId, ev(...labels))).rejects.toThrow();
    expect((await app.row(labels[0]))?.withdrawing).toBe(true);
  } finally {
    await first.dispose();
  }

  const recovered = openSink(app, app.dispatcher);
  expect(await recovered.sweep()).toEqual({ redispatched: 0, failed: 0 });
  for (const label of labels) expect(await app.row(label)).toBeUndefined();
  return { app, steps: [...steps, withdraw(...labels)], recovered };
}

describe('withdrawal under shared queue pressure', { timeout: 30_000 }, () => {
  it.each(['ordinary withdraw', 'restart after marking'] as const)('restores an edit displaced by another slot on %s', async (mode) => {
    const crowded = (app: RealApp) => Array.from({ length: PENDING_SIGNAL_CAP + 1 }, (_, idx) => append(
      app.entry({
        eventId: `pending-${idx}`, kind: 9, account: ALICE, rumorId: `rp-${idx}`,
        content: `replacement ${idx}`, tags: [['e', idx === 0 ? 'm1' : `other-${idx}`, '', 'edit'], ['rev', String(T)]], at: T,
      }),
    ));
    const last = `pending-${PENDING_SIGNAL_CAP}`;
    let app: RealApp;
    let sink: AppHistoryBackend;
    let steps: Step[];
    if (mode === 'restart after marking') {
      const result = await interrupted(crowded, [last], 'after-mark');
      ({ app, steps } = result);
      sink = result.recovered;
    } else {
      app = make();
      sink = app.sink;
      steps = [...crowded(app), withdraw(last)];
      await runSteps(app, steps);
    }
    const base = message(app);
    await sink.append(base);
    expect(await app.row(last)).toBeUndefined();
    const actual = await snapshot(app);

    // Both groups share the edit queue. Start the oracle with an empty queue.
    await sink.dispose();
    await clearAllMessageEditsState();
    const oracle = await runOracle([...steps, append(base)], make);
    expect(await row(oracle)).toMatchObject({ content: 'replacement 0', edited: true });
    expect(actual).toEqual(await snapshot(oracle));
  });

  it.each(['before', 'after', 'between duplicate carriers', 'before a newer direct edit'])('restores a DM edit with base arrival %s withdrawal or redelivery', async (when) => {
    const app = make();
    const thread = { kind: 'dm', peerPubkeyHex: when === 'before' ? ALICE : when === 'after' ? BOB : when === 'between duplicate carriers' ? 'c'.repeat(64) : 'e'.repeat(64) } as const;
    const dm = groupIdFor(thread);
    await applyDeleteEditSignal(thread, {
      id: 'dm-edit', kind: 14, pubkey: ALICE, created_at: T, content: 'DM replacement',
      tags: [['e', 'dm-base', '', 'edit'], ['rev', String(T)]],
    });
    const putBase = async () => {
      await appendMessage(dm, { id: 'dm-base', senderPubkey: ALICE, content: 'DM base', groupId: dm, createdAt: (T - 1) * 1000 });
      await resolvePendingSignalsForSlot(thread, 'dm-base', ALICE);
    };
    for (let n = 0; n < PENDING_SIGNAL_CAP; n++) {
      await app.sink.append(app.entry({
        eventId: `pressure-${n}`, rumorId: `edit-${n}`, kind: 9, account: BOB,
        tags: [['e', `slot-${n}`, '', 'edit'], ['rev', String(T)]], content: 'group edit', at: T,
      }));
    }
    if (when !== 'after') {
      await putBase();
      expect((await loadMessages(dm)).messages[0].content).toBe('DM base');
    }
    if (when === 'before a newer direct edit') {
      await applyDeleteEditSignal(thread, {
        id: 'later', kind: 14, pubkey: ALICE, created_at: T + 1, content: 'newer',
        tags: [['e', 'dm-base', '', 'edit'], ['rev', String(T + 1)]],
      });
    }
    if (when === 'between duplicate carriers') {
      const n = PENDING_SIGNAL_CAP - 1;
      await app.sink.append(app.entry({
        eventId: 'duplicate', rumorId: `edit-${n}`, kind: 9, account: BOB,
        tags: [['e', `slot-${n}`, '', 'edit'], ['rev', String(T)]], content: 'group edit', at: T,
      }));
    }
    await app.sink.withdraw(app.groupId, ev(`pressure-${PENDING_SIGNAL_CAP - 1}`));
    if (when === 'after') await putBase();
    expect((await loadMessages(dm)).messages[0]).toMatchObject({ content: when === 'before a newer direct edit' ? 'newer' : 'DM replacement', edited: true });
  });

  // All crash boundaries start from the same real, fully populated pending
  // queue. Capture it once so the oracle and each restart case can reuse it.
  let crowdedDmQueue: PendingSignal[] | undefined;
  it.each(['pending queue', 'DM body', 'DM slot metadata', 'pressure record'] as const)(
    'resumes after the %s was committed and remains quiet on the next startup', async (boundary) => {
      const thread = { kind: 'dm', peerPubkeyHex: '5'.repeat(64) } as const;
      const dm = groupIdFor(thread);
      const pressureKey = 'few:messageEditsPressure:v1';
      const pendingKey = 'few:messageEditsPendingSignals:v1';
      const prepare = async (app: RealApp, includeWithdrawn: boolean) => {
        await clearMessages(dm);
        if (crowdedDmQueue) {
          await set(pendingKey, crowdedDmQueue);
        } else {
          for (let i = 0; i < PENDING_SIGNAL_CAP; i++) {
            await applyDeleteEditSignal(thread, {
              id: `dm-edit-${i}`, kind: 14, pubkey: ALICE, created_at: T, content: `replacement ${i}`,
              tags: [['e', `dm-base-${i}`, '', 'edit'], ['rev', String(T)]],
            });
          }
          crowdedDmQueue = await get<PendingSignal[]>(pendingKey);
          expect(crowdedDmQueue).toHaveLength(PENDING_SIGNAL_CAP);
        }
        if (includeWithdrawn) await app.sink.append(edit(app, 'pressure', T + 1, 'group pressure'));
        await appendMessage(dm, { groupId: dm, senderPubkey: ALICE, id: 'dm-base-0', content: 'original', createdAt: T * 1000 });
        await resolvePendingSignalsForSlot(thread, 'dm-base-0', ALICE);
      };
      const projection = async (app: RealApp) => ({
        group: await snapshot(app),
        dm: (await loadMessages(dm)).messages,
        dmEdits: await snapshotMessageEditsState(dm),
      });
      const oracle = make();
      await prepare(oracle, false);
      const expected = await projection(oracle);
      expect(expected.dm[0]).toMatchObject({ content: 'replacement 0', edited: true });
      await oracle.sink.dispose();
      await clearAllMessageEditsState();

      const first = make();
      await prepare(first, true);
      expect((await loadMessages(dm)).messages[0].content).toBe('original');
      fault.key = {
        'pending queue': pendingKey, 'DM body': `few:messages:${dm}`,
        'DM slot metadata': SLOT_META, 'pressure record': pressureKey,
      }[boundary];
      // The first pending write drops the withdrawn slot. The next replaces
      // the shared queue with the projection over the surviving offers.
      fault.skip = boundary === 'pending queue' ? 1 : 0;
      fault.afterCommit = true;
      await expect(first.sink.withdraw(first.groupId, ev('pressure'))).rejects.toThrow('interrupted after write');
      expect((await first.row('pressure'))?.withdrawing).toBe(true);
      expect(fault.key).toBeNull();
      const pending = await get<Array<{ rumorId: string }>>(pendingKey);
      expect(pending).toHaveLength(PENDING_SIGNAL_CAP - 1);
      expect(pending?.some((entry) => entry.rumorId === 'r-pressure')).toBe(false);
      const dmRow = (await loadMessages(dm)).messages[0];
      expect(dmRow.content).toBe(boundary === 'pending queue' ? 'original' : 'replacement 0');
      const meta = await get<Array<{ threadKey: string; slotId: string }>>(SLOT_META);
      expect(meta?.some((e) => e.threadKey === dm && e.slotId === dmRow.id) ?? false)
        .toBe(boundary === 'DM slot metadata' || boundary === 'pressure record');
      const evidence = await get<{ events: Array<{ entry?: { rumorId: string } }> }>(pressureKey);
      expect(evidence?.events.some((e) => e.entry?.rumorId === 'r-pressure')).toBe(boundary !== 'pressure record');
      await first.sink.dispose();

      for (let startup = 0; startup < 2; startup++) {
        const app = buildRealApp({ groupId: first.groupId });
        apps.push(app);
        expect(await app.sink.sweep()).toEqual({ redispatched: 0, failed: 0 });
        expect(await app.row('pressure')).toBeUndefined();
        expect(await projection(app)).toEqual(expected);
        for (const effect of Object.values(app.spies)) expect(effect).not.toHaveBeenCalled();
        expect(app.jobs).toHaveLength(0);
        await app.sink.dispose();
      }
    },
  );

  it('preserves the prior replacement when the winning offer predates the first eviction', async () => {
    const app = make();
    const filler = (n: number) => app.entry({
      eventId: `filler-${n}`, rumorId: `edit-${n}`, kind: 9, account: BOB,
      tags: [['e', `slot-${n}`, '', 'edit'], ['rev', String(T)]], content: 'filler', at: T,
    });
    const steps = [
      append(filler(0)), append(edit(app, 'e1', T, 'first')), append(edit(app, 'e2', T + 1, 'second')),
      ...Array.from({ length: PENDING_SIGNAL_CAP - 1 }, (_, idx) => append(filler(idx + 1))),
      withdraw('e2'), append(message(app)),
    ];
    await runSteps(app, steps);
    const actual = await snapshot(app);
    await clearAllMessageEditsState();
    const oracle = await runOracle(steps, make);
    expect(await row(oracle)).toMatchObject({ content: 'first', edited: true });
    expect(actual).toEqual(await snapshot(oracle));
  });

  const filler = (app: RealApp, n: number) => app.entry({
    eventId: `fill-${n}`, rumorId: `edit-${n}`, kind: 9, account: BOB,
    tags: [['e', `slot-${n}`, '', 'edit'], ['rev', String(T)]], content: 'filler', at: T,
  });

  it.each(['absent', 'before', 'after'])('returns each named ID of a direct delete once on withdraw, with alias arrival %s', async (aliasBase) => {
    const app = make();
    const alias = append(app.entry({ eventId: 'alias-base', rumorId: 'r-e2', account: ALICE, content: 'alias', at: T }));
    const steps = [
      append(edit(app, 'e1', T, 'one')), append(edit(app, 'e2', T + 1, 'two')), append(message(app)),
      ...(aliasBase === 'before' ? [alias] : []),
      append(app.entry({
        eventId: 'delete', kind: 5, rumorId: 'delete', account: ALICE,
        tags: [['e', 'm1'], ['e', 'r-e2']], content: '', at: T + 2,
      })),
      ...(aliasBase === 'after' ? [alias] : []),
      withdraw('eb'),
    ];
    await runSteps(app, steps);
    const actual = await snapshot(app);
    await clearAllMessageEditsState();
    const oracle = await runOracle(steps, make);
    expect(actual).toEqual(await snapshot(oracle));
  });

  it('resets a released group slot and folds later direct edits when another group withdraws pressure', async () => {
    const app = make();
    const other = make();
    await app.sink.append(edit(app, 'old', T + 10, 'higher'));
    for (let i = 0; i < PENDING_SIGNAL_CAP; i++) await other.sink.append(filler(other, i));
    await app.sink.append(edit(app, 'new', T + 5, 'lower'));
    await other.sink.append(filler(other, PENDING_SIGNAL_CAP));
    await app.sink.append(message(app));
    await app.sink.append(edit(app, 'direct', T + 1, 'direct'));
    expect(await row(app)).toMatchObject({ content: 'lower' });
    await other.sink.withdraw(other.groupId, ev(`fill-${PENDING_SIGNAL_CAP - 1}`));
    expect(await row(app)).toMatchObject({ content: 'direct', rev: T + 1, edited: true });
  });

  it('withdraws an edit correctly over a record that ordinary group traffic rolled forward', async () => {
    const app = make();
    const other = make();
    for (let i = 0; i <= PENDING_SIGNAL_CAP; i++) await other.sink.append(filler(other, i)); // overflow starts the record
    await app.sink.append(edit(app, 'e1', T + 5, 'lower'));
    // enough unrelated group messages to fill (and roll) the 512-event record
    for (let i = 0; i < PRESSURE_EVENT_CAP + 20; i++) {
      await recordRelease({ kind: 'release', threadKey: 'pad-group', targetId: `pad${i}`, carrierEventId: `pad-c${i}` });
    }
    const rolled = await get<{ events: unknown[] } | null>(PRESSURE_KEY);
    expect(rolled).not.toBeNull();
    expect(rolled!.events.length).toBeLessThan(PRESSURE_EVENT_CAP);
    await other.sink.append(filler(other, PENDING_SIGNAL_CAP + 1));
    await app.sink.append(message(app));
    await app.sink.append(edit(app, 'direct', T + 1, 'direct'));
    expect(await row(app)).toMatchObject({ content: 'lower' });
    await app.sink.withdraw(app.groupId, ev('e1'));
    expect(await row(app)).toMatchObject({ content: 'direct', rev: T + 1, edited: true });
  });

  it('moves edit resolution to the surviving base carrier', async () => {
    const app = make();
    const base2 = app.entry({ eventId: 'base2', account: ALICE, rumorId: 'm1', content: 'orig m1', at: T - 100 });
    const steps = [
      append(edit(app, 'first', T, 'first')), append(edit(app, 'newer', T + 1, 'newer')),
      append(message(app)), ...Array.from({ length: PENDING_SIGNAL_CAP }, (_, i) => append(filler(app, i))),
      append(base2), withdraw('eb'),
    ];
    await runSteps(app, steps);
    const actual = await snapshot(app);
    await clearAllMessageEditsState();
    const oracle = await runOracle(steps, make);
    expect(await row(oracle)).toMatchObject({ content: 'orig m1' });
    expect(actual).toEqual(await snapshot(oracle));
  });

  it('preserves an applied DM revision when the original DM body has already been discarded', async () => {
    const app = make();
    const thread = { kind: 'dm', peerPubkeyHex: 'f'.repeat(64) } as const;
    const dm = groupIdFor(thread);
    const offer = (rev: number, content: string) => applyDeleteEditSignal(thread, {
      id: content, pubkey: ALICE, kind: 14, created_at: rev, content,
      tags: [['e', 'base', '', 'edit'], ['rev', String(rev)]],
    });
    await offer(T + 10, 'higher');
    for (let i = 0; i < PENDING_SIGNAL_CAP; i++) await app.sink.append(filler(app, i));
    await offer(T, 'lower');
    await app.sink.append(filler(app, PENDING_SIGNAL_CAP));
    await appendMessage(dm, { groupId: dm, senderPubkey: ALICE, id: 'base', content: 'original', createdAt: T * 1000 });
    await resolvePendingSignalsForSlot(thread, 'base', ALICE);
    expect((await loadMessages(dm)).messages[0]).toMatchObject({ content: 'lower' });
    await app.sink.withdraw(app.groupId, ev(`fill-${PENDING_SIGNAL_CAP - 1}`));
    const visible = (await loadMessages(dm)).messages[0];
    expect(visible.content).toBe('lower');
    expect(visible.original).toBeUndefined();
    expect(await get('few:messageEditsPressure:v1')).toBeNull();
  });

  it('removes a released base from the queue timeline when its last carrier is withdrawn', async () => {
    const app = make();
    const steps = [
      append(edit(app, 'e1', T, 'first')),
      ...Array.from({ length: PENDING_SIGNAL_CAP }, (_, idx) => append(filler(app, idx))),
      append(message(app)), withdraw('eb'), withdraw(`fill-${PENDING_SIGNAL_CAP - 1}`), append(message(app)),
    ];
    await runSteps(app, steps);
    const actual = await snapshot(app);
    await clearAllMessageEditsState();
    const oracle = await runOracle(steps, make);
    expect(await row(oracle)).toMatchObject({ content: 'first', edited: true });
    expect(actual).toEqual(await snapshot(oracle));
  });

  it('keeps the surviving edit evicted when replay resumes after the pressure update committed', async () => {
    const build = (app: RealApp) => [
      append(filler(app, 0)), append(edit(app, 'e1', T, 'older')),
      ...Array.from({ length: PENDING_SIGNAL_CAP - 1 }, (_, idx) => append(filler(app, idx + 1))),
      append(edit(app, 'e2', T + 1, 'newer')), append(filler(app, PENDING_SIGNAL_CAP)),
      append(app.entry({ account: BOB, eventId: 'release', rumorId: 'slot-4', content: 'released', at: T })),
    ];
    const { app, steps, recovered } = await interrupted(build, ['e2'], 'after-retract');
    const base = message(app);
    await recovered.append(base);
    const actual = await snapshot(app);
    await clearAllMessageEditsState();
    const oracle = await runOracle([...steps, append(base)], make);
    expect(await row(oracle)).toMatchObject({ content: 'orig m1' });
    expect(actual).toEqual(await snapshot(oracle));
  });

});

describe('(11) a withdraw interrupted at any step converges to the oracle in a new instance', () => {
  const stacked = (app: RealApp): Step[] => [
    append(message(app)),
    append(edit(app, 'e1', T, 'first')),
    append(edit(app, 'e2', T + 10, 'second')),
  ];

  for (const crash of CRASHES) {
    it(`edit withdrawn, crash ${crash}`, async () => {
      const { app, steps } = await interrupted(stacked, ['e2'], crash);
      await expectOracle(app, steps, make);
      expect(await row(app)).toMatchObject({ content: 'first', edited: true, rev: T });
    });

    it(`delete withdrawn, crash ${crash}`, async () => {
      const { app, steps } = await interrupted((a) => [append(message(a)), append(edit(a, 'e1', T, 'first')), append(del(a, 'd1', T + 10))], ['d1'], crash);
      await expectOracle(app, steps, make);
      expect(await row(app)).toMatchObject({ content: 'first', edited: true });
      expect((await row(app))?.tombstoned).toBeFalsy();
    });

    it(`base message withdrawn, crash ${crash}`, async () => {
      const { app, steps } = await interrupted(stacked, ['eb'], crash, 0);
      await expectOracle(app, steps, make);
      expect(await row(app)).toBeUndefined();
    });

    it(`the whole stack withdrawn in one batch, crash ${crash}`, async () => {
      const { app, steps } = await interrupted(stacked, ['e1', 'e2'], crash, 0);
      await expectOracle(app, steps, make);
      const actual = await snapshot(app);
      expect((await row(app))?.original).toBeUndefined();
    });

    it(`a later unrelated recompute does not resurrect the dropped signal (crash ${crash})`, async () => {
      const { app, steps, recovered } = await interrupted(stacked, ['e2'], crash);
      // an unrelated signal and its withdrawal recompute the same slot again
      await recovered.append(edit(app, 'e3', T + 5, 'third'));
      await recovered.withdraw(app.groupId, ev('e3'));
      await expectOracle(app, [...steps, append(edit(app, 'e3', T + 5, 'third')), withdraw('e3')], make);
      expect(await row(app)).toMatchObject({ content: 'first', edited: true, rev: T });
    });
  }

  it('the withdraw is retried by the next withdraw call too (not only by the startup sweep)', async () => {
    const app = make();
    const steps = stacked(app);
    await runSteps(app, steps);
    const first = openSink(app, {
      dispatch: (input) => app.dispatcher.dispatch(input),
      retract: async () => {
        throw new Error('crash after the mark');
      },
    });
    await expect(first.withdraw(app.groupId, ev('e2'))).rejects.toThrow();
    // The SDK retries the original withdrawal IDs in the new instance.
    const second = openSink(app, app.dispatcher);
    await second.withdraw(app.groupId, ev('e2'));
    await expectOracle(app, [...steps, withdraw('e2')], make);
  });
});
