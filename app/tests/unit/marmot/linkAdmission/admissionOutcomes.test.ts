// @vitest-environment node
/**
 * Admission outcomes (S4): AC-ADM-2 (observed Add), AC-ADM-3 (hide / confirm / restore), AC-ADM-4 (denial),
 * AC-ADM-6 (denial vs membership), AC-ADM-11 (a handover approval never restores) and the badge accounting, over a REAL
 * tombstone store (in-memory port) and an in-memory pending-row store; only the timer is injected.
 */
import { describe, expect, it } from 'vitest';
import { APPROVAL_CONFIRM_TIMEOUT_MS, createAdmissionOutcomes, type AdmissionOutcomesDeps } from '@/src/lib/marmot/linkAdmission/admissionOutcomes';
import type { AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { createMemoryTombstoneStore } from './helpers/memoryTombstonePort';
import { createJoinRequestApproval } from '@/src/lib/marmot/joinRequestApproval';
import type { InviteGroup } from '@/src/lib/marmot/invitations';

const G = 'group-1';
const NONCE = 'nonce-1';
const R1 = '11'.repeat(32);
const R2 = '22'.repeat(32);
const NOW = 1_700_000_000_000;
const row = (requester: string, over: Partial<PendingJoinRequest> = {}): PendingJoinRequest => ({ pubkeyHex: requester, nonce: NONCE, groupId: G, receivedAt: NOW, nickname: `nick-${requester.slice(0, 2)}`, eventId: `evt-${requester.slice(0, 2)}`, ...over });

function world(over: Partial<AdmissionOutcomesDeps> = {}) {
  const tombstones = createMemoryTombstoneStore(() => NOW);
  const rows: PendingJoinRequest[] = [];
  const members = new Set<string>();
  const sent: Array<{ groupId: string; message: AdminMessage }> = [];
  const seeded: string[] = [];
  const changes: string[] = [];
  const errors: unknown[] = [];
  const order: string[] = [];
  let badge = 0;
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const outcomes = createAdmissionOutcomes({
    runExclusive: (_g, fn) => fn(),
    tombstones: {
      add: async (t) => { order.push(`tombstone:${t.kind}`); return tombstones.add(t); },
      isApproved: (g, n, r) => tombstones.isApproved(g, n, r),
      removeApproval: (g, n, r) => tombstones.removeApproval(g, n, r),
    },
    requests: {
      loadAll: async () => [...rows],
      remove: async (id) => { order.push('remove-row'); rows.splice(0, rows.length, ...rows.filter((r) => r.eventId !== id)); },
    },
    linkOf: async () => ({ expiresAt: NOW + 3_600_000 }),
    badge: { increment: () => void badge++, decrement: () => void (badge = Math.max(0, badge - 1)) },
    isMember: (_g, pk) => members.has(pk),
    seedProvisionalProfile: async (r) => void seeded.push(r.pubkeyHex),
    onRowsChanged: (g) => void changes.push(g),
    send: async (groupId, message) => void sent.push({ groupId, message }),
    allowed: () => true,
    now: () => NOW,
    timers: { setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; }, clearTimeout: (h) => { (h as { cleared: boolean }).cleared = true; } },
    onError: (e) => void errors.push(e),
    ...over,
  });
  /** A row that rang: stored, and the badge counted it. */
  const ring = (r: PendingJoinRequest) => { rows.push(r); badge++; };
  const fire = async () => { for (const t of timers.filter((x) => !x.cleared)) { t.cleared = true; t.fn(); } await outcomes.settled(); };
  return { outcomes, tombstones, rows, members, sent, seeded, changes, errors, order, timers, ring, fire, badge: () => badge };
}

