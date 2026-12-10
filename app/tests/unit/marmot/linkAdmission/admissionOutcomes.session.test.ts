// @vitest-environment node
/**
 * S4 in the REAL per-account session (`createGroupSessionMembership` over fake-indexeddb; only the library client and the
 * relay transport are doubled): the hide filter and badge, the observed Add (AC-ADM-2), the approval confirmation and its
 * restore (AC-ADM-3, VQ-S3-017 in both arrival orders), denial and re-request suppression (AC-ADM-4/5/6), deletion
 * (AC-ADM-7, AC-ADM-10), a handover approval that never restores (AC-ADM-11). The sent admin messages are read off the
 * real v1 transport's gift wraps.
 */
import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, set } from 'idb-keyval';

vi.mock('react', () => ({ useSyncExternalStore: (_s: unknown, g: () => unknown) => g() }));
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k), clear: () => memory.clear() },
  writable: true,
});

const { clearAllInviteLinks, getInviteLink, insertLinkRecordIfAbsent, saveInviteLink, DAY_MS } = await import('@/src/lib/marmot/inviteLinkStorage');
const { clearAllPendingJoinRequests, loadAllPendingJoinRequests } = await import('@/src/lib/marmot/joinRequestStorage');
const { MAX_PENDING_JOIN_REQUESTS_PER_GROUP } = await import('@/src/lib/marmot/joinRequestHandler');
const { deleteGroup, loadMemberProfiles } = await import('@/src/lib/marmot/groupStorage');
const { clearLinkAdmissionStateForGroup } = await import('@/src/lib/marmot/linkAdmission/admissionStateWipe');
const { useUnreadCounts } = await import('@/src/lib/unreadStore');
const { APPROVAL_CONFIRM_TIMEOUT_MS } = await import('@/src/lib/marmot/linkAdmission/admissionOutcomes');
const { initJoinRequestCounts } = await import('@/src/lib/unreadStore');
const { A, B, GROUP, setup } = await import('./helpers/sessionHarness');
const { buildCoAdminLink } = await import('./helpers/coAdminLink');

const R1 = '11'.repeat(32);
const R2 = '22'.repeat(32);
const LINK_PUBKEY = '12'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const badge = () => useUnreadCounts().joinRequests[GROUP] ?? 0;
const accept = (t: ReturnType<typeof setup>, id: string, requester: string, n = 1) =>
  t.session.joinRequestAcceptance.acceptViaLinkKey({ eventId: id, requester, nonce: nonce(n) }, LINK_PUBKEY);
const visible = async (t: ReturnType<typeof setup>) => (await t.session.visiblePendingRequests(GROUP)).map((r) => r.pubkeyHex);
const resolved = (outcome: 'approved' | 'denied', requester: string, n = 1) => ({ type: 'request-resolved' as const, groupId: GROUP, nonce: nonce(n), requester, outcome });
const sentMessages = (t: ReturnType<typeof setup>) => t.wraps.map((w) => ({ to: w.to, message: JSON.parse(w.rumor.content) as { type: string; outcome?: string; requester?: string } }));

function manualTimers() {
  const list: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  return {
    list,
    timers: { setTimeout: (fn: () => void, ms: number) => { const t = { fn, ms, cleared: false }; list.push(t); return t; }, clearTimeout: (h: unknown) => { (h as { cleared: boolean }).cleared = true; } },
    fireAll: () => { for (const t of list.filter((x) => !x.cleared)) { t.cleared = true; t.fn(); } },
  };
}

async function admin(over: Parameters<typeof setup>[0] = {}) {
  const clock = manualTimers();
  const t = setup({ ...over, confirmation: { timers: clock.timers } });
  await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: B }));
  await t.session.syncOverlay(t.group as never);
  await t.jobs.idle();
  return { ...t, clock };
}
const finish = async (t: ReturnType<typeof setup>) => { await t.session.dispose(); t.jobs.dispose(); };

