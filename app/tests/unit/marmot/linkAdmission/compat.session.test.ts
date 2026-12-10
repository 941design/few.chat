// @vitest-environment node
/**
 * S5 compatibility through the REAL composition root (AC-COMPAT-1, AC-COMPAT-3): an old-format link and a link URL that an
 * old client can still use, an older co-admin (an app version that knows no admin-channel kind) that ignores everything the
 * sender produces while the sender and the other admins complete create / approve / deny / delete with no surfaced error, and a
 * NEWER message type this version does not know is ignored without a throw, a record or a row. Only the library client and
 * the relay transport are doubled.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import type { Rumor } from '@941design/nostr-events/event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, clearAllInviteLinks, loadInviteLinks, saveInviteLink, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, loadAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { createInboxHandlerRegistry } from '../../../../node_modules/@941design/marmot/dist/inbox/handler-registry.js';
import { createRumorDemux } from '../../../../node_modules/@941design/marmot/dist/inbox/demux.js';
import { APP_INBOX_KINDS as KINDS_NOW, flattenInboxKinds } from '@/src/lib/marmot/kinds';
import { ADMIN_MESSAGE_TYPES, type AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { A, B, GROUP, setup } from './helpers/sessionHarness';
import { buildCoAdminLink } from './helpers/coAdminLink';

vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }));

const C = 'c3'.repeat(32);
const R1 = '11'.repeat(32);
const LINK_PUBKEY_OF_REQUEST = '12'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const startedAt = Date.now();
const candidate = (requester: string) => ({ id: 'cc'.repeat(32), kind: 30443, pubkey: requester, created_at: 1, content: '', tags: [], sig: '' });

beforeEach(async () => {
  for (const account of [A, B, C]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

type Harness = ReturnType<typeof setup>;
async function ready(opts: Parameters<typeof setup>[0]) {
  const t = setup(opts);
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  return t;
}
const finish = async (t: Harness) => { await t.session.dispose(); t.jobs.dispose(); };
const errorsOf = (t: Harness) => (t.deps.onError as unknown as { mock: { calls: unknown[][] } }).mock.calls;

/**
 * A TEST-LOCAL MODEL of an app version from before this epic (not the library): it knows only the kinds it registers and
 * drops any other. It only complements the real-demux test below, which is what pins the library behaviour.
 */
function olderCoAdminInbox() {
  const touched: string[] = [];
  const known = new Set<number>([APP_INBOX_KINDS.joinRequest, APP_INBOX_KINDS.inviteContext]);
  return {
    touched,
    receive(rumor: Rumor) {
      if (!known.has(rumor.kind)) return; // unknown rumor kind: ignored
      touched.push(`kind-${rumor.kind}`);
    },
  };
}

describe('AC-COMPAT-1: an old-format link keeps working as before', () => {
  it('a link without a key is read by its maker only: its request is a row, nothing is sent on the admin channel, nothing is surfaced', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    const oldLink: InviteLink = { nonce: nonce(1), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 1000, expiresAt: startedAt - 1000 + DAY_MS, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false };
    await saveInviteLink(oldLink);
    const rumor = Object.freeze({ id: '0a'.repeat(32), pubkey: R1, kind: APP_INBOX_KINDS.joinRequest, created_at: 1, tags: [] as string[][], content: JSON.stringify({ type: 'join_request', nonce: nonce(1), name: 'Club' }) }) as Rumor;
    await t.session.inboxHandlers.joinRequest(rumor, { id: 'wrap', pubkey: 'ab'.repeat(32), kind: 1059, created_at: 1, tags: [], content: '', sig: '' } as never);
    await t.jobs.idle();
    await t.session.handoverSync.idle();
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.pubkeyHex)).toEqual([R1]);
    expect(t.wraps).toEqual([]);
    expect(errorsOf(t)).toEqual([]);
    // and no handover carries it: a legacy keyless live record is skipped, never sent
    t.roster.admins = [A, B, C];
    t.roster.members = [A, B, C];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.session.handoverSync.idle();
    expect(t.wraps.map((w) => (JSON.parse(w.rumor.content) as AdminMessage).type)).toEqual(['link-handover']);
    expect((JSON.parse(t.wraps[0].rumor.content) as { links: unknown[] }).links).toEqual([]);
    await finish(t);
  });

  it('a link made by this version still carries the legacy admin= next to key=, so an old client can use it (AC-COMPAT-2 precondition)', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    const { url, replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(2), adminNpub: 'npub1makerxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' });
    await replication;
    const params = new URL(url).searchParams;
    expect(params.get('admin')).toBe('npub1makerxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
    expect(params.get('key')).toMatch(/^npub1/);
    expect(params.get('join')).toBe(nonce(2));
    await finish(t);
  });
});