describe('AC-ADM-2: an observed Add clears the row on every admin without any admin-channel message', () => {
  it('removes the row, decrements the badge once, records the approval tombstone, seeds the name-only profile, sends nothing', async () => {
    const w = world();
    w.ring(row(R1));
    w.ring(row(R2));
    w.members.add(R1);
    await w.outcomes.onMembersChanged({ groupId: G, previous: [], current: [R1] });
    expect(w.rows.map((r) => r.pubkeyHex)).toEqual([R2]);
    expect(w.badge()).toBe(1);
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    expect(await w.tombstones.isApproved(G, NONCE, R2)).toBe(false);
    expect(w.seeded).toEqual([R1]);
    expect(w.sent).toEqual([]);
    // Tombstone BEFORE the row is consumed (N-S11).
    expect(w.order.indexOf('tombstone:approved')).toBeLessThan(w.order.indexOf('remove-row'));
  });

  it('is idempotent: the same roster again changes nothing, and a first sync (no previous list) cleans up too', async () => {
    const w = world();
    w.ring(row(R1));
    w.members.add(R1);
    await w.outcomes.onMembersChanged({ groupId: G, previous: undefined, current: [R1] });
    await w.outcomes.onMembersChanged({ groupId: G, previous: [R1], current: [R1] });
    expect(w.badge()).toBe(0);
    expect(w.seeded).toEqual([R1]);
  });

  it('cancels the confirmation timer of that requester: the later timeout restores nothing', async () => {
    const w = world();
    w.ring(row(R1));
    await w.tombstones.add({ kind: 'approved', groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 1000 });
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome: 'added' });
    expect(w.timers).toHaveLength(1);
    w.members.add(R1);
    await w.outcomes.onMembersChanged({ groupId: G, previous: [], current: [R1] });
    expect(w.timers[0].cleared).toBe(true);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    expect(w.rows).toEqual([]);
  });
});

describe('AC-ADM-3: hide on a received approval, restore when the Add never arrives', () => {
  const approve = async (w: ReturnType<typeof world>, origin: 'resolved' | 'handover' = 'resolved') => {
    await w.tombstones.add({ kind: 'approved', groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 1000 });
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin, outcome: 'added' });
  };

  it('hides the row (kept in storage, badge down, visible list without it) and arms the timer at APPROVAL_CONFIRM_TIMEOUT_MS', async () => {
    const w = world();
    w.ring(row(R1));
    await approve(w);
    expect(w.rows).toHaveLength(1);
    expect(w.badge()).toBe(0);
    expect(await w.outcomes.filterVisible(w.rows)).toEqual([]);
    expect(w.timers.map((t) => t.ms)).toEqual([APPROVAL_CONFIRM_TIMEOUT_MS]);
    expect(APPROVAL_CONFIRM_TIMEOUT_MS).toBe(10 * 60 * 1000);
  });

  it('approved received, Add never arrives: the tombstone is dropped, the row is visible again and the badge is back', async () => {
    const w = world();
    w.ring(row(R1));
    await approve(w);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(false);
    expect((await w.outcomes.filterVisible(w.rows)).map((r) => r.pubkeyHex)).toEqual([R1]);
    expect(w.badge()).toBe(1);
    expect(w.changes).toContain(G);
  });

  it('the Add arrived before the timeout: nothing is restored', async () => {
    const w = world();
    w.ring(row(R1));
    await approve(w);
    w.members.add(R1); // the roster has it, but the observed-Add hook did not run: the timer itself must not restore
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    expect(w.badge()).toBe(0);
  });

  it('a row that arrives AFTER the approval (stored hidden, never rang) is restored by the same timer and then rings once', async () => {
    const w = world();
    await approve(w); // no row yet: timer armed anyway
    const late = row(R1);
    w.rows.push(late);
    w.outcomes.noteStoredHidden(late);
    expect(w.badge()).toBe(0);
    await w.fire();
    expect(w.badge()).toBe(1);
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(false);
  });

  it('a handover-carried approval hides for good: no timer, so AC-ADM-11 holds for a requester who was removed later', async () => {
    const w = world();
    w.ring(row(R1));
    await approve(w, 'handover');
    expect(w.timers).toEqual([]);
    expect(w.badge()).toBe(0);
  });

  it('a repeated approval (merged / unchanged) hides nothing twice and re-arms the timer from the new ingest', async () => {
    const w = world();
    w.ring(row(R1));
    await approve(w);
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome: 'unchanged' });
    expect(w.badge()).toBe(0);
    expect(w.timers.filter((t) => !t.cleared)).toHaveLength(1);
  });

  it('an approval for a requester who already is a member consumes the row (the observed-Add outcome) and arms nothing', async () => {
    const w = world();
    w.ring(row(R1));
    w.members.add(R1);
    await approve(w);
    expect(w.rows).toEqual([]);
    expect(w.badge()).toBe(0);
    expect(w.seeded).toEqual([R1]);
    expect(w.timers.filter((t) => !t.cleared)).toEqual([]);
  });

  it('consuming a hidden row (denial after approval) never decrements the badge a second time', async () => {
    const w = world();
    w.ring(row(R1));
    w.ring(row(R2));
    await approve(w);
    expect(w.badge()).toBe(1);
    await w.outcomes.consumeRowLocked(w.rows[0]);
    expect(w.badge()).toBe(1);
  });

  it('after a restart a row hidden by a stored tombstone is not decremented on consume: the session start seeds it as uncounted', async () => {
    const w = world();
    w.rows.push(row(R1));
    await w.tombstones.add({ kind: 'approved', groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 1000 });
    w.ring(row(R2));
    await w.outcomes.seedUncounted();
    await w.outcomes.consumeRequest(w.rows[0]);
    expect(w.badge()).toBe(1);
  });

  it('within a session ONLY the uncounted record decides: a counted row is decremented even when a tombstone matches it, and a hidden row stays uncounted when its tombstone is gone', async () => {
    const w = world();
    // Counted row whose tombstone was stored without a hide (no `added` outcome): the consume must lower the badge.
    w.ring(row(R1));
    await w.tombstones.add({ kind: 'approved', groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 1000 });
    await w.outcomes.consumeRequest(w.rows[0]);
    expect(w.badge()).toBe(0);
    // Hidden (uncounted) row whose tombstone vanished (cap eviction): the consume must not lower the badge a second time.
    w.ring(row(R2));
    w.ring(row('33'.repeat(32) as string));
    await w.outcomes.recordApproval(row(R2));
    expect(w.badge()).toBe(1);
    await w.tombstones.removeApproval(G, NONCE, R2);
    await w.outcomes.consumeRowLocked(w.rows.find((r) => r.pubkeyHex === R2)!);
    expect(w.badge()).toBe(1);
  });

  it('restore re-counts the rows the badge does not count even when the approval tombstone is already gone (evicted by the cap)', async () => {
    const w = world();
    w.ring(row(R1));
    await approve(w);
    expect(w.badge()).toBe(0);
    await w.tombstones.removeApproval(G, NONCE, R1); // evicted before the timer fired
    await w.fire();
    expect(w.badge()).toBe(1);
    expect((await w.outcomes.filterVisible(w.rows)).map((r) => r.pubkeyHex)).toEqual([R1]);
  });
});