beforeAll(() => { memory.clear(); });
beforeEach(async () => {
  for (const account of [A, B]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  memory.clear();
  const { markJoinRequestsRead } = await import('@/src/lib/unreadStore');
  markJoinRequestsRead(GROUP);
});

it('keeps the same request independently visible to two local admins until their shared decision arrives', async () => {
  const a = setup({ own: A });
  const b = setup({ own: B });
  const link = buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: A });
  await insertLinkRecordIfAbsent(link, undefined, A);
  await insertLinkRecordIfAbsent(link, undefined, B);
  try {
    await a.session.syncOverlay(a.group as never);
    await b.session.syncOverlay(b.group as never);
    await a.jobs.idle();
    await b.jobs.idle();
    expect(await accept(a, 'shared-request', R1)).toMatchObject({ outcome: 'accepted' });
    expect(await accept(b, 'shared-request', R1)).toMatchObject({ outcome: 'accepted' });
    const [request] = await b.session.visiblePendingRequests(GROUP);
    expect(await visible(a)).toEqual([R1]);
    expect(await visible(b)).toEqual([R1]);

    await b.session.denyJoinRequest(request);
    expect(await visible(b)).toEqual([]);
    expect(await visible(a)).toEqual([R1]);
    const message = b.wraps.find(({ to, rumor }) =>
      to === A && JSON.parse(rumor.content).type === 'request-resolved',
    )?.rumor;
    expect(message).toBeDefined();
    await a.session.inboxHandlers.adminChannel(message!, {} as never);
    expect(await visible(a)).toEqual([]);

    for (let n = 1; n <= MAX_PENDING_JOIN_REQUESTS_PER_GROUP; n++) {
      expect(await accept(a, `pending-${n}`, `a0${n.toString(16).padStart(62, '0')}`))
        .toMatchObject({ outcome: 'accepted' });
    }
    expect(await accept(a, 'over-cap', R2)).toMatchObject({ outcome: 'rejected', reason: 'full' });
    expect(await accept(b, 'over-cap', R2)).toMatchObject({ outcome: 'accepted' });
    expect(await visible(b)).toEqual([R2]);
  } finally {
    await a.session.dispose();
    await b.session.dispose();
    a.jobs.dispose();
    b.jobs.dispose();
  }
});

it('leaves a legacy request for its known link owner even when another admin loads first', async () => {
  const a = setup({ own: A });
  const b = setup({ own: B });
  await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: B }));
  await set('legacy-owned', {
    eventId: 'legacy-owned', groupId: GROUP, nonce: nonce(1), pubkeyHex: R1, receivedAt: Date.now(),
  }, createStore('few-join-requests', 'requests'));
  try {
    await b.session.syncOverlay(b.group as never);
    expect(await visible(b)).toEqual([]);
    await a.session.syncOverlay(a.group as never);
    expect(await visible(a)).toEqual([R1]);
  } finally {
    await finish(a);
    await finish(b);
  }
});

it('keeps the group available and retries when the legacy request migration fails once', async () => {
  const storage = await import('@/src/lib/marmot/joinRequestStorage');
  const failure = new Error('IndexedDB migration failed');
  const claim = vi.spyOn(storage, 'claimLegacyPendingJoinRequests').mockRejectedValueOnce(failure);
  const t = setup();
  await set('legacy-retry', {
    eventId: 'legacy-retry', groupId: GROUP, nonce: nonce(1), pubkeyHex: R1, receivedAt: Date.now(),
  }, createStore('few-join-requests', 'requests'));
  try {
    await expect(t.session.syncOverlay(t.group as never)).resolves.toMatchObject({ id: GROUP });
    expect(t.deps.onError).toHaveBeenCalledWith(failure);
    expect(await visible(t)).toEqual([]);
    expect(badge()).toBe(0);
    await t.session.syncOverlay(t.group as never);
    expect(await visible(t)).toEqual([R1]);
    expect(t.deps.onJoinRequestsChanged).toHaveBeenCalledWith(GROUP);
    expect(badge()).toBe(1);
  } finally {
    claim.mockRestore();
    await finish(t);
  }
});

