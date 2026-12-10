// @vitest-environment node
/**
 * S7 in the REAL per-account session (`createGroupSessionMembership` over fake-indexeddb; only the library client and the
 * relay transport are doubled): the approving admin's production approval issues the link-key-signed proof through the
 * real link store and the real inbox sender (AC-JOIN-1), the requester's registered inbox handler persists a genuine proof
 * on the real outbound record, and the expired-link decision of S4 holds end to end.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools/pure';
import { hexToBytes } from 'nostr-tools/utils';
import type { Rumor } from '@941design/nostr-events/event';

vi.mock('react', () => ({ useSyncExternalStore: (_s: unknown, g: () => unknown) => g() }));
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k), clear: () => memory.clear() },
  writable: true,
});

const { clearAllInviteLinks, saveInviteLink, DAY_MS } = await import('@/src/lib/marmot/inviteLinkStorage');
const { clearAllPendingJoinRequests, loadAllPendingJoinRequests } = await import('@/src/lib/marmot/joinRequestStorage');
const { deleteGroup } = await import('@/src/lib/marmot/groupStorage');
const { clearLinkAdmissionStateForGroup } = await import('@/src/lib/marmot/linkAdmission/admissionStateWipe');
const { clearAllOutboundJoinRequests, loadOutboundJoinRequest, saveOutboundJoinRequest } = await import('@/src/lib/marmot/outboundJoinRequests');
const { APP_INBOX_KINDS } = await import('@/src/lib/marmot/kinds');
const { parseAdmissionProofContent, signAdmissionProof, buildAdmissionProofContent, verifyAdmissionProof } = await import('@/src/lib/marmot/linkAdmission/admissionProof');
const { A, B, GROUP, setup } = await import('./helpers/sessionHarness');
const { buildCoAdminLink } = await import('./helpers/coAdminLink');

const R1 = '11'.repeat(32);
const NONCE = '00000000000000000000000000000001';
const LINK_PRIVATE = '34'.repeat(32); // the key `buildCoAdminLink` replicates
const LINK_PUBLIC = getPublicKey(hexToBytes(LINK_PRIVATE));
const LINK_PUBKEY_OF_REQUEST = '12'.repeat(32);

const candidate = (requester: string) => ({ id: 'cc'.repeat(32), kind: 30443, pubkey: requester, created_at: 1, content: '', tags: [], sig: '' });

beforeEach(async () => {
  for (const account of [A, B]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllOutboundJoinRequests();
  memory.clear();
});

/** `afterRequest`: the link as it stands when the admin approves, after the request was received while the link was live. */
async function approver(linkOver: Partial<ReturnType<typeof buildCoAdminLink>> | 'keyless' = {}, afterRequest: Record<string, unknown> | undefined = undefined, frame?: { live: boolean }) {
  const edge = { lookup: { lookup: vi.fn(async (requester: string) => ({ ok: true as const, candidates: [candidate(requester)], relays: [] })) }, isUsableCandidate: () => true };
  const t = setup({ keyPackageEdge: edge as never, ...(frame ? { frame } : {}) });
  const built = buildCoAdminLink({ nonce: NONCE, groupId: GROUP, receiverPubkey: A, makerPubkey: B });
  const link = linkOver === 'keyless' ? { ...built, privateKey: undefined, relays: undefined } : { ...built, ...linkOver };
  await saveInviteLink(link as never);
  await t.session.syncOverlay(t.group as never);
  await t.jobs.idle();
  t.group.invite.mockImplementation(async () => { t.roster.members = [...t.roster.members, R1]; return [{ status: 'delivered' }]; });
  await t.session.joinRequestAcceptance.acceptViaLinkKey({ eventId: 'e1', requester: R1, nonce: NONCE }, LINK_PUBKEY_OF_REQUEST);
  const [row] = await loadAllPendingJoinRequests(A);
  if (afterRequest) await saveInviteLink({ ...link, ...afterRequest } as never);
  return { ...t, row };
}
const proofWraps = (t: Awaited<ReturnType<typeof approver>>) => t.wraps.filter((w) => w.rumor.kind === APP_INBOX_KINDS.admissionProof);
const finish = async (t: Awaited<ReturnType<typeof approver>>) => { await t.session.dispose(); t.jobs.dispose(); };