describe('AC-ADM-11: restorable or settled', () => {
  const direct = (w: ReturnType<typeof world>, outcome: 'added' | 'merged' = 'added') =>
    w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome });
  const handover = (w: ReturnType<typeof world>, outcome: 'added' | 'merged' = 'added') =>
    w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'handover', outcome });
  const approved = () => ({ kind: 'approved' as const, groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 1000 });

  it('a triple is restorable exactly while a confirmation timer is armed for it', async () => {
    const w = world();
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(false);
    await w.tombstones.add(approved());
    await direct(w);
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(true);
    expect(w.outcomes.isRestorable(G, NONCE, R1.toUpperCase())).toBe(true);
    expect(w.outcomes.isRestorable(G, NONCE, R2)).toBe(false);
    await w.fire();
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(false);
  });

  it('direct approval, THEN handover: the timer is cancelled, the row stays hidden and settled, the tombstone survives every timer', async () => {
    const w = world();
    w.ring(row(R1));
    await w.tombstones.add(approved());
    await direct(w);
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(true);
    await handover(w, 'merged');
    expect(w.timers.every((t) => t.cleared)).toBe(true);
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(false);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    expect(w.rows).toHaveLength(1);
    expect(await w.outcomes.filterVisible(w.rows)).toEqual([]);
    expect(w.badge()).toBe(0);
  });

  it('handover, THEN direct approval: the direct one arms no timer (the triple is handover-confirmed for the session)', async () => {
    const w = world();
    w.ring(row(R1));
    await w.tombstones.add(approved());
    await handover(w);
    await direct(w, 'merged');
    expect(w.timers).toEqual([]);
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(false);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    expect(await w.outcomes.filterVisible(w.rows)).toEqual([]);
    expect(w.badge()).toBe(0);
  });

  it('a timer that is somehow still pending for a handover-confirmed triple restores nothing (the restore re-checks)', async () => {
    const w = world();
    w.ring(row(R1));
    await w.tombstones.add(approved());
    await direct(w);
    const live = w.timers.filter((t) => !t.cleared);
    await handover(w);
    for (const t of live) t.fn(); // a timer the cancel could not stop
    await w.outcomes.settled();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    expect(w.badge()).toBe(0);
  });

  describe('pruneSettled (the onPrune hook)', () => {
    it('a prune queued between the tombstone write and the hide does not delete the counted row', async () => {
      let pruned: Promise<void> | undefined;
      let w!: ReturnType<typeof world>;
      w = world({
        runExclusive: async (_g, fn) => {
          // The hide is about to run: a prune slips in right here, after the tombstone was written.
          if (!pruned) pruned = w.outcomes.pruneSettled();
          await pruned;
          return fn();
        },
      });
      const r = row(R1);
      w.ring(r);
      await w.outcomes.recordApproval(r);
      expect(w.rows).toHaveLength(1);
      expect(w.badge()).toBe(0); // hidden afterwards, exactly once
      await w.outcomes.consumeRequest(r);
      expect(w.rows).toEqual([]);
      expect(w.badge()).toBe(0);
    });

    it('a prune between the hide and the hold of a local approval keeps the row, which is then held under the timer', async () => {
      const w = world();
      const r = row(R1);
      w.ring(r);
      await w.outcomes.recordApproval(r);
      await w.outcomes.pruneSettled();
      expect(w.rows).toHaveLength(1);
      expect(await w.outcomes.holdForAdd(r)).toBe(true);
      expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(true);
      await w.fire();
      expect(w.badge()).toBe(1);
    });

    it('deletes the hidden rows no timer can restore, leaves visible rows and rows under an armed timer, and never touches the badge', async () => {
      const w = world();
      const settled = row(R1);
      const restorable = row(R2);
      const visible = row('33'.repeat(32));
      w.ring(settled); w.ring(restorable); w.ring(visible);
      await w.tombstones.add(approved());
      await w.tombstones.add({ ...approved(), requester: R2 });
      await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'handover', outcome: 'added' });
      await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R2, origin: 'resolved', outcome: 'added' });
      expect(w.badge()).toBe(1);
      await w.outcomes.pruneSettled();
      expect(w.rows.map((r) => r.pubkeyHex).sort()).toEqual([R2, visible.pubkeyHex].sort());
      expect(w.badge()).toBe(1);
      expect(w.changes).toContain(G);
    });

    it('deletes a settled hidden row whose tombstone has already lapsed (the session still knows it is hidden)', async () => {
      const w = world();
      w.ring(row(R1));
      await w.tombstones.add(approved());
      await handover(w);
      await w.tombstones.removeApproval(G, NONCE, R1); // lapsed: isApproved is false from here on
      await w.outcomes.pruneSettled();
      expect(w.rows).toEqual([]);
      expect(w.badge()).toBe(0);
    });

    it('covers rows left hidden by a restart (seeded from the stored tombstones), and keeps a row once its triple is armed again', async () => {
      const w = world();
      w.rows.push(row(R1), row(R2));
      await w.tombstones.add(approved());
      await w.tombstones.add({ ...approved(), requester: R2 });
      await w.outcomes.seedUncounted();
      await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R2, origin: 'resolved', outcome: 'unchanged' });
      await w.outcomes.pruneSettled();
      expect(w.rows.map((r) => r.pubkeyHex)).toEqual([R2]);
    });

    it('a restore whose timer fired stays restorable until it left the lock: a prune queued ahead of it does not delete the row', async () => {
      // A serial per-group lock; once `gate.on`, the first lock request (the restore's) joins the queue only after the
      // second (the prune's) is queued, so the prune runs first with the timer already gone.
      let tail: Promise<unknown> = Promise.resolve();
      const gate = { on: false, calls: 0, open: () => {}, opened: Promise.resolve() };
      const chain = <T,>(fn: () => Promise<T>): Promise<T> => { const run = tail.then(fn, fn); tail = run.catch(() => undefined); return run; };
      const w = world({
        runExclusive: async (_g, fn) => {
          if (!gate.on) return chain(fn);
          const call = ++gate.calls;
          if (call === 1) await gate.opened;
          const run = chain(fn);
          if (call === 2) gate.open();
          return run;
        },
      });
      w.ring(row(R1));
      await w.tombstones.add(approved());
      await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome: 'added' });
      expect(w.badge()).toBe(0);
      gate.opened = new Promise<void>((resolve) => { gate.open = resolve; });
      gate.on = true;
      const t = w.timers.find((x) => !x.cleared)!;
      t.cleared = true;
      t.fn(); // the timer fires: the restore is under way, its lock request still pending
      expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(true);
      await w.outcomes.pruneSettled();
      gate.open(); // a prune that found nothing to do queued nothing: let the restore join the lock now
      await w.outcomes.settled();
      expect(w.rows.map((r) => r.pubkeyHex)).toEqual([R1]);
      expect((await w.outcomes.filterVisible(w.rows)).map((r) => r.pubkeyHex)).toEqual([R1]);
      expect(w.badge()).toBe(1);
      expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(false);
    });

    it('a disposed session deletes nothing', async () => {
      const w = world({ allowed: () => false });
      w.rows.push(row(R1));
      await w.tombstones.add(approved());
      await w.outcomes.pruneSettled();
      expect(w.rows).toHaveLength(1);
    });
  });
});