it('does not reintroduce a duplicate or denied legacy row when migration retries', async () => {
  const storage = await import('@/src/lib/marmot/joinRequestStorage');
  const claim = vi.spyOn(storage, 'claimLegacyPendingJoinRequests').mockRejectedValueOnce(new Error('IndexedDB migration failed'));
  const t = setup();
  const raw = createStore('few-join-requests', 'requests');
  for (const [eventId, pubkeyHex] of [['legacy-duplicate', R1], ['legacy-denied', R2]]) {
    await set(eventId, { eventId, groupId: GROUP, nonce: nonce(1), pubkeyHex, receivedAt: Date.now() }, raw);
  }
  await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: A }));
  try {
    await t.session.syncOverlay(t.group as never);
    expect(await accept(t, 'fresh-request', R1)).toMatchObject({ outcome: 'accepted' });
    await t.deliver(B, resolved('denied', R2), 'denial-before-migration');
    await t.session.syncOverlay(t.group as never);
    expect((await loadAllPendingJoinRequests(A)).map(({ eventId }) => eventId)).toEqual(['fresh-request']);
    expect(badge()).toBe(1);
  } finally {
    claim.mockRestore();
    await finish(t);
  }
});

it('clears the leaving admin’s badge and keeps the other local admin’s pending row', async () => {
  const a = setup({ own: A });
  const b = setup({ own: B });
  const link = buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: A });
  await insertLinkRecordIfAbsent(link, undefined, A);
  await insertLinkRecordIfAbsent(link, undefined, B);
  try {
    await b.session.syncOverlay(b.group as never);
    expect(await accept(b, 'other-request', R2)).toMatchObject({ outcome: 'accepted' });
    const { markJoinRequestsRead } = await import('@/src/lib/unreadStore');
    markJoinRequestsRead(GROUP);
    await a.session.syncOverlay(a.group as never);
    expect(await accept(a, 'own-request', R1)).toMatchObject({ outcome: 'accepted' });
    expect(badge()).toBe(1);
    a.group.leave = async () => {
      a.roster.members = [B];
      a.roster.admins = [B];
    };
    const result = await a.session.leave(GROUP);
    expect(result.status).toBe('started');
    if (result.status !== 'started') throw new Error('Expected the leave to start');
    expect(await result.settled).toMatchObject({ status: 'left' });
    expect(await visible(a)).toEqual([]);
    expect(await visible(b)).toEqual([R2]);
    expect(badge()).toBe(0);
    expect(await getInviteLink(nonce(1), A)).toBeUndefined();
    expect(await getInviteLink(nonce(1), B)).toMatchObject({ ownerPubkey: B });
  } finally {
    await finish(a);
    await finish(b);
  }
});

it('cannot recreate a local link from an inbound delivery after the group’s links were cleared', async () => {
  const storage = await import('@/src/lib/marmot/inviteLinkStorage');
  const t = setup();
  await t.session.syncOverlay(t.group as never);
  await t.jobs.idle();
  vi.spyOn(t.deps.handle.client.groups, 'get').mockResolvedValue(undefined);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const clear = storage.clearInviteLinksForGroup;
  const paused = vi.spyOn(storage, 'clearInviteLinksForGroup').mockImplementationOnce(async (...args) => {
    await clear(...args);
    reached.resolve();
    await release.promise;
  });
  const purge = t.session.purger.purgeLocalGroup(GROUP);
  await reached.promise;
  try {
    await expect(t.deliver(B, {
      type: 'link-created', groupId: GROUP,
      link: { nonce: nonce(2), makerPubkey: B, privateKey: '15'.repeat(32), relays: ['wss://relay.example'], createdAt: Date.now() - 3, expiresAt: Date.now() + DAY_MS - 3 },
    }, 'late-link')).rejects.toThrow('Admin channel session is not writable');
  } finally {
    release.resolve();
    await purge;
    paused.mockRestore();
    await finish(t);
  }
  expect(await getInviteLink(nonce(2), A)).toBeUndefined();
});

