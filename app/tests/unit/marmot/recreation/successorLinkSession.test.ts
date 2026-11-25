// @vitest-environment node
/**
 * The successor linker inside the real session (fake library client, real stores): start wiring over persisted
 * contexts, the lease gate, links cleared when the invitation leaves without a join (decline, blocked inviter,
 * replaced context), kept when the group was joined, and linking for a context that arrives after the group was joined.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { createIdbInviteContextPort } from '@/src/lib/marmot/inviteContextIdbPort';
import { loadGroup, reviveStoredGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { archiveContact, rememberContact } from '@/src/lib/contacts';
import { deprecatedGroupView } from '@/src/components/groups/deprecatedGroupView';
import { createRecordingGroup } from '../../helpers/recordingGroup';
import { installLocalStorage } from '../handlers/realApp';
import { hexKey, resetOverlay } from './recreateHelpers';

const OWN = hexKey(0xa1);
const INVITER = hexKey(0xe1);
const LEGACY = 'ab'.repeat(32);
const LEGACY_2 = 'ba'.repeat(32);
const NEW = 'cd'.repeat(32);
const sponsored = (groupId = NEW) => ({ id: 'inv-1', groupId, sponsorAccount: INVITER, sponsors: [INVITER], keyPackageRef: 'kp', receivedAt: Date.now() });
const context = (extra: object = {}) => ({ rumorId: 'r1', sender: INVITER, groupId: NEW, name: 'Club', legacyGroupId: LEGACY, ...extra });
const deprecatedRow = (id = LEGACY, extra: object = {}) => ({
  id, name: 'Old', createdAt: 1, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, INVITER], deprecated: { reason: 'legacy' as const, at: 1 }, ...extra,
});

async function setup(options: { pending?: object[]; persisted?: object[] } = {}) {
  installLocalStorage();
  await resetOverlay();
  await createIdbInviteContextPort(OWN).save([]);
  if (options.persisted) await createIdbInviteContextPort(OWN).save(options.persisted as never);
  const recording = createRecordingGroup(NEW, OWN);
  let pending: object[] = options.pending ?? [];
  let leased = true;
  const jobs = createJobQueue();
  const invitations = {
    pending: async () => pending, accept: async () => recording.group, decline: vi.fn(async () => { pending = []; }), outcome: async () => ({ status: 'unknown' }),
    declineCandidates: async () => ({ candidates: [], complete: true }), deliveries: async () => ({ deliveries: [], complete: true }), currentIssuance: vi.fn(), cleanupDisposition: vi.fn(),
  };
  const deps = {
    handle: { pubkey: OWN, leaseHeld: () => leased, enqueue: jobs.enqueue, client: { groups: { get: async () => undefined, create: async () => recording.group }, invitations, extensions: recording.inbox } },
    transport: { requestWithDeadline: vi.fn(async () => ({ events: [], timedOut: false })) }, defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) },
    sender: { sendGroupRumor: async () => undefined, forgetGroup: () => undefined },
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), onError: vi.fn(),
  } as unknown as GroupSessionMembershipDeps;
  const session = createGroupSessionMembership(deps);
  return { session, deps, jobs, setPending: (list: object[]) => { pending = list; }, setLease: (value: boolean) => { leased = value; } };
}

const successorOf = async (id = LEGACY) => (await loadGroup(id, OWN))?.successor;
let open: Array<{ session: { dispose: () => Promise<void> }; jobs: { dispose: () => void } }> = [];
const track = <T extends { session: { dispose: () => Promise<void> }; jobs: { dispose: () => void } }>(value: T) => { open.push(value); return value; };

beforeEach(() => { open = []; });
afterEach(async () => { for (const o of open) { await o.session.dispose().catch(() => undefined); o.jobs.dispose(); } vi.unstubAllGlobals(); });

describe('start wiring and the lease gate', () => {
  it('start() links a persisted matched context to a deprecated row without any other trigger', async () => {
    const t = track(await setup({ pending: [sponsored()], persisted: [{ ...context(), receivedAt: Date.now(), seq: 1, matched: true }] }));
    await saveGroup(deprecatedRow());
    await t.session.start();
    // No runLinker() here: only the start() call itself can have linked it.
    await expect.poll(successorOf, { timeout: 1500 }).toEqual({ groupId: NEW, inviter: INVITER });
  });

  it('only the lease holder links: without the lease the same held context writes nothing, with it the row links', async () => {
    const t = track(await setup({ pending: [sponsored()], persisted: [{ ...context(), receivedAt: Date.now(), seq: 1, matched: true }] }));
    await t.session.start(); // no deprecated row yet: nothing to link
    await saveGroup(deprecatedRow());
    t.setLease(false);
    await t.session.runLinker();
    expect(await successorOf()).toBeUndefined();
    t.setLease(true);
    await t.session.runLinker();
    expect(await successorOf()).toEqual({ groupId: NEW, inviter: INVITER });
  });
});

describe('a link whose invitation is gone is inert, never erased', () => {
  async function linked() {
    const t = track(await setup({ pending: [sponsored()] }));
    await saveGroup(deprecatedRow());
    await t.session.start();
    await t.session.contexts.add(context());
    await t.session.runLinker();
    expect(await successorOf()).toEqual({ groupId: NEW, inviter: INVITER });
    return t;
  }
  const inert = async () => deprecatedGroupView((await loadGroup(LEGACY, OWN))!, OWN, true, { groupIds: [], pendingInvitations: [] });

  it('declining the invitation keeps the stored link; the view shows no link and plain Recreate', async () => {
    const t = await linked();
    await t.session.decline('inv-1');
    await t.session.runLinker();
    expect(await successorOf()).toEqual({ groupId: NEW, inviter: INVITER });
    expect(await inert()).toMatchObject({ link: undefined, recreate: 'recreate' });
  });

  it('blocking the inviter keeps the stored link; the view shows no link and plain Recreate', async () => {
    const t = await linked();
    rememberContact(INVITER, '2021-01-01T00:00:00.000Z');
    archiveContact(INVITER);
    await t.session.pendingView.refresh();
    await t.session.runLinker();
    expect(await successorOf()).toEqual({ groupId: NEW, inviter: INVITER });
    expect(await inert()).toMatchObject({ link: undefined, recreate: 'recreate' });
  });

  it('a pending invitation (any state) never loses its link while it is on the device', async () => {
    const t = await linked();
    await t.session.runLinker();
    expect(await successorOf()).toEqual({ groupId: NEW, inviter: INVITER });
    expect(deprecatedGroupView((await loadGroup(LEGACY, OWN))!, OWN, true, { groupIds: [], pendingInvitations: [{ id: 'inv-1', groupId: NEW }] })?.link).toEqual({ kind: 'invitation', invitationId: 'inv-1', groupId: NEW });
  });

  it('the sender replacing its context with another legacyGroupId links the new group; the earlier link is inert, not erased', async () => {
    const t = await linked();
    await saveGroup(deprecatedRow(LEGACY_2));
    await t.session.contexts.add(context({ rumorId: 'r2', legacyGroupId: LEGACY_2 }));
    await t.session.runLinker();
    expect(await successorOf(LEGACY_2)).toEqual({ groupId: NEW, inviter: INVITER });
    expect(await successorOf(LEGACY)).toEqual({ groupId: NEW, inviter: INVITER });
  });

  it('a successor group that was joined and later deprecated keeps its link', async () => {
    const t = await linked();
    await saveGroup({ id: NEW, name: 'Club', createdAt: 2, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, INVITER], deprecated: { reason: 'incompatible', at: 5 } });
    t.setPending([]);
    await t.session.contexts.discard({ groupId: NEW });
    await t.session.runLinker();
    expect(await successorOf()).toEqual({ groupId: NEW, inviter: INVITER });
  });

  it('a revived row stays live: the still-pending context neither re-links nor marks it', async () => {
    const t = await linked();
    await reviveStoredGroup(LEGACY, OWN);
    const revived = await loadGroup(LEGACY, OWN);
    expect(revived?.deprecated).toBeUndefined();
    expect(revived?.successor).toBeUndefined();
    await t.session.runLinker();
    expect(await loadGroup(LEGACY, OWN)).toEqual(revived);
  });
});

describe('a context that arrives after the group was joined (accept or auto-accept first)', () => {
  it('links when the sender administers the joined group and is an eligible recreator', async () => {
    const t = track(await setup());
    await saveGroup(deprecatedRow());
    await saveGroup({ id: NEW, name: 'Club', createdAt: 2, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, INVITER], adminPubkeys: [INVITER] });
    await t.session.start();
    await t.session.contexts.add(context());
    await t.session.runLinker();
    expect(await successorOf()).toEqual({ groupId: NEW, inviter: INVITER });
  });

  it('does not link when the sender is not in the joined group\'s roster at all', async () => {
    const t = track(await setup());
    await saveGroup(deprecatedRow());
    await saveGroup({ id: NEW, name: 'Club', createdAt: 2, relays: [], accountPubkey: OWN, memberPubkeys: [OWN], adminPubkeys: [OWN] });
    await t.session.start();
    await t.session.contexts.add(context());
    await t.session.runLinker();
    expect(await successorOf()).toBeUndefined();
  });

  it('a non-admin co-member who is an eligible recreator of the legacy group cannot link it to an unrelated shared group', async () => {
    const t = track(await setup());
    await saveGroup(deprecatedRow()); // INVITER is a member of the legacy group: eligible (admins unknown)
    await saveGroup({ id: NEW, name: 'Unrelated shared group', createdAt: 2, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, INVITER], adminPubkeys: [OWN] });
    await t.session.start();
    await t.session.contexts.add(context());
    await t.session.runLinker();
    expect(await successorOf()).toBeUndefined();
    // Even with the admins of the joined group unknown, a member cannot claim it.
    await saveGroup({ id: NEW, name: 'Unrelated shared group', createdAt: 2, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, INVITER] });
    await t.session.runLinker();
    expect(await successorOf()).toBeUndefined();
  });

  it('does not link when the group is not joined and no invitation is pending', async () => {
    const t = track(await setup());
    await saveGroup(deprecatedRow());
    await t.session.start();
    await t.session.contexts.add(context());
    await t.session.runLinker();
    expect(await successorOf()).toBeUndefined();
  });
});
