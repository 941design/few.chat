// @vitest-environment node
/**
 * AC-INV-3 over the re-creation, invitation and deprecated-group-delete flows, on the RECORDING TRANSPORT: real
 * library clients (FakeRelay) whose transport records every outbound `publish` before forwarding it, driven by the
 * real group session (`recreate`, `invite`, `deleteDeprecated`).
 *
 *  - during the three flows the acting account's transport observes only kind 1059 (gift wrap) and kind 445 (group
 *    message); the only other event any transport sees is an invitee's own client republishing its own key package
 *    (kind 30443, public by design) once a Welcome reached it; never a profile (kind 0) or any plaintext event;
 *  - the `legacyGroupId` value appears in no published event except the invitee's (former member's) gift wrap: it is
 *    in none in the clear, and of every wrap decrypted with each peer's key exactly one rumor carries it, the kind-21064
 *    context addressed to the former member; the new member's context and every other rumor are free of it;
 *  - the deprecated-group delete publishes nothing at all.
 *
 * `findLeaks` is the assertion; the control tests prove it fails when the id is placed in a group message, in an
 * unwrapped event, or in a wrap to somebody who is not the invitee.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import { unwrap, wrap } from '@941design/nostr-events/gift-wrap';
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import { createMemoryHistoryBackend } from '@941design/marmot';
import type { NostrEvent, Rumor } from '@941design/nostr-events/event';
import { getEventHash, getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient, type ClientTransport } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { createGroupSessionMembership } from '@/src/lib/marmot/groupSessionMembership';
import { loadGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { installLocalStorage } from '../handlers/realApp';
import { resetOverlay } from '../recreation/recreateHelpers';

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const SECRET = { alice: 'a1'.repeat(32), bob: 'b2'.repeat(32), carol: 'c3'.repeat(32) } as const;
type Name = keyof typeof SECRET;
const pub = (hex: string) => getPublicKey(bytes(hex));
const ALICE = pub(SECRET.alice);
const BOB = pub(SECRET.bob);
const CAROL = pub(SECRET.carol);
const SOURCE = 'deadbeef'.repeat(8);
const CONTEXT_KIND = 21064;

const relays: FakeRelay[] = [];
const peers: Peer[] = [];
const sessions: Array<{ dispose: () => Promise<void> }> = [];
const queues: Array<{ dispose: () => void }> = [];
/** Every event any peer's client handed to its transport, in order, recorded before the relay saw it (`by` = whose client). */
const attempts: NostrEvent[] = [];
const publisherOf = new Map<string, Name>();

interface Peer { account: AccountClient; pubkey: string; transport: ClientTransport; late: { session?: ReturnType<typeof createGroupSessionMembership> }; ingested: Rumor[] }

