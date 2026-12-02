// @vitest-environment node
/**
 * Admission outcomes (S4), the inbound hide-vs-prune race: S10's inbound path writes an approval tombstone and THEN calls
 * `onApprovalRecorded`, which hides the row (badge down) under the group lock. A prune that gets the lock in between must
 * leave the still-counted row alone: only the session's own `uncounted` record may mark a row hidden, never the bare
 * tombstone (which says "hidden" before the hide ran, and would delete a row the badge still counts).
 */
import { expect, it } from 'vitest';
import { createAdmissionOutcomes } from '@/src/lib/marmot/linkAdmission/admissionOutcomes';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { createMemoryTombstoneStore } from './helpers/memoryTombstonePort';

const NOW = 1_700_000_000_000;
const G = 'group-1';
const N = 'nonce-1';
const R = '11'.repeat(32);

it('inbound approval: a prune that takes the group lock ahead of the hide keeps the counted row, and the hide then lowers the badge', async () => {
  const tombstones = createMemoryTombstoneStore(() => NOW);
  const rows: PendingJoinRequest[] = [{ pubkeyHex: R, nonce: N, groupId: G, receivedAt: NOW, eventId: 'e1' }];
  let badge = 1;
  let pruned: Promise<void> | undefined;
  // eslint-disable-next-line prefer-const -- referenced by the lock below before the assignment completes
  let outcomes: ReturnType<typeof createAdmissionOutcomes>;
  outcomes = createAdmissionOutcomes({
    // The first lock holder is the prune: it runs to completion BEFORE the hide the inbound path asked for.
    runExclusive: async (_groupId, fn) => {
      if (!pruned) pruned = outcomes.pruneSettled();
      await pruned;
      return fn();
    },
    tombstones: { add: (t) => tombstones.add(t), isApproved: (g, n, r) => tombstones.isApproved(g, n, r), removeApproval: (g, n, r) => tombstones.removeApproval(g, n, r) },
    requests: { loadAll: async () => [...rows], remove: async (id) => void rows.splice(0, rows.length, ...rows.filter((r) => r.eventId !== id)) },
    linkOf: async () => ({ expiresAt: NOW + 3_600_000 }),
    badge: { increment: () => void badge++, decrement: () => void (badge = Math.max(0, badge - 1)) },
    isMember: () => false, seedProvisionalProfile: async () => {}, onRowsChanged: () => {}, send: async () => {},
    allowed: () => true, now: () => NOW,
    timers: { setTimeout: () => ({}), clearTimeout: () => {} }, onError: () => {},
  });
  // S10's inbound path: the tombstone is written first, then onApprovalRecorded hides the row.
  await tombstones.add({ kind: 'approved', groupId: G, nonce: N, requester: R, expiresAt: NOW + 3_600_000 });
  await outcomes.onApprovalRecorded({ groupId: G, nonce: N, requester: R, origin: 'resolved', outcome: 'added' });
  await pruned;
  expect(rows).toHaveLength(1);
  expect(badge).toBe(0);
});