it('does not use a previous admin check when a link delivery resumes after the whole purge', async () => {
  const t = setup();
  await t.session.syncOverlay(t.group as never);
  await t.jobs.idle();
  vi.spyOn(t.deps.handle.client.groups, 'get').mockResolvedValue(undefined);
  const checked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const paused = vi.spyOn(t.session.tombstoneStore, 'isDeleted').mockImplementationOnce(async () => {
    checked.resolve();
    await release.promise;
    return false;
  });
  const delivery = t.deliver(B, {
    type: 'link-created', groupId: GROUP,
    link: { nonce: nonce(2), makerPubkey: B, privateKey: '15'.repeat(32), relays: ['wss://relay.example'], createdAt: Date.now() - 3, expiresAt: Date.now() + DAY_MS - 3 },
  }, 'late-link');
  const rejected = expect(delivery).rejects.toThrow('Admin channel session is not writable');
  await checked.promise;
  try {
    await t.session.purger.purgeLocalGroup(GROUP);
  } finally {
    release.resolve();
    await rejected;
    paused.mockRestore();
    await finish(t);
  }
  expect(await getInviteLink(nonce(2), A)).toBeUndefined();
});

describe('AC-ADM-2: the observed Add clears the row on this admin with no admin-channel message', () => {
  it('row removed, badge down, approval tombstone, provisional name-only profile from the nickname, nothing sent', async () => {
    const t = await admin();
    await t.session.joinRequestAcceptance.acceptViaLinkKey({ eventId: 'e1', requester: R1, nonce: nonce(1), nickname: 'Rita' }, LINK_PUBKEY);
    await accept(t, 'e2', R2);
    expect(badge()).toBe(2);
    t.roster.members = [A, B, R1];
    await t.session.syncOverlay(t.group as never);
    await t.jobs.idle();
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.pubkeyHex)).toEqual([R2]);
    expect(badge()).toBe(1);
    expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(true);
    expect(await loadMemberProfiles(GROUP)).toEqual([expect.objectContaining({ pubkeyHex: R1, nickname: 'Rita', provisional: true, avatar: null })]);
    expect(t.wraps).toEqual([]);
    // The state discriminates: a later redelivery of R1's request does not bring a row back.
    expect(await accept(t, 'e1-again', R1)).toMatchObject({ outcome: 'rejected' });
    await finish(t);
  });
});

describe('AC-ADM-3 / VQ-S3-017: a received approval hides the row; without the Add the row is restored after the timeout', () => {
  it('request first, approval second (the approving admin\'s co-admin): hidden, badge down, restored after APPROVAL_CONFIRM_TIMEOUT_MS', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    expect(badge()).toBe(1);
    await t.deliver(B, resolved('approved', R1), 'r-1');
    expect(await visible(t)).toEqual([]);
    expect(badge()).toBe(0);
    expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
    expect(t.clock.list.map((x) => x.ms)).toEqual([APPROVAL_CONFIRM_TIMEOUT_MS]);
    t.clock.fireAll();
    await vi.waitFor(async () => expect(await visible(t)).toEqual([R1]));
    await vi.waitFor(() => expect(badge()).toBe(1));
    expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(false);
    await finish(t);
  });

  it('approval first, request second (a co-admin that first sees the request after the approval): stored hidden, never rings, and the SAME restore shows it', async () => {
    const t = await admin();
    await t.deliver(B, resolved('approved', R1), 'r-1');
    expect(await accept(t, 'e1', R1)).toMatchObject({ outcome: 'accepted' });
    expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
    expect(await visible(t)).toEqual([]);
    expect(badge()).toBe(0);
    t.clock.fireAll();
    await vi.waitFor(async () => expect(await visible(t)).toEqual([R1]));
    await vi.waitFor(() => expect(badge()).toBe(1));
    await finish(t);
  });

  it('approved and the Add arrives in time: the timer is cancelled and the row is gone for good', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    await t.deliver(B, resolved('approved', R1), 'r-1');
    t.roster.members = [A, B, R1];
    await t.session.syncOverlay(t.group as never);
    await t.jobs.idle();
    expect(t.clock.list.every((x) => x.cleared)).toBe(true);
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(badge()).toBe(0);
    await finish(t);
  });
});