describe('AC-ADM-3 approver recovery: the approver is held like a receiver until the Add is observed', () => {
  /** The REAL approval over a fake group whose own state holds the requester's leaf only when `landed`. */
  function approver(w: ReturnType<typeof world>, landed: () => boolean) {
    const jobs: Array<() => Promise<void>> = [];
    const group = { id: G, leaves: (pk: string) => (landed() && pk === R1 ? ['leaf'] : []) } as unknown as InviteGroup;
    const approval = createJoinRequestApproval({
      inviter: { inviteByPubkey: (async () => ({ outcome: { status: 'delivered' } })) as never },
      getGroup: async () => group,
      enqueue: (job) => void jobs.push(job),
      recordApproval: (r) => w.outcomes.recordApproval(r),
      holdForAdd: (r) => w.outcomes.holdForAdd(r),
      consumeRequest: (r) => w.outcomes.consumeRequest(r),
      announceApproved: (r) => w.outcomes.announceApproved(r),
      onApproved: () => undefined,
      now: () => NOW,
      onError: (e) => void w.errors.push(e),
    });
    return async (r: PendingJoinRequest) => { const p = approval.approve(r); while (jobs.length) await jobs.shift()!(); return p; };
  }

  it('invited but the requester holds no leaf: the row stays (hidden, uncounted, nothing announced) and after the timeout it is visible again', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    expect(await approver(w, () => false)(r)).toMatchObject({ ok: true, kind: 'invited' });
    expect(w.rows).toHaveLength(1);
    expect(w.badge()).toBe(0);
    expect(await w.outcomes.filterVisible(w.rows)).toEqual([]);
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(true);
    expect(w.sent).toEqual([]);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(false);
    expect((await w.outcomes.filterVisible(w.rows)).map((x) => x.pubkeyHex)).toEqual([R1]);
    expect(w.badge()).toBe(1);
  });

  it('the Add observed before the timeout consumes the held row for good and the timer restores nothing', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    await approver(w, () => false)(r);
    w.members.add(R1);
    await w.outcomes.onMembersChanged({ groupId: G, previous: [], current: [R1] });
    expect(w.rows).toEqual([]);
    expect(w.badge()).toBe(0);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    expect(w.badge()).toBe(0);
  });

  it('the Add landed in the approver\'s own state: consumed at once, announced, no timer', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    await approver(w, () => true)(r);
    expect(w.rows).toEqual([]);
    expect(w.timers).toEqual([]);
    expect(w.sent).toHaveLength(1);
  });

  it('an Add accepted locally and then lost (own-change-lost / branch switch): the consumed approval gets the timer, and a re-request shows after the timeout', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    await approver(w, () => true)(r);
    expect(w.rows).toEqual([]);
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
    w.outcomes.onAddAtRisk(G);
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(true);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(false);
    expect(w.badge()).toBe(0);
  });

  it('onAddAtRisk leaves members, other groups and handover-confirmed approvals alone, and does not restart a timer that is already running', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    await approver(w, () => true)(r);
    w.outcomes.onAddAtRisk('other-group');
    expect(w.timers).toEqual([]);
    const v = world();
    v.ring(r);
    await approver(v, () => true)(r);
    await v.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'handover', outcome: 'merged' });
    v.outcomes.onAddAtRisk(G);
    expect(v.timers).toEqual([]);
    const x = world();
    x.ring(r);
    await approver(x, () => false)(r);
    x.outcomes.onAddAtRisk(G);
    expect(x.timers).toHaveLength(1);
  });

  it('onAddAtRisk arms the timer although isMember reads true at notification time: the Add is lost, the approval is dropped and a re-request shows', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    await approver(w, () => true)(r);
    w.members.add(R1); // still reads as a member when the notification arrives
    w.outcomes.onAddAtRisk(G);
    expect(w.timers.filter((t) => !t.cleared)).toHaveLength(1);
    expect(w.outcomes.isRestorable(G, NONCE, R1)).toBe(true);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false);
    w.members.delete(R1); // the Add never survived
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(false);
    const again = row(R1, { eventId: 'evt-again' });
    w.ring(again);
    expect((await w.outcomes.filterVisible(w.rows)).map((x) => x.eventId)).toEqual(['evt-again']);
  });

  it('a member at restore time keeps the approval: restore skips members', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    await approver(w, () => true)(r);
    w.members.add(R1);
    w.outcomes.onAddAtRisk(G);
    await w.fire();
    expect(await w.tombstones.isApproved(G, NONCE, R1)).toBe(true);
  });
});