async function startPeer(name: Name, defaults: string[]): Promise<Peer> {
  const secretHex = SECRET[name];
  const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
  let transport: ClientTransport | undefined;
  const late: Peer['late'] = {};
  const ingested: Rumor[] = [];
  const memory = createMemoryHistoryBackend();
  // Every application rumor the client hands to the app's history sink is the group channel as the receiver sees it.
  const realAppend = memory.append.bind(memory);
  const recording = Object.assign(memory, { append: async (entry: Parameters<typeof memory.append>[0]) => { ingested.push(structuredClone(entry.rumor) as Rumor); return realAppend(entry); } });
  const result = await bootstrapAccountClient({
    eventSigner: createPrivateKeySigner(secretHex), signerKind: 'local', relays: defaults,
    history: Object.assign(recording, { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: { groupRemoved: () => undefined, inboxDisposition: (event) => late.session?.onInboxDisposition(event), welcomeDeclined: () => undefined, intentFailed: () => undefined, storeIncompatible: () => undefined, groupBranchSwitched: () => undefined },
    inboxHandlers: { joinRequest: () => undefined, inviteContext: (event, meta) => late.session?.inboxHandlers.inviteContext(event, meta), adminChannel: () => undefined, admissionProof: () => undefined },
    onGroupNotification: () => undefined, inboxRelayList: { ensure: async () => undefined }, clientOptions: { historyTimeoutMs: 2000 },
    seams: {
      isSecureContext: () => true,
      openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }),
      createTransport: (rs) => {
        const made = createClientTransport({ relays: rs });
        const real = made.transport;
        transport = { ...made, transport: { ...real, publish: (to, event, opts) => { const copy = structuredClone(event); publisherOf.set(copy.id, name); attempts.push(copy); return real.publish(to, event, opts); } } };
        return transport;
      },
    },
  });
  if (result.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(result)}`);
  const peer = { account: result.account, pubkey: pub(secretHex), transport: transport!, late, ingested };
  peers.push(peer);
  return peer;
}

/** What each session's sender was asked to put on the group channel (the app-level rumors), by account. */
const sentToGroup: Array<{ by: string; args: unknown[] }> = [];

function sessionOf(peer: Peer, relayUrl: string) {
  const jobs = createJobQueue();
  queues.push(jobs);
  const session = createGroupSessionMembership({
    handle: { ...peer.account.handle, enqueue: jobs.enqueue }, transport: peer.transport.transport, defaultRelays: [relayUrl],
    history: { purge: async () => undefined }, sender: { sendGroupRumor: async (...args: unknown[]) => { sentToGroup.push({ by: peer.pubkey, args }); return undefined; }, forgetGroup: () => undefined } as never,
    attachGroup: (group) => peer.account.attachGroup(group), onGroupsChanged: () => undefined, onInvitationsChanged: () => undefined,
    onJoinRequestsChanged: () => undefined, onLeaveFailed: () => undefined, onLastAdminBlocked: () => undefined, onError: (e) => { throw e; },
  });
  sessions.push(session);
  peer.late.session = session;
  return session;
}

beforeEach(async () => { installLocalStorage(); await resetOverlay(); attempts.length = 0; publisherOf.clear(); sentToGroup.length = 0; });
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.dispose().catch(() => undefined);
  for (const q of queues.splice(0)) q.dispose();
  for (const p of peers.splice(0)) await p.account.teardown().catch(() => undefined);
  for (const r of relays.splice(0)) await r.stop();
  vi.unstubAllGlobals();
});

/** Decrypts `wrapEvent` with each known key; the rumors it carries and whom they are addressed to. */
async function decryptWrap(wrapEvent: NostrEvent): Promise<Array<{ to: Name; rumor: Rumor }>> {
  const found: Array<{ to: Name; rumor: Rumor }> = [];
  for (const name of Object.keys(SECRET) as Name[]) {
    try { found.push({ to: name, rumor: (await unwrap({ wrap: wrapEvent, recipientSigner: createPrivateKeySigner(SECRET[name]) as never })).rumor }); } catch { /* not addressed to this key */ }
  }
  return found;
}

/**
 * The AC-INV-3 assertion over a list of published events. Returns every violation found (empty = holds):
 *  - an event kind other than 1059 / 445;
 *  - `legacyGroupId` or the legacy id in the clear in any published event;
 *  - a decrypted rumor carrying the legacy id that is not the former member's kind-21064 context.
 * `formerMembers` are the pubkeys that were members of the deprecated group (the invitees allowed to learn the id).
 */
async function findLeaks(published: readonly NostrEvent[], formerMembers: readonly Name[], ownKeyPackagesOf: readonly string[] = [], allowRecovery = false): Promise<string[]> {
  const leaks: string[] = [];
  for (const event of published) {
    // An invitee's own client republishes its own key package after a Welcome arrived (`ownKeyPackagesOf`): public by
    // design, never profile data. Everything else must be a gift wrap or a group message.
    const ownKeyPackage = event.kind === 30443 && ownKeyPackagesOf.includes(event.pubkey);
    const recoveryTags = event.kind === 4463 ? ['g', 'h'] : event.kind === 4464 ? ['h', 'e', 'p'] : [];
    const recovery = allowRecovery && recoveryTags.length > 0 && recoveryTags.length === event.tags.length &&
      event.tags.every(([key, value, ...extra], index) =>
        key === recoveryTags[index] && /^[0-9a-f]{64}$/.test(value) && extra.length === 0) &&
      ![ALICE, BOB, CAROL].includes(event.pubkey);
    if (event.kind !== 1059 && event.kind !== 445 && !ownKeyPackage && !recovery) leaks.push(`kind ${event.kind} published`);
    const clear = JSON.stringify(event);
    if (clear.includes(SOURCE) || clear.includes('legacyGroupId')) leaks.push(`legacy id in the clear in kind ${event.kind}`);
    if (event.kind === 1059) {
      for (const { to, rumor } of await decryptWrap(event)) {
        if (!JSON.stringify(rumor).includes(SOURCE)) continue;
        if (rumor.kind !== CONTEXT_KIND || !formerMembers.includes(to)) leaks.push(`legacy id in a kind-${rumor.kind} rumor to ${to}`);
      }
    }
  }
  return leaks;
}

const leaksIn = (value: unknown): boolean => { const text = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? ''; return text.includes(SOURCE) || text.includes('legacyGroupId'); };

/** Waits until nothing was published for a while (a Welcome accept triggers asynchronous key-package and commit traffic). */
async function quiet() {
  let last = -1;
  let stable = 0;
  while (stable < 4) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (attempts.length === last) stable++; else { stable = 0; last = attempts.length; }
  }
}

async function scenario() {
  const relay = new FakeRelay();
  const url = await relay.start();
  relays.push(relay);
  const alice = await startPeer('alice', [url]);
  const bob = await startPeer('bob', [url]);
  const carol = await startPeer('carol', [url]);
  await saveGroup({ id: SOURCE, name: 'Old club', createdAt: 1, relays: [], accountPubkey: ALICE, deprecated: { reason: 'legacy', at: 1 }, memberPubkeys: [ALICE, BOB], adminPubkeys: [ALICE] });
  const aliceSession = sessionOf(alice, url);
  const bobSession = sessionOf(bob, url);
  const carolSession = sessionOf(carol, url);
  await bobSession.start();
  await carolSession.start();
  // Everything the clients published while bootstrapping (key packages, relay lists) is not part of the flows.
  // (Their key packages go out asynchronously after the bootstrap: wait for them, they are not part of the flows.)
  await vi.waitFor(() => {
    for (const key of [ALICE, BOB, CAROL]) if (!relay.storedEvents.some((event) => event.kind === 30443 && event.pubkey === key)) throw new Error(`no key package of ${key.slice(0, 4)} yet`);
  }, { timeout: 30_000, interval: 50 });
  const baseline = attempts.length;
  return { relay, alice, bob, carol, aliceSession, bobSession, carolSession, baseline };
}

describe('AC-INV-3: the recording transport over recreate, invite and delete', () => {
  it('publishes only kind 1059 and 445; the legacy id is only in the former member\'s gift wrap; delete publishes nothing', async () => {
    const { relay, alice, bob, carol, aliceSession, bobSession, carolSession, baseline } = await scenario();

    // Flow 1: recreate (invites Bob, the former member).
    const result = await aliceSession.recreate(SOURCE);
    expect(result.invited).toEqual([BOB]);
    // Flow 2: an explicit invite of Carol, who was never in the deprecated group.
    expect(await aliceSession.invite(result.groupId, CAROL)).toMatchObject({ outcome: { status: 'delivered' } });
    await expect.poll(async () => (await carol.account.handle.client.invitations.pending()).length, { timeout: 20_000 }).toBe(1);
    // The context rumors go out asynchronously after the invite: wait until both were published (and arrived).
    await expect.poll(async () => {
      let count = 0;
      for (const event of relay.storedEvents.filter((e) => e.kind === 1059)) count += (await decryptWrap(event)).filter((x) => x.rumor.kind === CONTEXT_KIND).length;
      return count;
    }, { timeout: 20_000 }).toBe(2);

    const publishedByFlows = attempts.slice(baseline);
    expect(publishedByFlows.length).toBeGreaterThan(0);
    // The acting account's transport (Alice's) observes only gift wraps and group messages.
    const byAlice = publishedByFlows.filter((event) => publisherOf.get(event.id) === 'alice');
    expect(new Set(byAlice.map((event) => event.kind))).toEqual(new Set([445, 1059]));
    expect(await findLeaks(byAlice, ['bob'])).toEqual([]);
    // Every transport: the only other thing seen is an invitee's own key package republished after its Welcome arrived.
    const others = publishedByFlows.filter((event) => publisherOf.get(event.id) !== 'alice');
    expect(others.every((event) => event.kind === 30443 && [BOB, CAROL].includes(event.pubkey))).toBe(true);
    expect(await findLeaks(publishedByFlows, ['bob'], [BOB, CAROL])).toEqual([]);
    // The id IS in Bob's wrap: the assertion above is not vacuous.
    const contexts = (await Promise.all(publishedByFlows.filter((e) => e.kind === 1059).map(decryptWrap))).flat().filter((x) => x.rumor.kind === CONTEXT_KIND);
    expect(contexts.map((x) => x.to).sort()).toEqual(['bob', 'carol']);
    expect(JSON.parse(contexts.find((x) => x.to === 'bob')!.rumor.content)).toMatchObject({ legacyGroupId: SOURCE });
    expect(JSON.parse(contexts.find((x) => x.to === 'carol')!.rumor.content)).not.toHaveProperty('legacyGroupId');

    // Group channel, seen from the receiving side: Bob and Carol accept; the joined group data and every application rumor
    // their clients ingest, and everything the app asked the sender to put on the group, carry neither id nor field.
    await expect.poll(() => bobSession.pendingView.pending().length, { timeout: 20_000 }).toBe(1);
    await expect.poll(() => carolSession.pendingView.pending().length, { timeout: 20_000 }).toBe(1);
    await bobSession.accept(bobSession.pendingView.pending()[0].id);
    await carolSession.accept(carolSession.pendingView.pending()[0].id);
    await expect.poll(async () => (await bob.account.handle.client.groups.list()).length + (await carol.account.handle.client.groups.list()).length, { timeout: 30_000 }).toBe(2);
    // Real group traffic so the receiving-side check is not vacuous: Alice sends an application rumor through the real sender.
    const sender = createGroupRumorSender({ ownPubkey: ALICE, tracker: createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } }), guardApplicationPublications: false });
    const aliceGroup = (await alice.account.handle.client.groups.get(result.groupId))!;
    alice.account.attachGroup(aliceGroup);
    await sender.sendGroupRumor(aliceGroup as never, 9, 'hello group', []);
    await expect.poll(() => bob.ingested.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(() => carol.ingested.length, { timeout: 30_000 }).toBeGreaterThan(0);
    expect(bob.ingested.some((rumor) => rumor.content === 'hello group')).toBe(true);
    await quiet();
    expect(leaksIn(await loadGroup(result.groupId, CAROL))).toBe(false);
    expect(leaksIn(await loadGroup(result.groupId, BOB))).toBe(false);
    expect(await loadGroup(result.groupId, CAROL)).toBeDefined();
    expect(bob.ingested.concat(carol.ingested).filter(leaksIn)).toEqual([]);
    expect(sentToGroup.filter((entry) => leaksIn(entry.args))).toEqual([]);
    expect(alice.pubkey).toBe(ALICE);
    expect(await findLeaks(attempts.slice(baseline).filter((e) => e.kind !== 30443 || [BOB, CAROL].includes(e.pubkey)), ['bob'], [BOB, CAROL], true)).toEqual([]);

    // Flow 3: the local delete of the deprecated group publishes nothing.
    const before = attempts.length;
    const storedBefore = relay.storedEvents.length;
    await aliceSession.deleteDeprecated(SOURCE);
    expect(await loadGroup(SOURCE, ALICE)).toBeUndefined();
    expect(attempts.length).toBe(before);
    expect(relay.storedEvents.length).toBe(storedBefore);
    expect(attempts.slice(before)).toEqual([]);
    // And the delete left the new group (and the link target) alone.
    expect(await loadGroup(result.groupId, ALICE)).toMatchObject({ recreatedFrom: SOURCE });
    expect(await findLeaks(attempts.slice(baseline), ['bob'], [BOB, CAROL], true)).toEqual([]);
  }, 180_000);

  describe('controls: the assertion fails where it must', () => {
    const rumorWith = (content: string, kind = CONTEXT_KIND): Rumor => {
      const rumor = { kind, content, created_at: 1, tags: [] as string[][], pubkey: ALICE };
      return { ...rumor, id: getEventHash(rumor) } as unknown as Rumor;
    };

    it('the group-channel check flags an ingested rumor or a sender call that carries the id', () => {
      expect(leaksIn({ kind: 9, content: `see ${SOURCE}` })).toBe(true);
      expect(leaksIn([{ legacyGroupId: 'x' }])).toBe(true);
      expect(leaksIn({ kind: 9, content: 'hello', big: 1n })).toBe(false);
    });

    it('a group message (kind 445) carrying the id', async () => {
      const event = { id: '11'.repeat(32), pubkey: ALICE, created_at: 1, kind: 445, tags: [], content: JSON.stringify({ legacyGroupId: SOURCE }), sig: '22'.repeat(64) } as NostrEvent;
      expect(await findLeaks([event], ['bob'])).toEqual(['legacy id in the clear in kind 445']);
    });

    it('an unwrapped context event (kind 21064) and a kind that is not 1059/445', async () => {
      const event = { id: '11'.repeat(32), pubkey: ALICE, created_at: 1, kind: CONTEXT_KIND, tags: [], content: JSON.stringify({ legacyGroupId: SOURCE }), sig: '22'.repeat(64) } as NostrEvent;
      expect(await findLeaks([event], ['bob'])).toEqual([`kind ${CONTEXT_KIND} published`, `legacy id in the clear in kind ${CONTEXT_KIND}`]);
      const profile = { ...event, kind: 0, content: '{"name":"x"}' } as NostrEvent;
      expect(await findLeaks([profile], ['bob'])).toEqual(['kind 0 published']);
    });

    it('a gift wrap to a member who is not the invitee, and a former member\'s wrap with a non-context rumor', async () => {
      const toCarol = await wrap({ senderSigner: createPrivateKeySigner(SECRET.alice) as never, recipientPubkey: CAROL, rumor: rumorWith(JSON.stringify({ groupId: 'g', legacyGroupId: SOURCE })) });
      expect(await findLeaks([toCarol], ['bob'])).toEqual([`legacy id in a kind-${CONTEXT_KIND} rumor to carol`]);
      const chatToBob = await wrap({ senderSigner: createPrivateKeySigner(SECRET.alice) as never, recipientPubkey: BOB, rumor: rumorWith(`see ${SOURCE}`, 9) });
      expect(await findLeaks([chatToBob], ['bob'])).toEqual(['legacy id in a kind-9 rumor to bob']);
      // The allowed case passes: the former member's own context.
      const toBob = await wrap({ senderSigner: createPrivateKeySigner(SECRET.alice) as never, recipientPubkey: BOB, rumor: rumorWith(JSON.stringify({ groupId: 'g', legacyGroupId: SOURCE })) });
      expect(await findLeaks([toBob], ['bob'])).toEqual([]);
    });
  });
});