describe('AC-ADM-3: the approver\'s own approval runs the production outcome ports (real approveJoinRequest)', () => {
  /** Only the key-package relay edge is faked: the inviter chain, the approval core and `outcomes.*` are the production composition. */
  const candidate = (requester: string) => ({ id: 'cc'.repeat(32), kind: 30443, pubkey: requester, created_at: 1, content: '', tags: [], sig: '' });
  async function approver() {
    const clock = manualTimers();
    const edge = { lookup: { lookup: vi.fn(async (requester: string) => ({ ok: true as const, candidates: [candidate(requester)], relays: [] })) }, isUsableCandidate: () => true };
    const t = setup({ confirmation: { timers: clock.timers }, keyPackageEdge: edge as never });
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: B }));
    await t.session.syncOverlay(t.group as never);
    await t.jobs.idle();
    // The library accepts the Add: the requester holds a leaf in the approver's own group state.
    t.group.invite.mockImplementation(async () => { t.roster.members = [...t.roster.members, R1]; return [{ status: 'delivered' }]; });
    return { ...t, clock, edge };
  }

  it('a request on a co-admin\'s link: approved, the requester holds a leaf, the tombstone is written, the row is consumed and B is told request-resolved approved', async () => {
    const t = await approver();
    await accept(t, 'e1', R1);
    const [row] = await loadAllPendingJoinRequests(A);
    expect(badge()).toBe(1);
    const result = await t.session.approveJoinRequest(row);
    expect(result).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.edge.lookup.lookup).toHaveBeenCalledWith(R1, expect.anything());
    expect(t.group.invite).toHaveBeenCalledTimes(1);
    expect(t.group.leaves(R1).length).toBeGreaterThan(0);
    expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(true);
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(badge()).toBe(0);
    await vi.waitFor(() => expect(sentMessages(t).filter((m) => m.to === B)).toEqual([{ to: B, message: expect.objectContaining({ type: 'request-resolved', outcome: 'approved', requester: R1 }) }]));
    expect(t.clock.list.filter((x) => !x.cleared)).toEqual([]);
    await finish(t);
  });

  it('an Add the approver\'s own state does not hold yet: the tombstone is written, the row stays hidden under the confirmation timer, nothing is announced', async () => {
    const t = await approver();
    t.group.invite.mockImplementation(async () => [{ status: 'delivered' }]); // published, not yet accepted locally
    await accept(t, 'e1', R1);
    const [row] = await loadAllPendingJoinRequests(A);
    expect(await t.session.approveJoinRequest(row)).toMatchObject({ ok: true, kind: 'invited' });
    expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(true);
    expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
    expect(await visible(t)).toEqual([]);
    expect(badge()).toBe(0);
    expect(t.clock.list.filter((x) => !x.cleared)).toHaveLength(1);
    expect(sentMessages(t).filter((m) => m.to === B)).toEqual([]);
    await finish(t);
  });
});

describe('N-S4: a LOCAL approval whose Add was not seen is not flagged (no restart resurrection)', () => {
  it('approve here with the Add not yet in the own state, restart: the tombstone carries no addObserved flag and is not settled', async () => {
    const clock = manualTimers();
    const edge = { lookup: { lookup: vi.fn(async (requester: string) => ({ ok: true as const, candidates: [{ id: 'cc'.repeat(32), kind: 30443, pubkey: requester, created_at: 1, content: '', tags: [], sig: '' }], relays: [] })) }, isUsableCandidate: () => true };
    const t = setup({ confirmation: { timers: clock.timers }, keyPackageEdge: edge as never });
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: B }));
    await t.session.syncOverlay(t.group as never);
    await t.jobs.idle();
    t.group.invite.mockImplementation(async () => [{ status: 'delivered' }]); // published, never observed as a leaf
    await accept(t, 'e1', R1);
    const [row] = await loadAllPendingJoinRequests(A);
    expect(await t.session.approveJoinRequest(row)).toMatchObject({ ok: true, kind: 'invited' });
    const stored = (await t.session.tombstoneStore.listForHandover(GROUP)).find((x) => x.kind === 'approved');
    expect(stored).toBeDefined();
    expect(stored?.addObserved).toBeUndefined();
    await t.session.dispose();
    t.jobs.dispose();
    const restarted = setup({});
    await restarted.session.syncOverlay(restarted.group as never);
    await restarted.jobs.idle();
    const after = (await restarted.session.tombstoneStore.listForHandover(GROUP)).find((x) => x.kind === 'approved');
    expect(after?.addObserved).toBeUndefined();
    expect(restarted.session.isSettledApproval(GROUP, nonce(1), R1, after?.addObserved === true)).toBe(false);
    await restarted.session.dispose();
    restarted.jobs.dispose();
  });
});

