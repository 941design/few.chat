// @vitest-environment node
/**
 * S5 forwarding through the REAL composition root: the link maker forwards a legacy `admin=` request of an old client as
 * `request-forwarded` (AC-COMPAT-2), an old-format link behaves as before (AC-COMPAT-1), and a co-admin applies a forward only
 * under AC-SEC-10 and through the shared acceptance core (AC-RECV-6). The legacy handler is the session's real
 * `inboxHandlers.joinRequest`; only the library client and the relay transport are doubled.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import type { NostrEvent, Rumor } from '@941design/nostr-events/event';
import { getEventHash } from 'nostr-tools/pure';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, clearAllInviteLinks, saveInviteLink, updateInviteLinkMuted, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests, loadAllPendingJoinRequests, putPendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import type { AdminMessage, RequestForwardedMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { clearAllLinkKeySeen } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';
import { useUnreadCounts } from '@/src/lib/unreadStore';
import { A, B, GROUP, setup } from './helpers/sessionHarness';
import { buildCoAdminLink } from './helpers/coAdminLink';

// `useUnreadCounts` reads the unread store through React's external-store hook; outside a component the snapshot is read directly.
vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }));

const C = 'c3'.repeat(32);
const REQUESTER = 'ee'.repeat(32);
const KEY = '4f'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const startedAt = Date.now();

const makerLink = (n: number, over: Partial<InviteLink> = {}): InviteLink => ({
  nonce: nonce(n), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 1000, expiresAt: startedAt - 1000 + DAY_MS, usageCount: 0, expiryNotified: false, expiryAcknowledged: false,
  muted: false, privateKey: KEY, relays: ['wss://link-only.example'], makerPubkey: A, ...over,
});

let counter = 0;
/** A legacy request of an old client: the rumor the library unwraps and the kind-1059 wrap that carried it. */
function legacyRequest(n: number, over: { requester?: string; name?: string; requesterName?: string } = {}): { rumor: Rumor; wrap: NostrEvent } {
  counter += 1;
  // the tag makes every request a distinct rumor; the id is the canonical hash (the forwarded copy is re-hashed by the receiver)
  const fields = {
    pubkey: over.requester ?? REQUESTER, kind: APP_INBOX_KINDS.joinRequest, created_at: Math.floor(Date.now() / 1000), tags: [['t', String(counter)]] as string[][],
    content: JSON.stringify({ type: 'join_request', nonce: nonce(n), name: 'Club', requesterName: over.requesterName ?? 'Rae' }),
  };
  const rumor = Object.freeze({ id: getEventHash(fields), ...fields }) as Rumor;
  const wrap = Object.freeze({ id: (counter + 10_000).toString(16).padStart(64, '0'), pubkey: 'ab'.repeat(32), kind: 1059, created_at: rumor.created_at, tags: [['p', A]], content: 'sealed-for-the-maker', sig: 'cd'.repeat(64) }) as unknown as NostrEvent;
  return { rumor, wrap };
}