describe('AC-COMPAT-3 against the REAL library inbox demux', () => {
  /** The inbox kinds the app registered BEFORE this epic (HEAD's registry): everything but the two this epic added. */
  const headKinds = flattenInboxKinds(KINDS_NOW).filter((kind) => kind !== KINDS_NOW.adminChannel && kind !== KINDS_NOW.admissionProof);

  function demuxOf(kinds: readonly number[]) {
    const handlers = createInboxHandlerRegistry();
    const called: number[] = [];
    for (const kind of kinds) handlers.register(kind, () => { called.push(kind); });
    const demux = createRumorDemux({
      welcome: async () => ({ kind: 'unhandled', rumorKind: -1 }), handlers, application: undefined,
      callConsumer: async (_surface, fn) => { await fn(); }, isDisposed: () => false,
    });
    return { demux, called, handlers };
  }
  const adminWrap = (message: AdminMessage | Record<string, unknown>): Rumor => ({ id: 'ad'.repeat(32), pubkey: B, kind: APP_INBOX_KINDS.adminChannel, created_at: 1, tags: [['p', A]], content: JSON.stringify(message) }) as Rumor;

  it('the head registry really lacks the admin-channel kind, and an admin-channel rumor comes out UNHANDLED: no handler runs, nothing throws, no state changes', async () => {
    expect(headKinds).not.toContain(APP_INBOX_KINDS.adminChannel);
    const { demux, called, handlers } = demuxOf(headKinds);
    expect(handlers.get(APP_INBOX_KINDS.adminChannel)).toBeUndefined();
    for (const type of ADMIN_MESSAGE_TYPES) {
      await expect(demux.dispatch(adminWrap({ type, groupId: GROUP }), { id: 'wrap', kind: 1059, tags: [], content: '', pubkey: B, created_at: 1, sig: '' } as never, {} as never)).resolves.toEqual({ kind: 'unhandled', rumorKind: APP_INBOX_KINDS.adminChannel });
    }
    expect(called).toEqual([]);
    expect(await loadInviteLinks(GROUP)).toEqual([]);
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
  });

  it('control: with the admin-channel kind registered (this version) the same rumor IS delivered to its handler', async () => {
    const { demux, called } = demuxOf(flattenInboxKinds(KINDS_NOW));
    await expect(demux.dispatch(adminWrap({ type: 'link-sync-request', groupId: GROUP }), { id: 'wrap', kind: 1059, tags: [], content: '', pubkey: B, created_at: 1, sig: '' } as never, {} as never)).resolves.toMatchObject({ kind: 'delivered', to: 'handler' });
    expect(called).toEqual([APP_INBOX_KINDS.adminChannel]);
  });

  it('every wrap this version produces for an older co-admin is unhandled by the real demux (create, delete, resolve, handover, sync)', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await saveInviteLink({ nonce: nonce(3), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 1000, expiresAt: startedAt - 1000 + DAY_MS, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: '4f'.repeat(32), relays: ['wss://relay.example'], makerPubkey: A });
    await t.session.start();
    const made = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(4), adminNpub: 'npub1x' });
    await made.replication;
    await (await t.session.deleteLink({ nonce: nonce(4) })).replication;
    t.roster.admins = [A, B, C];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.session.handoverSync.idle();
    const types = new Set(t.wraps.map((w) => (JSON.parse(w.rumor.content) as AdminMessage).type));
    expect(types).toEqual(new Set(['link-created', 'link-deleted', 'link-sync-request', 'link-handover']));
    const { demux, called } = demuxOf(headKinds);
    for (const wrap of t.wraps) await expect(demux.dispatch(wrap.rumor, { id: 'w', kind: 1059, tags: [], content: '', pubkey: B, created_at: 1, sig: '' } as never, {} as never)).resolves.toMatchObject({ kind: 'unhandled' });
    expect(called).toEqual([]);
    expect(errorsOf(t)).toEqual([]);
    await finish(t);
  });
});