describe('AC-ADM-4 / AC-ADM-5 / AC-ADM-6: denial', () => {
  it('local deny removes the row, tombstones, tells the OTHER admins request-resolved denied and nobody else (the requester gets nothing)', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    const [row] = await loadAllPendingJoinRequests(A);
    await t.session.denyJoinRequest(row);
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(badge()).toBe(0);
    expect(await t.session.tombstoneStore.isDenied(GROUP, nonce(1), R1)).toBe(true);
    expect(sentMessages(t)).toEqual([{ to: B, message: expect.objectContaining({ type: 'request-resolved', outcome: 'denied', requester: R1 }) }]);
    expect(t.wraps.some((w) => w.to === R1)).toBe(false);
    await finish(t);
  });

  it('a received denial removes the row on every admin; a re-request on the same link stays suppressed, on a DIFFERENT link it appears', async () => {
    const t = await admin();
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(2), groupId: GROUP, receiverPubkey: A, makerPubkey: B }));
    await accept(t, 'e1', R1);
    await t.deliver(B, resolved('denied', R1), 'r-1');
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(badge()).toBe(0);
    expect(await accept(t, 'e1-redelivery', R1)).toMatchObject({ reason: 'tombstoned' });
    expect(await accept(t, 'e1-rerequest', R1)).toMatchObject({ reason: 'tombstoned' });
    expect(await accept(t, 'e1-other-link', R1, 2)).toMatchObject({ outcome: 'accepted' });
    expect(badge()).toBe(1);
    await finish(t);
  });

  it('a denial for a requester who is already a member is ignored; one that beats the Add removes the row and the Add brings nothing back', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    t.roster.members = [A, B, R2];
    await t.deliver(B, resolved('denied', R2), 'r-member');
    expect(await t.session.tombstoneStore.isDenied(GROUP, nonce(1), R2)).toBe(false);
    await t.deliver(B, resolved('denied', R1), 'r-early');
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    t.roster.members = [A, B, R2, R1];
    await t.session.syncOverlay(t.group as never);
    await t.jobs.idle();
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(badge()).toBe(0);
    await finish(t);
  });
});

describe('AC-ADM-7 / AC-ADM-10: deletion', () => {
  it('local deleteLink sends link-deleted to the other admins; a link-created after link-deleted is ignored', async () => {
    const t = await admin();
    await t.session.deleteLink({ nonce: nonce(1) });
    await vi.waitFor(() => expect(sentMessages(t).map((m) => m.message.type)).toContain('link-deleted'));
    expect(await getInviteLink(nonce(1))).toBeUndefined();
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(1))).toBe(true);
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: { nonce: nonce(1), createdAt: Date.now(), expiresAt: Date.now() + DAY_MS, makerPubkey: B, privateKey: '77'.repeat(32), relays: ['wss://relay.example'] } }, 'late-created');
    expect(await getInviteLink(nonce(1))).toBeUndefined();
    await finish(t);
  });

  it('a received link-deleted drops the key and keeps the tombstone, yet an approval of that nonce still completes and later requests are dropped', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    await t.deliver(B, { type: 'link-deleted', groupId: GROUP, nonce: nonce(1) }, 'del-1');
    expect(await getInviteLink(nonce(1))).toBeUndefined();
    expect(await t.session.tombstoneStore.isDeleted(GROUP, nonce(1))).toBe(true);
    // The approval in flight arrives after the deletion: still recorded (the row is hidden, the requester gets in).
    await t.deliver(B, resolved('approved', R1), 'r-after-delete');
    expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(true);
    expect(await visible(t)).toEqual([]);
    t.roster.members = [A, B, R1];
    await t.session.syncOverlay(t.group as never);
    await t.jobs.idle();
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(await accept(t, 'e2', R2)).toMatchObject({ outcome: 'rejected' });
    await finish(t);
  });
});

const handoverOf = (requester: string, expiresAt = Date.now() + DAY_MS) =>
  ({ type: 'link-handover' as const, groupId: GROUP, links: [], stubs: [], tombstones: [{ kind: 'approved' as const, nonce: nonce(1), requester, expiresAt }] });