beforeEach(async () => {
  for (const account of [A, B, C]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllLinkKeySeen();
});

type Harness = ReturnType<typeof setup>;
async function ready(opts: Parameters<typeof setup>[0]) {
  const t = setup(opts);
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  return t;
}
const finish = async (t: Harness) => { await t.session.dispose(); t.jobs.dispose(); };
const settle = async (t: Harness) => { await t.jobs.idle(); await t.session.handoverSync.idle(); await t.jobs.idle(); };
const forwardsTo = (t: Harness, to: string) => t.wraps.filter((w) => w.to === to && w.rumor.kind === APP_INBOX_KINDS.adminChannel).map((w) => JSON.parse(w.rumor.content) as AdminMessage).filter((m): m is RequestForwardedMessage => m.type === 'request-forwarded');
const reasons = (t: Harness) => (t.deps.onError as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(([error]) => (error as { code?: string }).code);

describe('the link maker forwards a legacy admin= request (AC-COMPAT-2)', () => {
  it('stores its own row as before, then forwards { groupId, nonce, seal, rumor } to the OTHER admin only; a co-admin then sees the request', async () => {
    const maker = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(makerLink(1));
    const { rumor, wrap } = legacyRequest(1);
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    // the maker's own behaviour is exactly as before the epic
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.eventId)).toEqual([rumor.id]);
    await settle(maker);

    expect(maker.wraps.map((w) => w.to)).toEqual([B]);
    const [forwarded] = forwardsTo(maker, B);
    expect(forwarded).toMatchObject({ type: 'request-forwarded', groupId: GROUP, nonce: nonce(1) });
    expect(forwarded.rumor).toMatchObject({ id: rumor.id, pubkey: REQUESTER, kind: APP_INBOX_KINDS.joinRequest, content: rumor.content });
    expect(forwarded.seal).toMatchObject({ id: wrap.id, kind: 1059 });
    expect(forwarded).not.toHaveProperty('link');
    expect(JSON.stringify(forwarded)).not.toContain(KEY);
    expect(maker.group.send).not.toHaveBeenCalled();
    const wire = maker.wraps[0];
    await finish(maker);

    // The co-admin B (replicated record, maker A) receives it through its real inbound handler.
    await clearAllInviteLinks();
    await clearAllPendingJoinRequests();
    const co = await ready({ own: B, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: B, makerPubkey: A }));
    expect(await co.session.visiblePendingRequests(GROUP)).toEqual([]);
    const bell = useUnreadCounts().joinRequests[GROUP] ?? 0;
    await co.deliver(A, JSON.parse(wire.rumor.content) as AdminMessage, wire.rumor.id);
    expect(await co.session.visiblePendingRequests(GROUP)).toMatchObject([{ pubkeyHex: REQUESTER, nonce: nonce(1), nickname: 'Rae', eventId: rumor.id }]);
    expect(useUnreadCounts().joinRequests[GROUP] ?? 0).toBe(bell + 1);
    // a re-delivery (the forwarder resends, the library redelivers) adds no second row and no second bell
    await co.deliver(A, JSON.parse(wire.rumor.content) as AdminMessage, `${wire.rumor.id}-again`);
    expect(await co.session.visiblePendingRequests(GROUP)).toHaveLength(1);
    expect(useUnreadCounts().joinRequests[GROUP] ?? 0).toBe(bell + 1);
    await finish(co);
  });

  it('a maker that comes online LATER forwards then: the co-admin sees the request once the maker processed it', async () => {
    const { rumor, wrap } = legacyRequest(1);
    // (the request sat in the maker's inbox while it was offline; its first session now handles it)
    const maker = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(makerLink(1));
    expect(forwardsTo(maker, B)).toEqual([]);
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    await settle(maker);
    expect(forwardsTo(maker, B)).toHaveLength(1);
    await finish(maker);
  });

  it('a request handled while the maker\'s session is still starting (its group not attached yet) is forwarded once the group attaches', async () => {
    const maker = setup({ own: A, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(makerLink(1));
    const { rumor, wrap } = legacyRequest(1);
    // the inbox backlog of the starting session is processed BEFORE the group attached
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    await settle(maker);
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.eventId)).toEqual([rumor.id]);
    expect(forwardsTo(maker, B)).toEqual([]);

    await maker.session.syncOverlay(maker.group as unknown as MarmotGroup);
    await settle(maker);
    expect(forwardsTo(maker, B)).toHaveLength(1);
    expect(forwardsTo(maker, B)[0].rumor.id).toBe(rumor.id);
    // and a later admin-list change does not forward it again
    maker.roster.admins = [A, B, C];
    maker.roster.members = [A, B, C];
    await maker.session.syncOverlay(maker.group as unknown as MarmotGroup);
    await settle(maker);
    expect(forwardsTo(maker, B)).toHaveLength(1);
    await finish(maker);
  });

  it('a forward started from inside the library frame is deferred until the frame closed (a send inside it would be rejected reentrant)', async () => {
    const frame = { live: false };
    const maker = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, frame });
    await saveInviteLink(makerLink(1));
    const { rumor, wrap } = legacyRequest(1);
    frame.live = true;
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    frame.live = false;
    await settle(maker);
    expect(forwardsTo(maker, B)).toHaveLength(1);
    await finish(maker);
  });

  it('a failing delivery never undoes the maker\'s row or rejects the legacy handler (AC-HAND-6); the failure is a reason code', async () => {
    const maker = await ready({ own: A, roster: { admins: [A, B], members: [A, B] }, failTo: new Set([B]) });
    await saveInviteLink(makerLink(1));
    const { rumor, wrap } = legacyRequest(1);
    await expect(maker.session.inboxHandlers.joinRequest(rumor, wrap)).resolves.toBeUndefined();
    await settle(maker);
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.eventId)).toEqual([rumor.id]);
    expect(forwardsTo(maker, B)).toEqual([]);
    expect(reasons(maker)).toContain('publish-refused');
    await finish(maker);
  });

  it('OVERSIZE: a request whose forward would exceed MAX_ADMIN_MESSAGE_BYTES is not forwarded; the maker keeps and can decide its own row; a reason code is reported', async () => {
    const maker = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(makerLink(1));
    const { rumor, wrap } = legacyRequest(1, { requesterName: 'x'.repeat(30_000) });
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    await settle(maker);
    expect(maker.wraps).toEqual([]);
    expect(reasons(maker)).toContain('forward-too-large');
    const rows = await maker.session.visiblePendingRequests(GROUP);
    expect(rows.map((r) => r.eventId)).toEqual([rumor.id]);
    await finish(maker);
  });
});