describe('AC-COMPAT-3: a co-admin on an older app version ignores admin-channel messages (test-local model)', () => {
  it('every flow of the sender completes with no surfaced error while the older co-admin receives and ignores all of it', async () => {
    const edge = { lookup: { lookup: vi.fn(async (requester: string) => ({ ok: true as const, candidates: [candidate(requester)], relays: [] })) }, isUsableCandidate: () => true };
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, R1] }, keyPackageEdge: edge as never });
    const older = olderCoAdminInbox();

    // create
    const created = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(1), adminNpub: 'npub1x' });
    expect((await created.replication)?.outcomes).toEqual([{ recipient: B, status: 'delivered' }]);
    // approve (the real approval; the request arrived on a replicated link of the co-admin, whose maker is the older admin B)
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(2), groupId: GROUP, receiverPubkey: A, makerPubkey: B }));
    t.roster.members = [A, B];
    await t.session.joinRequestAcceptance.acceptViaLinkKey({ eventId: 'e1', requester: R1, nonce: nonce(2) }, LINK_PUBKEY_OF_REQUEST);
    t.group.invite.mockImplementation(async () => { t.roster.members = [A, B, R1]; return [{ status: 'delivered' }]; });
    const [approved] = await loadAllPendingJoinRequests(A);
    expect(await t.session.approveJoinRequest(approved)).toMatchObject({ ok: true, kind: 'invited' });
    // deny
    const R2 = '22'.repeat(32);
    await t.session.joinRequestAcceptance.acceptViaLinkKey({ eventId: 'e2', requester: R2, nonce: nonce(2) }, LINK_PUBKEY_OF_REQUEST);
    const denied = (await loadAllPendingJoinRequests(A)).find((r) => r.pubkeyHex === R2)!;
    await t.session.denyJoinRequest(denied);
    // delete
    const deleted = await t.session.deleteLink({ nonce: nonce(1) });
    expect((await deleted.replication)?.outcomes).toEqual([{ recipient: B, status: 'delivered' }]);
    await t.jobs.idle();

    // the older co-admin got every message and ignored all of it
    const sent = t.wraps.filter((w) => w.to === B && w.rumor.kind === APP_INBOX_KINDS.adminChannel);
    expect(sent.map((w) => (JSON.parse(w.rumor.content) as AdminMessage).type).sort()).toEqual(['link-created', 'link-deleted', 'request-resolved', 'request-resolved']);
    for (const wrap of sent) expect(() => older.receive(wrap.rumor)).not.toThrow();
    expect(older.touched).toEqual([]);
    // and nothing was surfaced on the sending side
    expect(errorsOf(t)).toEqual([]);
    await finish(t);
  });

  it('a handover and a sync request to an older co-admin are ignored the same way; the sender\'s own state is unchanged', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B, C] } });
    await saveInviteLink({ nonce: nonce(3), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 1000, expiresAt: startedAt - 1000 + DAY_MS, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: '4f'.repeat(32), relays: ['wss://relay.example'], makerPubkey: A });
    await t.session.start();
    t.roster.admins = [A, B, C];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.session.handoverSync.idle();
    const types = new Set(t.wraps.map((w) => (JSON.parse(w.rumor.content) as AdminMessage).type));
    expect(types).toEqual(new Set(['link-sync-request', 'link-handover']));
    const older = olderCoAdminInbox();
    for (const wrap of t.wraps) expect(() => older.receive(wrap.rumor)).not.toThrow();
    expect(older.touched).toEqual([]);
    expect((await loadInviteLinks(GROUP)).map((l) => l.nonce)).toEqual([nonce(3)]);
    expect(errorsOf(t)).toEqual([]);
    await finish(t);
  });

  it('a message of a type THIS version does not know (a newer app) is ignored: resolved, no throw, no record, no row, no parked message, nothing reported', async () => {
    const t = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    for (const [index, type] of ['link-rotated', 'future-thing', ''].entries()) {
      await expect(Promise.resolve(t.deliver(B, { type, groupId: GROUP, extra: { anything: true } }, `future-${index}`))).resolves.toBeUndefined();
    }
    // a known type with an unknown extra field is still applied (forward compatible reading)
    await t.deliver(B, { type: 'link-sync-request', groupId: GROUP, someNewField: 1 }, 'known-with-extra');
    await t.jobs.idle();
    expect(await loadInviteLinks(GROUP)).toEqual([]);
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(errorsOf(t)).toEqual([]);
    // the defined set is exactly the six types
    expect([...ADMIN_MESSAGE_TYPES].sort()).toEqual(['link-created', 'link-deleted', 'link-handover', 'link-sync-request', 'request-forwarded', 'request-resolved']);
    await finish(t);
  });
});