/** The count the app derives at startup (`initJoinRequestCounts` over the visible rows), then read back from the store. */
const startupCount = async (t: ReturnType<typeof setup>) => {
  const { markJoinRequestsRead } = await import('@/src/lib/unreadStore');
  markJoinRequestsRead(GROUP);
  await initJoinRequestCounts([GROUP], (id) => t.session.visiblePendingRequests(id).then((rows) => rows.length));
  return badge();
};

describe('AC-ADM-11: a promoted admin does not see an earlier approved request as pending', () => {
  it('a handover approval tombstone is settled: a request that arrives later is not stored (never hidden), arms no timer and never restores', async () => {
    const t = await admin();
    await t.deliver(B, handoverOf(R1), 'h-1');
    // R1 was approved, then removed: not a member now. Its old request is replayed from the link-key backfill.
    expect(await accept(t, 'e1', R1)).toMatchObject({ outcome: 'rejected', reason: 'tombstoned' });
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(await visible(t)).toEqual([]);
    expect(badge()).toBe(0);
    expect(t.clock.list).toEqual([]);
    t.clock.fireAll();
    expect(await visible(t)).toEqual([]);
    expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(true);
    // A different requester on the same link is unaffected.
    expect(await accept(t, 'e2', R2)).toMatchObject({ outcome: 'accepted' });
    expect(await visible(t)).toEqual([R2]);
    expect(badge()).toBe(1);
    await finish(t);
  });

  it('a request already stored when the handover arrives is hidden at once (badge down)', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    expect(badge()).toBe(1);
    await t.deliver(B, { type: 'link-handover', groupId: GROUP, links: [], stubs: [], tombstones: [{ kind: 'approved', nonce: nonce(1), requester: R1, expiresAt: Date.now() + DAY_MS }] }, 'h-1');
    expect(await visible(t)).toEqual([]);
    expect(badge()).toBe(0);
    await finish(t);
  });
});

