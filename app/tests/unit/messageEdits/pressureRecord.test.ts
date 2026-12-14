/**
 * The pressure record (docs/behavior/message-editing-and-deletion.md §6) "rolls forward at
 * capacity" on every append path: ordinary group traffic that fills it must not discard the
 * recovery evidence for entries still pending.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { get, set } from 'idb-keyval';
import {
  PENDING_SIGNAL_CAP, PENDING_SIGNAL_TTL_MS, PRESSURE_EVENT_CAP, PRESSURE_KEY, pressureAfterOffer, recordDirect, recordRelease, replayPressure,
  type PendingSignal,
} from '@/src/lib/messageEdits/pendingQueue';

const CAP = PRESSURE_EVENT_CAP;
const GROUP = 'group-a';
const AUTHOR = 'a'.repeat(64);
const NOW = Date.now();

function edit(targetId: string, rumorId = `r-${targetId}`, receivedAt = NOW): PendingSignal {
  return { kind: 'edit', threadKey: GROUP, targetId, rev: 1, rumorId, authorPubkeyHex: AUTHOR, receivedAt, content: 'x', createdAtSeconds: 1 };
}
type Rec = { events: any[]; expiresAt: number };
const load = () => get<Rec | null>(PRESSURE_KEY);
const pendingIds = (r: Rec) => replayPressure(r.events).pending.map((e) => e.targetId).sort();

/** A record holding one pending edit (`held`) and filled to the cap with ordinary group releases. */
async function fullRecord(): Promise<void> {
  const events: any[] = [{ kind: 'offer', entry: edit('held', 'r-held', NOW - 1000) }];
  for (let i = 0; events.length < CAP; i++) events.push({ kind: 'release', threadKey: GROUP, targetId: `m${i}`, carrierEventId: `c${i}` });
  await set(PRESSURE_KEY, { events, expiresAt: NOW - 1000 + PENDING_SIGNAL_TTL_MS });
}

describe('pressure record at capacity', () => {
  beforeEach(async () => { await set(PRESSURE_KEY, null); });

  it('keeps the still-pending evidence when a group release arrives at the cap', async () => {
    await fullRecord();
    await recordRelease({ kind: 'release', threadKey: GROUP, targetId: 'fresh', carrierEventId: 'cf' });
    const record = await load();
    expect(record).not.toBeNull();
    expect(pendingIds(record!)).toEqual(['held']);
    expect(record!.events.length).toBeLessThanOrEqual(CAP);
    expect(record!.events.at(-1)).toMatchObject({ kind: 'release', targetId: 'fresh' });
    // never extends the evidence beyond the 24 h deadline of the entries it carries
    expect(record!.expiresAt).toBe(NOW - 1000 + PENDING_SIGNAL_TTL_MS);
    // headroom: the next appends must not roll (and replay) again
    expect(record!.events.length).toBeLessThanOrEqual(PENDING_SIGNAL_CAP + 2);
  });

  it('keeps the evidence when a non-colliding offer arrives at the cap', async () => {
    await fullRecord();
    const next = await pressureAfterOffer([edit('held', 'r-held', NOW - 1000)], edit('other', 'r-other'), false);
    expect(next).toBeTruthy();
    expect(pendingIds(next!)).toEqual(['held', 'other']);
    expect(next!.events.length).toBeLessThan(CAP);
  });

  it('carries the release of a direct event\'s slot even when it is the oldest', async () => {
    const events: any[] = [{ kind: 'offer', entry: edit('held', 'r-held', NOW - 1000) }, { kind: 'release', threadKey: GROUP, targetId: 'm0' }];
    for (let i = 1; events.length < CAP; i++) events.push({ kind: 'release', threadKey: GROUP, targetId: `m${i}` });
    await set(PRESSURE_KEY, { events, expiresAt: NOW - 1000 + PENDING_SIGNAL_TTL_MS });
    await recordDirect(edit('m0', 'r-direct'), ['m0']);
    const replay = replayPressure((await load())!.events);
    expect(replay.pending.map((e) => e.targetId)).toEqual(['held']);
    expect(replay.released.map((e) => e.rumorId)).toEqual(['r-direct']);
  });

  it('survives sustained ordinary traffic, then still reports the pending entry', async () => {
    await fullRecord();
    for (let i = 0; i < 2 * CAP; i++) await recordRelease({ kind: 'release', threadKey: GROUP, targetId: `t${i}`, carrierEventId: `ct${i}` });
    const record = await load();
    expect(pendingIds(record!)).toEqual(['held']);
    expect(record!.events.length).toBeLessThanOrEqual(CAP);
  });

  it('keeps a recent release of a slot so a direct event at the cap is still a released contribution', async () => {
    const events: any[] = [{ kind: 'offer', entry: edit('held', 'r-held', NOW - 1000) }];
    for (let i = 0; events.length < CAP - 1; i++) events.push({ kind: 'release', threadKey: GROUP, targetId: `m${i}` });
    events.push({ kind: 'release', threadKey: GROUP, targetId: 'base' });
    await set(PRESSURE_KEY, { events, expiresAt: NOW - 1000 + PENDING_SIGNAL_TTL_MS });
    await recordDirect(edit('base', 'r-direct'), ['base']);
    const record = await load();
    expect(record).not.toBeNull();
    const replay = replayPressure(record!.events);
    expect(replay.pending.map((e) => e.targetId)).toEqual(['held']);
    expect(replay.released.map((e) => e.rumorId)).toEqual(['r-direct']);
  });

  it('drops the record when nothing pending remains to recover', async () => {
    const events: any[] = [];
    for (let i = 0; events.length < CAP; i++) events.push({ kind: 'release', threadKey: GROUP, targetId: `m${i}` });
    await set(PRESSURE_KEY, { events, expiresAt: NOW + 1000 });
    await recordRelease({ kind: 'release', threadKey: GROUP, targetId: 'fresh', carrierEventId: 'cf' });
    expect(await load()).toBeNull();
  });
});
