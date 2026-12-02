// @vitest-environment node
/**
 * requestForwarding.ts (S5; AC-COMPAT-1, AC-COMPAT-2, AC-SEC-10, AC-RECV-6): the maker-side forwarder of legacy `admin=`
 * requests and the AC-SEC-10 receiver, over injected ports. The production wiring (the real legacy inbox handler, the real
 * acceptance core, the real inbound chain) is pinned in `requestForwarding.session.test.ts`.
 */
import type { NostrEvent, Rumor } from '@941design/nostr-events/event';
import { getEventHash } from 'nostr-tools/pure';
import { describe, expect, it, vi } from 'vitest';
import type { InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { JOIN_REQUEST_KIND, type AcceptRequestResult } from '@/src/lib/marmot/joinRequestHandler';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';
import { MAX_ADMIN_MESSAGE_BYTES, adminMessageByteLength, type AdminMessage, type RequestForwardedMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import type { AdminInboundForwarded } from '@/src/lib/marmot/linkAdmission/adminChannelInbound';
import { createForwardedRequestReceiver, createLegacyRequestForwarder, type ForwardingDecision } from '@/src/lib/marmot/linkAdmission/requestForwarding';

const MAKER = 'aa'.repeat(32);
const CO_ADMIN = 'bb'.repeat(32);
const REQUESTER = 'dd'.repeat(32);
const GROUP = 'group-1';
const KEY = 'e1'.repeat(32);
const nonce = (n: number) => n.toString(16).padStart(32, '0');

function link(over: Partial<InviteLink> = {}): InviteLink {
  return { nonce: nonce(1), groupId: GROUP, ownerPubkey: MAKER, createdAt: 1, expiresAt: 2, usageCount: 0, expiryNotified: false, expiryAcknowledged: false, muted: false, privateKey: KEY, relays: ['wss://r.example'], makerPubkey: MAKER, ...over };
}
function rumorOf(over: Partial<Rumor> & { content?: string } = {}): Rumor {
  return Object.freeze({
    id: 'a1'.repeat(32), pubkey: REQUESTER, kind: JOIN_REQUEST_KIND, created_at: 1_700_000_000, tags: [] as string[][],
    content: JSON.stringify({ type: 'join_request', nonce: nonce(1), name: 'Club', requesterName: 'Rae' }), ...over,
  }) as Rumor;
}
const wrapOf = (): NostrEvent => Object.freeze({ id: 'c3'.repeat(32), pubkey: 'ee'.repeat(32), kind: 1059, created_at: 1_700_000_100, tags: [['p', MAKER]], content: 'ciphertext', sig: 'f4'.repeat(64) }) as unknown as NostrEvent;
/** The canonical id of the forwarded rumor of `forwardedOf` (the receiver recomputes it). */
const RUMOR_ID = getEventHash({ pubkey: REQUESTER, created_at: 1, kind: JOIN_REQUEST_KIND, tags: [], content: rumorOf().content });
const rowOf = (over: Partial<PendingJoinRequest> = {}): PendingJoinRequest => ({ pubkeyHex: REQUESTER, nonce: nonce(1), groupId: GROUP, receivedAt: 1, nickname: 'Rae', eventId: 'a1'.repeat(32), ...over });

describe('sender: the maker forwards a legacy request (AC-COMPAT-2)', () => {
  function harness(over: { link?: InviteLink | undefined; rows?: PendingJoinRequest[]; admin?: boolean | undefined; inner?: () => Promise<void>; send?: (m: AdminMessage) => Promise<unknown> } = {}) {
    const sent: AdminMessage[] = [];
    const errors: Array<string | undefined> = [];
    const decisions: ForwardingDecision[] = [];
    const deferred: Array<() => Promise<void>> = [];
    const order: string[] = [];
    const forwarder = createLegacyRequestForwarder({
      ownPubkey: MAKER,
      links: { get: async () => ('link' in over ? over.link : link()) },
      requests: { loadAll: async () => over.rows ?? [rowOf()] },
      channel: { send: async (_g, message) => { sent.push(message); return (over.send ? over.send(message) : { outcomes: [{ recipient: CO_ADMIN, status: 'delivered' }] }) as never; } },
      isActiveAdmin: () => ('admin' in over ? over.admin : true),
      defer: (job) => { deferred.push(job); },
      allowed: () => true,
      onError: (error) => { errors.push((error as { code?: string }).code); },
      onDecision: (decision) => decisions.push(decision),
    });
    const inner = vi.fn(async () => { order.push('inner'); await over.inner?.(); });
    const handler = forwarder.wrap(inner);
    const run = async () => { while (deferred.length) await deferred.shift()!(); await forwarder.idle(); };
    return { handler, inner, sent, errors, decisions, deferred, order, run, forwarder };
  }

  it('runs the legacy handler unchanged first, then forwards { groupId, nonce, seal, rumor } outside the handler (deferred), with no link context', async () => {
    const h = harness();
    await h.handler(rumorOf(), wrapOf());
    expect(h.inner).toHaveBeenCalledTimes(1);
    // The handler returned WITHOUT having sent anything: the send is deferred to the session queue.
    expect(h.sent).toEqual([]);
    expect(h.deferred).toHaveLength(1);
    await h.run();
    expect(h.sent).toHaveLength(1);
    const message = h.sent[0] as RequestForwardedMessage;
    expect(message).toMatchObject({ type: 'request-forwarded', groupId: GROUP, nonce: nonce(1) });
    expect(message.rumor).toEqual({ id: 'a1'.repeat(32), pubkey: REQUESTER, kind: JOIN_REQUEST_KIND, created_at: 1_700_000_000, tags: [], content: rumorOf().content });
    expect(message.seal).toMatchObject({ id: 'c3'.repeat(32), kind: 1059, content: 'ciphertext', sig: 'f4'.repeat(64) });
    expect(message).not.toHaveProperty('link');
    expect(JSON.stringify(message)).not.toContain(KEY);
    expect(h.decisions).toEqual([{ side: 'send', outcome: 'forwarded', reason: 'sent' }]);
  });

  it('an old-format link (no key) is NOT forwarded and is no error: the maker behaves exactly as before the epic (AC-COMPAT-1)', async () => {
    const h = harness({ link: link({ privateKey: undefined, relays: undefined }) });
    await h.handler(rumorOf(), wrapOf());
    await h.run();
    expect(h.sent).toEqual([]);
    expect(h.errors).toEqual([]);
    expect(h.decisions).toEqual([{ side: 'send', outcome: 'skipped', reason: 'old-format-link' }]);
    expect(h.inner).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a request the maker\'s own rules rejected left no pending row', { rows: [] as PendingJoinRequest[] }, 'no-pending-row'],
    ['a row of ANOTHER request (different rumor id) is not this request', { rows: [rowOf({ eventId: 'ff'.repeat(32) })] }, 'no-pending-row'],
    ['a record this account did not make (a co-admin\'s replicated record)', { link: link({ makerPubkey: CO_ADMIN }) }, 'not-the-maker'],
    ['a record owned by another local account', { link: link({ ownerPubkey: CO_ADMIN }) }, 'not-the-maker'],
    ['an expired-record stub', { link: { ...link(), privateKey: undefined, relays: undefined, expiredStub: true as const } }, 'old-format-link'],
    ['an unknown nonce', { link: undefined }, 'unknown-link'],
    ['an account that is no active admin of the group', { admin: false }, 'not-admin'],
  ] as const)('does not forward: %s', async (_name, over, reason) => {
    const h = harness(over as never);
    await h.handler(rumorOf(), wrapOf());
    await h.run();
    expect(h.sent).toEqual([]);
    expect(h.decisions.at(-1)).toEqual({ side: 'send', outcome: 'skipped', reason });
  });

  describe('a request handled before its group is attached (an offline maker\'s inbox backlog)', () => {
    it('waits, sends nothing, and is forwarded once the group is known (release)', async () => {
      const state: { admin: boolean | undefined } = { admin: undefined };
      const sent: AdminMessage[] = [];
      const forwarder = createLegacyRequestForwarder({
        ownPubkey: MAKER, links: { get: async () => link() }, requests: { loadAll: async () => [rowOf()] },
        channel: { send: async (_g, message) => { sent.push(message); return { outcomes: [] }; } },
        isActiveAdmin: () => state.admin, defer: (job) => { void job(); }, allowed: () => true, onError: () => undefined,
      });
      await forwarder.wrap(async () => undefined)(rumorOf(), wrapOf());
      await forwarder.idle();
      expect(sent).toEqual([]);
      state.admin = true;
      await forwarder.release('another-group');
      expect(sent).toEqual([]);
      await forwarder.release(GROUP);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ type: 'request-forwarded', groupId: GROUP, nonce: nonce(1) });
      // forwarded once: a second release finds nothing waiting
      await forwarder.release(GROUP);
      expect(sent).toHaveLength(1);
    });

    it('a request whose group never attaches is dropped at the final release, and one for a group that turns out to be no admin group is dropped as well', async () => {
      const state: { admin: boolean | undefined } = { admin: undefined };
      const sent: AdminMessage[] = [];
      const decisions: ForwardingDecision[] = [];
      const forwarder = createLegacyRequestForwarder({
        ownPubkey: MAKER, links: { get: async () => link() }, requests: { loadAll: async () => [rowOf()] },
        channel: { send: async (_g, message) => { sent.push(message); return { outcomes: [] }; } },
        isActiveAdmin: () => state.admin, defer: (job) => { void job(); }, allowed: () => true, onError: () => undefined, onDecision: (d) => decisions.push(d),
      });
      await forwarder.wrap(async () => undefined)(rumorOf(), wrapOf());
      await forwarder.idle();
      await forwarder.release(undefined, true);
      expect(sent).toEqual([]);
      expect(decisions.at(-1)).toEqual({ side: 'send', outcome: 'skipped', reason: 'not-admin' });
      // nothing waits any more
      state.admin = true;
      await forwarder.release();
      expect(sent).toEqual([]);

      state.admin = undefined;
      await forwarder.wrap(async () => undefined)(rumorOf(), wrapOf());
      await forwarder.idle();
      state.admin = false;
      await forwarder.release(GROUP);
      expect(sent).toEqual([]);
    });

    it('the waiting list is bounded (the oldest is dropped) and one request waits once', async () => {
      const state: { admin: boolean | undefined } = { admin: undefined };
      const sent: RequestForwardedMessage[] = [];
      const ids = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(64, '0'));
      const forwarder = createLegacyRequestForwarder({
        ownPubkey: MAKER, links: { get: async () => link() }, requests: { loadAll: async () => ids.map((eventId) => rowOf({ eventId })) },
        channel: { send: async (_g, message) => { sent.push(message as RequestForwardedMessage); return { outcomes: [] }; } },
        isActiveAdmin: () => state.admin, defer: (job) => { void job(); }, allowed: () => true, onError: () => undefined,
      });
      const handler = forwarder.wrap(async () => undefined);
      for (const id of ids) await handler(rumorOf({ id }), wrapOf());
      await handler(rumorOf({ id: ids[119] }), wrapOf());
      await forwarder.idle();
      state.admin = true;
      await forwarder.release(GROUP);
      // exactly the newest 100 are forwarded, each once
      expect(sent.map((m) => m.rumor.id)).toEqual(ids.slice(20));
    });
  });

  it('a rumor that is no join request is passed to the legacy handler and never considered for forwarding', async () => {
    const h = harness();
    await h.handler(rumorOf({ content: 'not json' }), wrapOf());
    await h.handler(rumorOf({ kind: 14 }), wrapOf());
    await h.run();
    expect(h.inner).toHaveBeenCalledTimes(2);
    expect(h.deferred).toHaveLength(0);
    expect(h.sent).toEqual([]);
  });

  it('a rejection of the legacy handler propagates (the library redelivers as before) and nothing is forwarded', async () => {
    const h = harness({ inner: async () => { throw new Error('idb gone'); } });
    await expect(h.handler(rumorOf(), wrapOf())).rejects.toThrow('idb gone');
    await h.run();
    expect(h.sent).toEqual([]);
  });

  it('OVERSIZE: a request whose forwarded message would exceed MAX_ADMIN_MESSAGE_BYTES cannot be split, so it is not forwarded; the maker\'s row is untouched and a reason code is reported', async () => {
    const huge = rumorOf({ content: JSON.stringify({ type: 'join_request', nonce: nonce(1), name: 'Club', requesterName: 'x'.repeat(30_000) }) });
    const h = harness();
    await h.handler(huge, wrapOf());
    await h.run();
    expect(h.sent).toEqual([]);
    expect(h.errors).toEqual(['forward-too-large']);
    expect(h.decisions).toEqual([{ side: 'send', outcome: 'skipped', reason: 'forward-too-large' }]);
    // The same request at normal size is under the bound, so the refusal is about size, not about this rumor.
    const probe: RequestForwardedMessage = { type: 'request-forwarded', groupId: GROUP, nonce: nonce(1), seal: { id: 'x', pubkey: 'y', created_at: 1, kind: 1059, tags: [], content: 'c' }, rumor: { id: 'x', pubkey: 'y', created_at: 1, kind: 21059, tags: [], content: huge.content } };
    expect(adminMessageByteLength(probe)).toBeGreaterThan(MAX_ADMIN_MESSAGE_BYTES);
  });

  it('a request right under the bound IS forwarded (the bound is on the whole message, not a guess)', async () => {
    const h = harness();
    let size = 0;
    for (const pad of [5000, 9000, 11_000, 12_000, 13_000]) {
      const rumor = rumorOf({ content: JSON.stringify({ type: 'join_request', nonce: nonce(1), name: 'Club', requesterName: 'x'.repeat(pad) }) });
      const probe: RequestForwardedMessage = { type: 'request-forwarded', groupId: GROUP, nonce: nonce(1), seal: { id: 'c3'.repeat(32), pubkey: 'ee'.repeat(32), created_at: 1_700_000_100, kind: 1059, tags: [['p', MAKER]], content: 'ciphertext', sig: 'f4'.repeat(64) }, rumor: { id: rumor.id, pubkey: rumor.pubkey, created_at: rumor.created_at, kind: rumor.kind, tags: [], content: rumor.content } };
      if (adminMessageByteLength(probe) <= MAX_ADMIN_MESSAGE_BYTES) { size = pad; await h.handler(rumor, wrapOf()); }
    }
    expect(size).toBeGreaterThan(0);
    await h.run();
    expect(h.sent.length).toBeGreaterThan(0);
  });

  it('a send that fails (refused or per-recipient) is reported by code and never undoes or rejects anything (AC-HAND-6)', async () => {
    const refused = harness({ send: async () => ({ outcomes: [], refused: 'admin-list-unavailable' }) });
    await refused.handler(rumorOf(), wrapOf());
    await refused.run();
    expect(refused.errors).toEqual(['admin-list-unavailable']);

    const partial = harness({ send: async () => ({ outcomes: [{ recipient: CO_ADMIN, status: 'failed', reason: 'publish-refused' }] }) });
    await partial.handler(rumorOf(), wrapOf());
    await partial.run();
    expect(partial.errors).toEqual(['publish-refused']);

    const throwing = harness({ send: async () => { throw new Error(`boom ${KEY}`); } });
    await throwing.handler(rumorOf(), wrapOf());
    await throwing.run();
    expect(throwing.errors).toEqual(['forward-failed']);
  });

  it('rejects a missing dependency or a malformed account at construction', () => {
    const ok = { ownPubkey: MAKER, links: { get: async () => undefined }, requests: { loadAll: async () => [] }, channel: { send: async () => ({ outcomes: [] }) }, isActiveAdmin: () => true, defer: () => undefined, allowed: () => true, onError: () => undefined };
    expect(() => createLegacyRequestForwarder({ ...ok, defer: undefined as never })).toThrow(TypeError);
    expect(() => createLegacyRequestForwarder({ ...ok, requests: undefined as never })).toThrow(TypeError);
    expect(() => createLegacyRequestForwarder({ ...ok, ownPubkey: 'x' })).toThrow(TypeError);
  });
});