describe('AC-ADM-11 with an injected clock: a hidden row never outlives its tombstone', () => {
  const DAYS = 24 * 60 * 60 * 1000;
  const withClock = async (run: (advance: (ms: number) => void) => Promise<void>) => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      await run((ms) => vi.setSystemTime(Date.now() + ms));
    } finally {
      vi.useRealTimers();
    }
  };

  it('discards a legacy request beside a settled approval and never restores it after restart', async () => {
    await withClock(async (advance) => {
      const receivedAt = Date.now();
      await set('legacy-approved', {
        eventId: 'legacy-approved', groupId: GROUP, nonce: nonce(1), pubkeyHex: R1, receivedAt,
      }, createStore('few-join-requests', 'requests'));
      const t = setup();
      try {
        await t.session.tombstoneStore.add({
          kind: 'approved', groupId: GROUP, nonce: nonce(1), requester: R1, expiresAt: receivedAt + 60_000,
        });
        await t.session.syncOverlay(t.group as never);
        expect(await loadAllPendingJoinRequests(A)).toEqual([]);
        expect(await visible(t)).toEqual([]);
        advance(2 * DAYS + 120_000);
        expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(false);
      } finally {
        await finish(t);
      }
      const restarted = setup();
      try {
        await restarted.session.syncOverlay(restarted.group as never);
        expect(await visible(restarted)).toEqual([]);
      } finally {
        await finish(restarted);
      }
    });
  });

  it('a handover-hidden (settled) row is invisible and uncounted after expiresAt + 2 d, before the prune and after it, and the prune deletes it', async () => {
    await withClock(async (advance) => {
      const t = await admin();
      await accept(t, 'e1', R1);
      await t.deliver(B, handoverOf(R1, Date.now() + DAY_MS), 'h-1');
      expect(await visible(t)).toEqual([]);
      expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
      advance(DAY_MS + 2 * DAYS + 60_000); // past expiresAt + 2 d: the approval tombstone has lapsed
      expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(false);
      // Before any prune: the session still knows the row is hidden.
      expect(await visible(t)).toEqual([]);
      expect(await startupCount(t)).toBe(0);
      await t.session.start();
      await vi.waitFor(async () => expect(await loadAllPendingJoinRequests(A)).toEqual([]));
      expect(await visible(t)).toEqual([]);
      expect(await startupCount(t)).toBe(0);
      await finish(t);
    });
  });

  it('a row left hidden by a restart (the timer died with the session) is deleted by the next session\'s prune and never counted', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    await t.deliver(B, resolved('approved', R1), 'r-1');
    expect(t.clock.list.filter((x) => !x.cleared)).toHaveLength(1);
    expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
    await finish(t); // restart: no timer survives
    const next = await admin();
    expect(await startupCount(next)).toBe(0);
    await next.session.start();
    await vi.waitFor(async () => expect(await loadAllPendingJoinRequests(A)).toEqual([]));
    expect(await visible(next)).toEqual([]);
    expect(await startupCount(next)).toBe(0);
    await finish(next);
  });

  it('a hidden row under an armed timer is NOT pruned (still restorable)', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    await t.deliver(B, resolved('approved', R1), 'r-1');
    await t.session.syncOverlay(t.group as never);
    await t.session.start();
    await t.jobs.idle();
    expect(await loadAllPendingJoinRequests(A)).toHaveLength(1);
    t.clock.fireAll();
    await vi.waitFor(async () => expect(await visible(t)).toEqual([R1]));
    await finish(t);
  });

  it('direct approval, THEN handover: the timer is cancelled and fireAll restores nothing; the row stays settled-hidden and the tombstone survives', async () => {
    await withClock(async (advance) => {
      const t = await admin();
      await accept(t, 'e1', R1);
      await t.deliver(B, resolved('approved', R1), 'r-1');
      expect(t.clock.list.filter((x) => !x.cleared)).toHaveLength(1);
      await t.deliver(B, handoverOf(R1), 'h-1');
      expect(t.clock.list.every((x) => x.cleared)).toBe(true);
      t.clock.fireAll();
      await t.jobs.idle();
      expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(true);
      expect(await visible(t)).toEqual([]);
      expect(badge()).toBe(0);
      advance(DAY_MS + 2 * DAYS + 60_000);
      expect(await visible(t)).toEqual([]);
      await t.session.start();
      await vi.waitFor(async () => expect(await loadAllPendingJoinRequests(A)).toEqual([]));
      expect(await startupCount(t)).toBe(0);
      await finish(t);
    });
  });

  it('handover, THEN direct approval: no timer is armed, fireAll restores nothing, the tombstone survives', async () => {
    const t = await admin();
    await accept(t, 'e1', R1);
    await t.deliver(B, handoverOf(R1), 'h-1');
    await t.deliver(B, resolved('approved', R1), 'r-1');
    expect(t.clock.list).toEqual([]);
    t.clock.fireAll();
    await t.jobs.idle();
    expect(await t.session.tombstoneStore.isApproved(GROUP, nonce(1), R1)).toBe(true);
    expect(await visible(t)).toEqual([]);
    expect(badge()).toBe(0);
    // A later request of the same triple is dropped, not hidden.
    expect(await accept(t, 'e1-again', R1)).toMatchObject({ outcome: 'rejected' });
    await finish(t);
  });
});

describe('AC-ADM-8: expiry at session start (no message), per admin', () => {
  it('a keyed link that already expired becomes a stub with usageCount kept and the key gone; nothing is sent', async () => {
    const clock = manualTimers();
    const t = setup({ confirmation: { timers: clock.timers } });
    const past = Date.now() - 2 * DAY_MS;
    const link = buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: A, makerPubkey: B, now: past });
    await saveInviteLink({ ...link, usageCount: 3, label: 'Kept' });
    await t.session.syncOverlay(t.group as never);
    await t.jobs.idle();
    await t.session.start();
    await vi.waitFor(async () => expect((await getInviteLink(nonce(1)))?.expiredStub).toBe(true));
    const stub = (await getInviteLink(nonce(1)))!;
    expect(stub).toMatchObject({ usageCount: 3, label: 'Kept', expiresAt: past + 3_600_000 });
    expect(stub.privateKey).toBeUndefined();
    // no expiry message; the only admin-channel traffic is S5's session-start sync request
    expect(t.wraps.map((w) => (JSON.parse(w.rumor.content) as { type: string }).type)).toEqual(['link-sync-request']);
    await t.session.dispose();
    t.jobs.dispose();
  });
});