describe('isSettledApproval (seam for the S5 handover builder, N-S4)', () => {
  const approvedT = () => ({ kind: 'approved' as const, groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 1000 });

  it('is false for a triple with no evidence in this session (a stale tombstone after a restart), false while a timer is armed, and true only once the requester holds a leaf', async () => {
    const w = world();
    // no evidence: a tombstone left over from before a restart whose Add may have been lost is NOT vouched for
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false);
    await w.tombstones.add(approvedT());
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome: 'added' });
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1.toUpperCase())).toBe(false);
    await w.fire();
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false);
    w.members.add(R1);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(true);
  });

  it('is true for an approval that itself arrived by handover (the sender vouched), with no member evidence needed', async () => {
    const w = world();
    await w.tombstones.add(approvedT());
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'handover', outcome: 'added' });
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(true);
    // another triple stays unvouched
    expect(w.outcomes.isSettledApproval(G, NONCE, R2)).toBe(false);
  });

  it('is false while the timer is restoring (the restore has not left the lock)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const w = world({ runExclusive: async (_g, fn) => { await gate; return fn(); } });
    await w.tombstones.add(approvedT());
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome: 'merged' });
    w.timers[0].cleared = true;
    w.timers[0].fn();
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false);
    release();
    await w.outcomes.settled();
    w.members.add(R1);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(true);
  });

  it('is false for a local approval of a non-member (waiting for its Add) and true once the requester is a member', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    await w.outcomes.recordApproval(r);
    await w.outcomes.consumeRequest(r);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false);
    w.members.add(R1);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(true);
  });

  it('is false from recordApproval until the hold or the consume has finished', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    w.members.add(R1);
    const recording = w.outcomes.recordApproval(r);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false);
    await recording;
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(false); // consume still to come
    await w.outcomes.consumeRequest(r);
    expect(w.outcomes.isSettledApproval(G, NONCE, R1)).toBe(true);
  });
});