describe('what is NOT forwarded', () => {
  it.each([
    ['a legacy record (no key, no maker recorded)', { privateKey: undefined, relays: undefined, makerPubkey: undefined }],
    ['a keyless record that names this account as its maker (the key check alone decides)', { privateKey: undefined, relays: undefined }],
  ] as const)('a request to an OLD-FORMAT link (no key): %s behaves exactly as before - the maker\'s row, no admin-channel message, no error (AC-COMPAT-1)', async (_name, over) => {
    const maker = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(makerLink(1, over));
    const { rumor, wrap } = legacyRequest(1);
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    await settle(maker);
    expect((await loadAllPendingJoinRequests(A)).map((r) => r.eventId)).toEqual([rumor.id]);
    expect(maker.wraps).toEqual([]);
    expect(maker.deps.onError).not.toHaveBeenCalled();
    await finish(maker);
  });

  it.each([
    ['a link the maker muted (its own rule rejected it)', { muted: true }],
    ['an expired link', { createdAt: startedAt - 3 * DAY_MS, expiresAt: startedAt - DAY_MS }],
  ] as const)('%s: no row, so nothing is forwarded', async (_name, over) => {
    const maker = await ready({ own: A, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(makerLink(1, over));
    const { rumor, wrap } = legacyRequest(1);
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    await settle(maker);
    expect(await loadAllPendingJoinRequests(A)).toEqual([]);
    expect(maker.wraps).toEqual([]);
    await finish(maker);
  });

  it('a request on a link ANOTHER admin made (this account is only the receiver of a replicated record) is not forwarded: only the maker forwards', async () => {
    const t = await ready({ own: B, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: B, makerPubkey: A }));
    const { rumor, wrap } = legacyRequest(1);
    await t.session.inboxHandlers.joinRequest(rumor, wrap);
    await settle(t);
    expect((await loadAllPendingJoinRequests(B)).map((r) => r.eventId)).toEqual([rumor.id]);
    expect(t.wraps).toEqual([]);
    await finish(t);
  });

  it('a demoted maker (no active admin of the group) forwards nothing', async () => {
    const maker = await ready({ own: A, roster: { admins: [B], members: [A, B] } });
    await saveInviteLink(makerLink(1));
    const { rumor, wrap } = legacyRequest(1);
    await maker.session.inboxHandlers.joinRequest(rumor, wrap);
    await settle(maker);
    expect(maker.wraps).toEqual([]);
    await finish(maker);
  });
});

describe('the receiver applies a forward only under AC-SEC-10', () => {
  const forward = (over: Partial<RequestForwardedMessage> = {}, n = 1): RequestForwardedMessage => {
    const { rumor, wrap } = legacyRequest(n);
    return {
      type: 'request-forwarded', groupId: GROUP, nonce: nonce(n),
      seal: { id: wrap.id, pubkey: wrap.pubkey, created_at: wrap.created_at, kind: 1059, tags: wrap.tags.map((t) => [...t]), content: wrap.content },
      rumor: { id: rumor.id, pubkey: rumor.pubkey, created_at: rumor.created_at, kind: rumor.kind, tags: rumor.tags.map((tag) => [...tag]), content: rumor.content }, ...over,
    };
  };
  async function coAdmin(roster = { admins: [A, B, C], members: [A, B, C] }) {
    const t = await ready({ own: B, roster });
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: B, makerPubkey: A }));
    return t;
  }

  it('the maker (a current admin) forwarding a request of a link of this group creates exactly one pending row', async () => {
    const t = await coAdmin();
    await t.deliver(A, forward(), 'f-1');
    expect(await loadAllPendingJoinRequests(B)).toHaveLength(1);
    await finish(t);
  });

  it('a forward from an admin who is NOT the link\'s maker creates no pending row (AC-SEC-10), whatever link context it carries', async () => {
    const t = await coAdmin();
    await t.deliver(C, forward({ link: { nonce: nonce(1), createdAt: startedAt, expiresAt: startedAt + 1000, makerPubkey: C, privateKey: KEY, relays: ['wss://x.example'] } }), 'f-c');
    expect(await loadAllPendingJoinRequests(B)).toEqual([]);
    await finish(t);
  });

  it('a forward from a member that is no admin is parked by the inbound handler and never applied', async () => {
    const t = await coAdmin({ admins: [B], members: [A, B] });
    await t.deliver(A, forward(), 'f-nonadmin-maker');
    expect(await loadAllPendingJoinRequests(B)).toEqual([]);
    await finish(t);
  });

  it('a nonce the receiver does not know, and a nonce that maps to another group, create no row', async () => {
    const t = await coAdmin();
    await t.deliver(A, forward({}, 99), 'f-unknown');
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(5), groupId: 'other-group', receiverPubkey: B, makerPubkey: A }));
    await t.deliver(A, forward({ nonce: nonce(5) }, 5), 'f-other-group');
    expect(await loadAllPendingJoinRequests(B)).toEqual([]);
    await finish(t);
  });

  it('a link record of ANOTHER local account (the store is shared) is no link of this account: nothing is applied', async () => {
    const t = await ready({ own: B, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: C, makerPubkey: A }));
    await t.deliver(A, forward(), 'f-foreign');
    expect(await loadAllPendingJoinRequests(B)).toEqual([]);
    await finish(t);
  });

  it('a forward whose rumor id is not the hash of the rumor creates no row (forged or altered rumor)', async () => {
    const t = await coAdmin();
    const base = forward();
    await t.deliver(A, { ...base, rumor: { ...base.rumor, id: 'a1'.repeat(32) } }, 'f-forged-id');
    await t.deliver(A, { ...base, rumor: { ...base.rumor, pubkey: 'ab'.repeat(32) } }, 'f-altered');
    expect(await loadAllPendingJoinRequests(B)).toEqual([]);
    await t.deliver(A, base, 'f-genuine');
    expect(await loadAllPendingJoinRequests(B)).toHaveLength(1);
    await finish(t);
  });

  it('a malformed rumor (wrong kind, another nonce than the message, not JSON) creates no row and never throws', async () => {
    const t = await coAdmin();
    const base = forward();
    await t.deliver(A, { ...base, rumor: { ...base.rumor, kind: 14 } }, 'f-kind');
    await t.deliver(A, { ...base, rumor: { ...base.rumor, content: 'hello' } }, 'f-content');
    await t.deliver(A, { ...base, rumor: { ...base.rumor, content: JSON.stringify({ type: 'join_request', nonce: nonce(2), name: 'x' }) } }, 'f-nonce');
    expect(await loadAllPendingJoinRequests(B)).toEqual([]);
    await finish(t);
  });
});

