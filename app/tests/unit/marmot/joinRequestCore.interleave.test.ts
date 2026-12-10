// @vitest-environment node
/**
 * Badge consistency when a denial races an arrival, through the real session composition (S11 Stage-2; AC-ADM-4/5,
 * AC-RECV-7). The interleaving is made deterministic by gating the arrival's post-write tombstone re-check: the row is
 * saved but its bell has not rung when the admin-channel `request-resolved denied` for the same triple is delivered.
 * Without the shared per-group lock the denial's consume deletes the not-yet-rung row and decrements the badge of the
 * OTHER pending request (net -1).
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveInviteLink, buildNewInviteLink, clearAllInviteLinks } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, loadAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { clearJoinRequestGroup, useUnreadCounts } from '@/src/lib/unreadStore';
import { setup, A, B, GROUP } from './linkAdmission/helpers/sessionHarness';

vi.mock('react', () => ({ useSyncExternalStore: (_s: unknown, g: () => unknown) => g() }));
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k), clear: () => memory.clear() },
  writable: true,
});

let NONCE = '';
let runs = 0;
const R1 = '11'.repeat(32);
const R2 = '22'.repeat(32);
const LINK_PUBKEY = '12'.repeat(32);
const badge = () => useUnreadCounts().joinRequests[GROUP] ?? 0;
const denied = () => ({ type: 'request-resolved', groupId: GROUP, nonce: NONCE, requester: R2, outcome: 'denied' }) as const;
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a denial racing an arrival never undercounts the badge', () => {
  beforeEach(async () => {
    memory.clear();
    // The tombstone store outlives a test: every test uses its own nonce.
    NONCE = (++runs).toString(16).padStart(32, '0');
    clearJoinRequestGroup(GROUP);
    await clearAllPendingJoinRequests();
    await clearAllInviteLinks();
    await saveInviteLink(buildNewInviteLink({ groupId: GROUP, nonce: NONCE, createdAt: Date.now() }));
  });

  it('denial delivered between the arrival\'s save and its bell: one row, badge 1, no net -1', async () => {
    const t = setup({ own: A });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    const { acceptViaLinkKey } = t.session.joinRequestAcceptance;
    expect(await acceptViaLinkKey({ eventId: 'e1', requester: R1, nonce: NONCE }, LINK_PUBKEY)).toMatchObject({ outcome: 'accepted' });
    expect(badge()).toBe(1);

    // Gate the SECOND tombstone lookup of R2 (the post-write re-check): the row of R2 is saved, its bell has not rung.
    const store = t.session.tombstoneStore;
    const realHas = store.has.bind(store);
    let r2Calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const atRecheck = new Promise<void>((resolve) => { reached = resolve; });
    store.has = async (groupId, nonce, requester) => {
      if (requester === R2 && ++r2Calls === 2) { reached(); await gate; }
      return realHas(groupId, nonce, requester);
    };

    const arrival = acceptViaLinkKey({ eventId: 'e2', requester: R2, nonce: NONCE }, LINK_PUBKEY);
    await atRecheck;
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.eventId).sort()).toEqual(['e1', 'e2']);

    // The admin-channel denial lands now: its tombstone is written, then its consume must wait for the arrival.
    const resolution = t.deliver(B, denied(), 'resolve-1');
    await tick();
    expect(await t.session.tombstoneStore.isDenied(GROUP, NONCE, R2)).toBe(true);
    expect(badge()).toBe(1);
    release();

    expect(await arrival).toEqual({ outcome: 'rejected', reason: 'tombstoned' });
    await resolution;
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.eventId)).toEqual(['e1']);
    expect(badge()).toBe(1);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('control: a denial after the bell consumes the rung row and the badge falls by exactly one', async () => {
    const t = setup({ own: A });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    const { acceptViaLinkKey } = t.session.joinRequestAcceptance;
    await acceptViaLinkKey({ eventId: 'e1', requester: R1, nonce: NONCE }, LINK_PUBKEY);
    await acceptViaLinkKey({ eventId: 'e2', requester: R2, nonce: NONCE }, LINK_PUBKEY);
    expect(badge()).toBe(2);
    await t.deliver(B, denied(), 'resolve-2');
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.eventId)).toEqual(['e1']);
    expect(badge()).toBe(1);
    await t.session.dispose();
    t.jobs.dispose();
  });
});