describe('stale rows and rows on a second link', () => {
  it('an inbound denial and a local deny of the same row decrement the badge exactly once', async () => {
    const w = world();
    const stale = row(R1);
    w.ring(stale);
    w.ring(row(R2));
    // The inbound request-resolved denied consumes the row first; the UI still holds the stale copy and denies it too.
    await w.outcomes.consumeRequest(stale);
    expect(w.badge()).toBe(1);
    await w.outcomes.denyRequest(stale);
    expect(w.badge()).toBe(1);
    expect(w.rows.map((r) => r.pubkeyHex)).toEqual([R2]);
  });

  it('AC-ADM-5: R approved via L1 (Add pending), then requests via L2: the L2 row is counted; the Add removes both rows and the badge is consistent', async () => {
    const w = world();
    w.ring(row(R1));
    w.ring(row(R2));
    await w.outcomes.recordApproval(w.rows[0]);
    expect(w.badge()).toBe(1);
    // The L2 request, as the core stores it: a visible row, rung.
    w.ring(row(R1, { nonce: 'nonce-2', eventId: 'evt-11-l2' }));
    expect(w.badge()).toBe(2);
    expect(await w.outcomes.filterVisible(w.rows)).toHaveLength(2);
    w.members.add(R1);
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome: 'added' });
    expect(w.rows.map((r) => r.pubkeyHex)).toEqual([R2]);
    expect(w.badge()).toBe(1);
  });

  it('the membership roster change also clears the rows of every link', async () => {
    const w = world();
    w.ring(row(R1));
    await w.outcomes.recordApproval(w.rows[0]);
    w.ring(row(R1, { nonce: 'nonce-2', eventId: 'evt-11-l2' }));
    w.members.add(R1);
    await w.outcomes.onMembersChanged({ groupId: G, previous: [], current: [R1] });
    expect(w.rows).toEqual([]);
    expect(w.badge()).toBe(0);
  });
});