describe('AC-JOIN-1 (real session): the approving admin sends the requester a link-key-signed proof', () => {
  it('one gift-wrapped kind-21066 rumor, authored by the approver, addressed to the requester, signed by the link key over (nonce, R, approver, group)', async () => {
    const t = await approver();
    expect(await t.session.approveJoinRequest(t.row)).toMatchObject({ ok: true, kind: 'invited' });
    const wraps = proofWraps(t);
    expect(wraps).toHaveLength(1);
    const [{ to, rumor }] = wraps;
    expect(to).toBe(R1);
    expect(rumor.pubkey).toBe(A);
    expect(rumor.tags).toEqual([['p', R1]]);
    const proof = parseAdmissionProofContent(rumor.content);
    expect(proof).toEqual({ nonce: NONCE, requester: R1, approver: A, groupId: GROUP, sig: expect.stringMatching(/^[0-9a-f]{128}$/) });
    expect(verifyAdmissionProof(proof, LINK_PUBLIC)).toBe(true);
    expect(rumor.content).not.toContain(LINK_PRIVATE);
    await finish(t);
  });

  it('is sent even while the Add has not landed in the approver\'s own state yet (the Welcome is already out)', async () => {
    const t = await approver();
    t.group.invite.mockImplementation(async () => [{ status: 'delivered' }]);
    expect(await t.session.approveJoinRequest(t.row)).toMatchObject({ ok: true, kind: 'invited' });
    expect(proofWraps(t)).toHaveLength(1);
    await finish(t);
  });

  it('the proof is sent from the approval job, never from inside a library frame: with the frame guard armed, nothing is sent until the frame closes', async () => {
    const frame = { live: false };
    const t = await approver({}, undefined, frame);
    frame.live = true; // a library frame is open: a send now would be refused as reentrant, and the job waits for it to close
    const approving = t.session.approveJoinRequest(t.row);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(proofWraps(t)).toEqual([]);
    frame.live = false;
    expect(await approving).toMatchObject({ ok: true, kind: 'invited' });
    expect(proofWraps(t)).toHaveLength(1);
    expect(t.deps.onError).not.toHaveBeenCalled();
    await finish(t);
  });
});