describe('AC-RECV-6: a forwarded request gets the SAME validation as a legacy one', () => {
  /** Runs the same request through both entries against the same prepared state of a co-admin; resolves whether a row was stored. */
  async function outcomeOf(path: 'legacy' | 'forwarded', prepare: (t: Harness) => Promise<void>): Promise<boolean> {
    await clearAllInviteLinks();
    await clearAllPendingJoinRequests();
    const t = await ready({ own: B, roster: { admins: [A, B], members: [A, B] } });
    await saveInviteLink(buildCoAdminLink({ nonce: nonce(1), groupId: GROUP, receiverPubkey: B, makerPubkey: A }));
    await prepare(t);
    const before = (await loadAllPendingJoinRequests(B)).length;
    const { rumor, wrap } = legacyRequest(1);
    if (path === 'legacy') await t.session.inboxHandlers.joinRequest(rumor, wrap);
    else {
      await t.deliver(A, {
        type: 'request-forwarded', groupId: GROUP, nonce: nonce(1),
        seal: { id: wrap.id, pubkey: wrap.pubkey, created_at: wrap.created_at, kind: 1059, tags: [], content: wrap.content },
        rumor: { id: rumor.id, pubkey: rumor.pubkey, created_at: rumor.created_at, kind: rumor.kind, tags: rumor.tags.map((tag) => [...tag]), content: rumor.content },
      }, `parity-${rumor.id}`);
    }
    const stored = (await loadAllPendingJoinRequests(B)).length > before;
    await finish(t);
    return stored;
  }

  const states: Array<[string, (t: Harness) => Promise<void>, boolean]> = [
    ['an ordinary request', async () => undefined, true],
    ['a link this admin muted', async () => { await updateInviteLinkMuted(nonce(1), true); }, false],
    ['a deleted link (deletion tombstone)', async (t) => { await t.session.tombstoneStore.add({ kind: 'deleted', groupId: GROUP, nonce: nonce(1), expiresAt: startedAt + DAY_MS - 5000 }); }, false],
    ['a requester this admin denied on this link', async (t) => { await t.session.tombstoneStore.add({ kind: 'denied', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, expiresAt: startedAt + DAY_MS - 5000 }); }, false],
    ['a requester who already is a member', async (t) => { t.roster.members = [A, B, REQUESTER]; await t.session.syncOverlay(t.group as unknown as MarmotGroup); await t.jobs.idle(); }, false],
    ['a request of this requester that is already pending (dedupe)', async () => { await putPendingJoinRequest(B, { pubkeyHex: REQUESTER, nonce: nonce(1), groupId: GROUP, receivedAt: Date.now(), eventId: 'older-row' }); }, false],
    ['a full pending list (50 requests of this group)', async () => {
      for (let i = 0; i < 50; i += 1) await putPendingJoinRequest(B, { pubkeyHex: i.toString(16).padStart(64, '0'), nonce: nonce(1), groupId: GROUP, receivedAt: Date.now(), eventId: `row-${i}` });
    }, false],
  ];
  it.each(states)('same outcome through both entries: %s', async (_name, prepare, expected) => {
    const legacy = await outcomeOf('legacy', prepare);
    const forwarded = await outcomeOf('forwarded', prepare);
    expect({ legacy, forwarded }).toEqual({ legacy: expected, forwarded: expected });
  });
});