describe('AC-ADM-4 / local approve: tombstone first, then consume; the requester is told nothing', () => {
  it('deny: denial tombstone BEFORE the row is removed, badge down, request-resolved denied sent to the admins only', async () => {
    const w = world();
    w.ring(row(R1));
    await w.outcomes.denyRequest(row(R1));
    expect(w.order.indexOf('tombstone:denied')).toBeLessThan(w.order.indexOf('remove-row'));
    expect(w.rows).toEqual([]);
    expect(w.badge()).toBe(0);
    expect(await w.tombstones.isDenied(G, NONCE, R1)).toBe(true);
    expect(w.sent).toEqual([{ groupId: G, message: { type: 'request-resolved', groupId: G, nonce: NONCE, requester: R1, outcome: 'denied' } }]);
  });

  it('deny still removes the row when the tombstone is not stored (accepted cap degradation) and a send failure is only reported', async () => {
    const w = world({ send: async () => { throw new Error('offline'); } });
    w.ring(row(R1));
    await w.outcomes.denyRequest(row(R1));
    expect(w.rows).toEqual([]);
    expect(w.errors).toHaveLength(1);
  });

  it('local approve: the tombstone and the hide come first, the consume then does not decrement again, the announce is the approved message', async () => {
    const w = world();
    const r = row(R1);
    w.ring(r);
    w.ring(row(R2));
    await w.outcomes.recordApproval(r);
    expect(w.badge()).toBe(1);
    await w.outcomes.consumeRequest(r);
    expect(w.badge()).toBe(1);
    expect(w.order.indexOf('tombstone:approved')).toBeLessThan(w.order.indexOf('remove-row'));
    await w.outcomes.announceApproved(r);
    expect(w.sent).toEqual([{ groupId: G, message: { type: 'request-resolved', groupId: G, nonce: NONCE, requester: R1, outcome: 'approved' } }]);
  });

  it('every port failure is reported, never thrown, on the announce', async () => {
    const w = world({ send: async () => { throw new Error('offline'); } });
    await w.outcomes.announceApproved(row(R1));
    expect(w.errors).toHaveLength(1);
  });
});

describe('filterVisible: the tombstone hides a row the session has not recorded as uncounted yet (startup race)', () => {
  it('while `seedUncounted` is still reading the rows an approved row is already hidden, a row without an approval is visible; after the seed the same', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const stored = [row(R1), row(R2)];
    const w = world({ requests: { loadAll: async () => { await gate; return [...stored]; }, remove: async () => {} } });
    await w.tombstones.add({ kind: 'approved', groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 3_600_000 });
    const seeding = w.outcomes.seedUncounted();
    // `uncounted` is still empty here: only the tombstone can hide R1's row.
    expect((await w.outcomes.filterVisible(stored)).map((r) => r.pubkeyHex)).toEqual([R2]);
    release();
    await seeding;
    expect((await w.outcomes.filterVisible(stored)).map((r) => r.pubkeyHex)).toEqual([R2]);
  });
});

describe('lifecycle', () => {
  it('dispose clears the armed timers; a disposed or not-allowed session writes nothing', async () => {
    const w = world();
    w.ring(row(R1));
    await w.tombstones.add({ kind: 'approved', groupId: G, nonce: NONCE, requester: R1, expiresAt: NOW + 1000 });
    await w.outcomes.onApprovalRecorded({ groupId: G, nonce: NONCE, requester: R1, origin: 'resolved', outcome: 'added' });
    w.outcomes.dispose();
    expect(w.timers.every((t) => t.cleared)).toBe(true);
    w.members.add(R1);
    await w.outcomes.onMembersChanged({ groupId: G, previous: [], current: [R1] });
    expect(w.rows).toHaveLength(1);
  });

  it('rejects an incomplete dependency set at construction', () => {
    expect(() => createAdmissionOutcomes({} as never)).toThrow(TypeError);
  });
});