describe('receiver: AC-SEC-10', () => {
  const accepted: AcceptRequestResult = { outcome: 'accepted', request: rowOf(), receivedVia: { kind: 'forwarded' } };

  function harness(over: { link?: InviteLink | undefined; admins?: string[]; result?: AcceptRequestResult | Error; allowed?: boolean; ownPubkey?: string } = {}) {
    const accept = vi.fn(async () => { if (over.result instanceof Error) throw over.result; return over.result ?? accepted; });
    const decisions: ForwardingDecision[] = [];
    const receive = createForwardedRequestReceiver({
      ownPubkey: over.ownPubkey ?? CO_ADMIN,
      links: { get: async () => ('link' in over ? over.link : link({ ownerPubkey: CO_ADMIN })) },
      isActiveAdmin: async (_groupId, pubkey) => (over.admins ?? [MAKER, CO_ADMIN]).includes(pubkey),
      acceptance: { acceptForwarded: accept },
      allowed: () => over.allowed ?? true,
      onDecision: (decision) => decisions.push(decision),
    });
    return { receive, accept, decisions };
  }
  const forwardedOf = (over: Partial<RequestForwardedMessage> = {}, author = MAKER): AdminInboundForwarded => ({
    groupId: GROUP, author, sourceId: 'rumor-1', receivedAt: 1,
    message: { type: 'request-forwarded', groupId: GROUP, nonce: nonce(1), seal: { id: 'c3', pubkey: 'ee', created_at: 1, kind: 1059, tags: [], content: 'c' }, rumor: { id: RUMOR_ID, pubkey: REQUESTER, created_at: 1, kind: JOIN_REQUEST_KIND, tags: [], content: rumorOf().content }, ...over },
  });

  it('applies a forward from the link\'s known maker, a current admin, for a link of that group: the core gets the request WITH the group id', async () => {
    const h = harness();
    await h.receive(forwardedOf());
    expect(h.accept).toHaveBeenCalledTimes(1);
    expect(h.accept).toHaveBeenCalledWith({ eventId: RUMOR_ID, requester: REQUESTER, nonce: nonce(1), groupId: GROUP, nickname: 'Rae' });
    expect(h.decisions).toEqual([{ side: 'receive', outcome: 'applied', reason: 'accepted' }]);
  });

  it.each([
    ['an author who is NOT the link\'s maker (a co-admin forwarding)', forwardedOf({}, CO_ADMIN), undefined, 'author-not-maker'],
    ['an author that is a stranger', forwardedOf({}, 'ab'.repeat(32)), undefined, 'author-not-maker'],
    ['the maker who is no current admin any more', forwardedOf(), { admins: [CO_ADMIN] }, 'author-not-admin'],
    ['a nonce this account does not know', forwardedOf(), { link: undefined }, 'unknown-nonce'],
    ['a nonce that maps to ANOTHER group', forwardedOf(), { link: link({ ownerPubkey: CO_ADMIN, groupId: 'group-2' }) }, 'group-mismatch'],
    ['a link record of another local account (the store is shared)', forwardedOf(), { link: link({ ownerPubkey: '99'.repeat(32) }) }, 'foreign-account-link'],
    ['a record whose maker is unknown (legacy)', forwardedOf(), { link: link({ ownerPubkey: CO_ADMIN, makerPubkey: undefined }) }, 'maker-unknown'],
    ['a session that is not writable', forwardedOf(), { allowed: false }, 'not-allowed'],
  ] as const)('drops %s, creating nothing', async (_name, forwarded, over, reason) => {
    const h = harness(over as never);
    await h.receive(forwarded);
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.decisions).toEqual([{ side: 'receive', outcome: 'dropped', reason }]);
  });

  it('the maker check is on the LOCALLY KNOWN maker, not on a field of the message: a forged link context changes nothing', async () => {
    const h = harness({ link: link({ ownerPubkey: CO_ADMIN, makerPubkey: MAKER }) });
    const forged = forwardedOf({ link: { nonce: nonce(1), createdAt: 1, expiresAt: 2, makerPubkey: CO_ADMIN, privateKey: KEY, relays: ['wss://r.example'] } }, CO_ADMIN);
    await h.receive(forged);
    expect(h.accept).not.toHaveBeenCalled();
  });

  it.each([
    ['a rumor of another kind', { rumor: { id: 'a1'.repeat(32), pubkey: REQUESTER, created_at: 1, kind: 14, tags: [], content: rumorOf().content } }],
    ['a rumor whose content is no join request', { rumor: { id: 'a1'.repeat(32), pubkey: REQUESTER, created_at: 1, kind: JOIN_REQUEST_KIND, tags: [], content: 'hello' } }],
    ['a rumor for a DIFFERENT nonce than the message names', { rumor: { id: 'a1'.repeat(32), pubkey: REQUESTER, created_at: 1, kind: JOIN_REQUEST_KIND, tags: [], content: JSON.stringify({ type: 'join_request', nonce: nonce(7), name: 'x' }) } }],
    ['a rumor without a pubkey', { rumor: { id: 'a1'.repeat(32), pubkey: 'nope', created_at: 1, kind: JOIN_REQUEST_KIND, tags: [], content: rumorOf().content } }],
    ['a rumor without an id', { rumor: { id: '', pubkey: REQUESTER, created_at: 1, kind: JOIN_REQUEST_KIND, tags: [], content: rumorOf().content } }],
  ] as const)('drops %s', async (_name, over) => {
    const h = harness();
    await h.receive(forwardedOf(over as never));
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.decisions).toEqual([{ side: 'receive', outcome: 'dropped', reason: 'malformed-rumor' }]);
  });

  it('rejects a forward whose rumor id is not the hash of the rumor (a forged or altered rumor), creating nothing', async () => {
    const h = harness();
    const base = forwardedOf();
    await h.receive({ ...base, message: { ...base.message, rumor: { ...base.message.rumor, id: 'a1'.repeat(32) } } });
    // an altered body under the original id
    await h.receive({ ...base, message: { ...base.message, rumor: { ...base.message.rumor, pubkey: 'ab'.repeat(32) } } });
    await h.receive({ ...base, message: { ...base.message, rumor: { ...base.message.rumor, tags: [['x']] } } });
    expect(h.accept).not.toHaveBeenCalled();
    expect(h.decisions.map((d) => d.reason)).toEqual(['rumor-id-mismatch', 'rumor-id-mismatch', 'rumor-id-mismatch']);
  });

  it('a core rejection is a rejection (nothing is stored), reported by reason code', async () => {
    const h = harness({ result: { outcome: 'rejected', reason: 'muted' } });
    await h.receive(forwardedOf());
    expect(h.decisions).toEqual([{ side: 'receive', outcome: 'rejected', reason: 'core-rejected:muted' }]);
  });

  it('a STORAGE failure inside the core propagates, so the library redelivers the forward', async () => {
    const h = harness({ result: new Error('idb gone') });
    await expect(h.receive(forwardedOf())).rejects.toThrow('idb gone');
  });

  it('a throwing admin check is a refusal, not a pass', async () => {
    const accept = vi.fn();
    const receive = createForwardedRequestReceiver({
      ownPubkey: CO_ADMIN, links: { get: async () => link({ ownerPubkey: CO_ADMIN }) }, isActiveAdmin: async () => { throw new Error('group unreadable'); },
      acceptance: { acceptForwarded: accept }, allowed: () => true,
    });
    await receive(forwardedOf());
    expect(accept).not.toHaveBeenCalled();
  });

  it('rejects a missing dependency or a malformed account at construction', () => {
    const ok = { ownPubkey: CO_ADMIN, links: { get: async () => undefined }, isActiveAdmin: async () => true, acceptance: { acceptForwarded: vi.fn() }, allowed: () => true };
    expect(() => createForwardedRequestReceiver({ ...ok, acceptance: undefined as never })).toThrow(TypeError);
    expect(() => createForwardedRequestReceiver({ ...ok, isActiveAdmin: undefined as never })).toThrow(TypeError);
    expect(() => createForwardedRequestReceiver({ ...ok, ownPubkey: 'x' })).toThrow(TypeError);
  });
});