describe('no proof when the approver may not or need not sign', () => {
  it('expired link (S4 decision): the key is no longer held at expiry, so the approval sends no proof and still succeeds', async () => {
    // the request was received while the link was live; the approval happens after it expired (AC-RECV-8: the row stays approvable)
    const t = await approver({}, { createdAt: Date.now() - 2 * DAY_MS, expiresAt: Date.now() - 1000 });
    expect(await t.session.approveJoinRequest(t.row)).toMatchObject({ ok: true, kind: 'invited' });
    expect(proofWraps(t)).toEqual([]);
    expect(t.deps.onError).not.toHaveBeenCalled();
    await finish(t);
  });

  it('expired-record stub (the key was dropped): no proof', async () => {
    const t = await approver({}, { expiredStub: true, privateKey: undefined, relays: undefined });
    await t.session.approveJoinRequest(t.row);
    expect(proofWraps(t)).toEqual([]);
    await finish(t);
  });

  it('legacy keyless record: no proof (the admin= flow needs none)', async () => {
    const t = await approver('keyless');
    expect(await t.session.approveJoinRequest(t.row)).toMatchObject({ ok: true, kind: 'invited' });
    expect(proofWraps(t)).toEqual([]);
    await finish(t);
  });

  it('already-member (another admin\'s Add won): this admin sends no proof, that admin sends its own', async () => {
    const t = await approver();
    t.roster.members = [...t.roster.members, R1]; // the requester already holds a leaf
    expect(await t.session.approveJoinRequest(t.row)).toEqual({ ok: true, kind: 'already-member' });
    expect(proofWraps(t)).toEqual([]);
    await finish(t);
  });

  it('a failed delivery is reported by reason code and never fails the approval', async () => {
    const t = await approver();
    const send = t.deps.handle.client.extensions.sendInboxRumor;
    t.deps.handle.client.extensions.sendInboxRumor = (async (input: { rumor: Rumor }) => {
      if (input.rumor.kind === APP_INBOX_KINDS.admissionProof) throw Object.assign(new Error('relay refused ' + LINK_PRIVATE), { code: 'publish-failed' });
      return send(input as never);
    }) as never;
    expect(await t.session.approveJoinRequest(t.row)).toMatchObject({ ok: true, kind: 'invited' });
    const errors = (t.deps.onError as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(errors.some((e) => e.includes('admission proof not issued: publish-failed'))).toBe(true);
    expect(errors.join('|')).not.toContain(LINK_PRIVATE);
    await finish(t);
  });
});

describe('the registered inbox handler (requester side, real outbound record)', () => {
  const rumorOf = (author: string, content: string, id = 'p1') => ({ id, pubkey: author, kind: APP_INBOX_KINDS.admissionProof, content, created_at: 1, tags: [['p', A]] }) as Rumor;
  const record = (over: Record<string, unknown> = {}) => ({ nonce: NONCE, accountPubkey: A, adminPubkeyHex: 'd4'.repeat(32), linkPubkey: LINK_PUBLIC, groupName: 'Club', sentAt: Date.now() - 1000, ...over });
  const proof = (over: Record<string, unknown> = {}) => signAdmissionProof({ privateKey: LINK_PRIVATE, nonce: NONCE, requester: A, approver: B, groupId: GROUP, ...over });

  it('session.inboxHandlers.admissionProof persists a genuine proof on the own outbound record', async () => {
    const t = setup();
    expect(typeof t.session.inboxHandlers.admissionProof).toBe('function');
    await saveOutboundJoinRequest(record());
    await t.session.inboxHandlers.admissionProof(rumorOf(B, buildAdmissionProofContent(proof())), {} as never);
    expect((await loadOutboundJoinRequest(A, NONCE))?.admissionProofs).toEqual([proof_equal()]);
    await t.session.dispose();
    t.jobs.dispose();

    function proof_equal() { return expect.objectContaining({ nonce: NONCE, requester: A, approver: B, groupId: GROUP }); }
  });

  it('drops a forged signature, a foreign nonce and a relayed proof without storing anything or throwing', async () => {
    const t = setup();
    await saveOutboundJoinRequest(record());
    const handler = t.session.inboxHandlers.admissionProof;
    await handler(rumorOf(B, buildAdmissionProofContent({ ...proof(), sig: 'ab'.repeat(64) })), {} as never);
    await handler(rumorOf(B, buildAdmissionProofContent(proof({ nonce: 'fedcba9876543210fedcba9876543210' }))), {} as never);
    await handler(rumorOf('c3'.repeat(32), buildAdmissionProofContent(proof())), {} as never); // author is not the approver
    await handler(rumorOf(B, 'not json'), {} as never);
    expect((await loadOutboundJoinRequest(A, NONCE))?.admissionProofs).toBeUndefined();
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a session that lost its lease rejects the write (the library redelivers) instead of storing under the old account', async () => {
    const t = setup();
    await saveOutboundJoinRequest(record());
    t.loseLease();
    await expect(t.session.inboxHandlers.admissionProof(rumorOf(B, buildAdmissionProofContent(proof())), {} as never)).rejects.toThrow();
    expect((await loadOutboundJoinRequest(A, NONCE))?.admissionProofs).toBeUndefined();
    await t.session.dispose();
    t.jobs.dispose();
  });
});

describe('requester wiring through the REAL session: proof -> correlation -> accept, in either order', () => {
  let ruleSeq = 0; // rumor ids are deduplicated by the persisted context store, so each test sends a fresh one
  const WELCOME_GROUP = 'cd'.repeat(32); // the invite context validates group ids as hex
  const SPONSOR = B; // a co-admin: not the URL's admin=
  const MAKER = 'd4'.repeat(32);
  const pendingInvitation = { id: 'inv-1', groupId: WELCOME_GROUP, sponsorAccount: SPONSOR, sponsors: [SPONSOR], keyPackageRef: 'kp-1', receivedAt: Date.now() };
  const proof = () => signAdmissionProof({ privateKey: LINK_PRIVATE, nonce: NONCE, requester: A, approver: SPONSOR, groupId: WELCOME_GROUP });
  const proofRumor = () => ({ id: 'proof-1', pubkey: SPONSOR, kind: APP_INBOX_KINDS.admissionProof, content: buildAdmissionProofContent(proof()), created_at: 1, tags: [['p', A]] }) as Rumor;

  async function requester() {
    const t = setup();
    const invitations = t.deps.handle.client.invitations as unknown as Record<string, unknown>;
    const state = { list: [] as Array<typeof pendingInvitation>, accepts: [] as string[], joined: false };
    invitations.pending = async () => (state.joined ? [] : [...state.list]);
    invitations.outcome = async (id: string) => (state.joined && id === pendingInvitation.id ? { status: 'joined', groupId: WELCOME_GROUP, via: 'adoption' } : { status: state.list.some((i) => i.id === id) ? 'pending' : 'unknown' });
    invitations.accept = async (id: string) => { state.accepts.push(id); state.joined = true; return { ...t.group, id: WELCOME_GROUP }; };
    await saveOutboundJoinRequest({ nonce: NONCE, accountPubkey: A, adminPubkeyHex: MAKER, linkPubkey: LINK_PUBLIC, groupName: 'Club', sentAt: Date.now() - 5000 });
    await t.session.start();
    const welcome = async () => {
      state.list = [{ ...pendingInvitation, receivedAt: Date.now() }];
      t.session.onInboxDisposition({ kind: 'pending' });
      await t.jobs.idle();
      // the sponsor's invite context names the group (what the approver's invite sends next to the Welcome)
      await t.session.inboxHandlers.inviteContext({ id: `ctx-${++ruleSeq}`, pubkey: SPONSOR, kind: APP_INBOX_KINDS.inviteContext, content: JSON.stringify({ groupId: WELCOME_GROUP, name: 'Club' }), created_at: 1, tags: [] } as Rumor, {} as never);
      t.session.onInboxDisposition({ kind: 'pending' });
      await t.jobs.idle();
    };
    return { ...t, state, welcome };
  }

  it('Welcome first: pending and not accepted; the proof delivered to the session\'s real handler triggers the correlation and the join', async () => {
    const t = await requester();
    await t.welcome();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await t.jobs.idle();
    expect(t.state.accepts).toEqual([]); // no proof yet: manual invitation
    await t.session.inboxHandlers.admissionProof(proofRumor(), {} as never);
    await vi.waitFor(() => expect(t.state.accepts).toEqual(['inv-1']), { timeout: 2000 });
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('proof first: the stored proof is found by the session\'s link-key candidate loader when the Welcome arrives', async () => {
    const t = await requester();
    await t.session.inboxHandlers.admissionProof(proofRumor(), {} as never);
    expect((await loadOutboundJoinRequest(A, NONCE))?.admissionProofs).toHaveLength(1);
    expect(t.state.accepts).toEqual([]);
    await t.welcome();
    await vi.waitFor(() => expect(t.state.accepts).toEqual(['inv-1']), { timeout: 2000 });
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('a Welcome from a co-admin with no proof is never accepted through the session', async () => {
    const t = await requester();
    await t.welcome();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await t.jobs.idle();
    expect(t.state.accepts).toEqual([]);
    await t.session.dispose();
    t.jobs.dispose();
  });
});
