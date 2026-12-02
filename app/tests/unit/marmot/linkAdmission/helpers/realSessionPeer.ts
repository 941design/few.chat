/**
 * S13 real-client peer: a REAL `@941design/marmot` client (in-memory storage) bootstrapped by the app's own
 * `bootstrapAccountClient` against a `FakeRelay`, with the REAL `createGroupSessionMembership` composition root built inside
 * `onAccountOpened` and wired exactly as `MarmotContext` wires it (notifications, client events, inbox handlers, group listing).
 * Nothing about admission is doubled: link creation and deletion, the admin channel (real v1 gift-wrap transport over the
 * relay), handover, sync, forwarding, approval (inviter chain, MLS Add commit, admission proof) and the requester's auto-accept
 * all run in the session.
 *
 * Instrumentation (observation only, nothing replaced):
 *   - `groupSends`: every `group.send` through the REAL group handles (`groupSendSpy.wrap`; AC-CHAN-3);
 *   - `adminDeliveries`: the outcome of every admin-channel `sendInboxRumor` (kind 21065);
 *   - `transport`: a partitionable proxy (inbound live events held while partitioned, `holdOnly` by predicate) for fork staging.
 *
 * All peers of one test share the process's fake-indexeddb (account-scoped stores stay apart; the join-request store and the
 * rumor-seen memory are device-global by design, one account per device in production).
 */
import { createMemoryStorage, createMemoryPersistence } from '@941design/marmot/storage/memory';
import type { MarmotGroup } from '@941design/marmot';
import type { NostrEvent } from '@941design/nostr-events/event';
import type { TransportContract } from '@941design/nostr-events/transport/contract';
import { getPublicKey } from 'nostr-tools/pure';
import { bootstrapAccountClient, createClientTransport, type AccountClient, type ClientTransport } from '@/src/lib/marmot/client';
import { openAccountStores } from '@/src/lib/marmot/client/storage';
import { createPrivateKeySigner } from '@/src/lib/marmot/signerAdapter';
import { createGroupSessionMembership } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { isDeclinePublicationRef } from '@/src/lib/marmot/publicationRefs';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { createRecordingHistoryBackend, type RecordingHistoryBackend } from '../../client/helpers/recordingHistoryBackend';
import { createGroupSendSpy, type GroupSendSpy } from './groupSendSpy';

export const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
export const pubOf = (hex: string) => getPublicKey(bytes(hex));

export interface HoldTransport {
  transport: TransportContract;
  setPartition(on: boolean): void;
  /** While set, inbound live events matching it are held (others pass); `null` releases and flushes in order. */
  holdOnly(match: ((event: NostrEvent) => boolean) | null): void;
  published: NostrEvent[];
}

/** Partitionable proxy with a hold predicate (the fork-staging transport of the library harnesses). */
function holdable(inner: TransportContract): HoldTransport {
  let partitioned = false;
  let match: ((event: NostrEvent) => boolean) | null = null;
  const held: Array<{ event: NostrEvent; release: () => void }> = [];
  const published: NostrEvent[] = [];
  const holding = (event: NostrEvent) => partitioned || (match !== null && match(event));
  const release = () => { const rest = held.splice(0); for (const h of rest) if (holding(h.event)) held.push(h); else h.release(); };
  return {
    published,
    setPartition(on) { partitioned = on; if (!on) release(); },
    holdOnly(next) { match = next; if (next === null) release(); },
    transport: {
      publish: (relays, event, opts) => { published.push(event as NostrEvent); return inner.publish(relays, event, opts); },
      requestWithDeadline: async (relays, filters, opts) => {
        if (partitioned) return { events: [], timedOut: true, eosedRelays: [], silentRelays: [...relays] } as never;
        return inner.requestWithDeadline(relays, filters, opts);
      },
      subscription: (relays, filters) => {
        const source = inner.subscription(relays, filters);
        return {
          subscribe(observer) {
            return source.subscribe({
              next: (value, meta) => {
                const event = value as unknown as NostrEvent;
                if (holding(event)) held.push({ event, release: () => observer.next?.(value, meta) });
                else observer.next?.(value, meta);
              },
              error: (e) => observer.error?.(e),
              complete: () => observer.complete?.(),
            });
          },
        };
      },
    },
  };
}

export interface RealPeer {
  pubkey: string;
  secret: string;
  account: AccountClient;
  session: ReturnType<typeof createGroupSessionMembership>;
  errors: unknown[];
  /** Every `group.send` made through a real group handle of this peer. */
  sendSpy: GroupSendSpy;
  /** Every admin-channel (kind 21065) inbox send of this peer, with the library's per-recipient status. */
  adminDeliveries: Array<{ to: string; status: string; type: string }>;
  hold: HoldTransport;
  /** Every admin-channel rumor this peer's library inbox delivered to its handler (author, message type). */
  adminReceived: Array<{ from: string; type: string }>;
  /** The recording history sink: the group messages this peer's app received (retained until withdrawn). */
  history: RecordingHistoryBackend;
  joinRequestChanges: string[];
  /** Diagnostics of the session's handover / sync triggers (reason codes only). */
  handoverDecisions: unknown[];
  /** The real (wrapped) group handle, after the session attached it. */
  group(groupId: string): Promise<MarmotGroup>;
  /** Sends a kind-9 message into the group the way the app does (the group rumor sender), resolving the rumor id. */
  sendMessage(groupId: string, content: string): Promise<string>;
  stop(): Promise<void>;
}

export async function startRealPeer(secretHex: string, relays: string[]): Promise<RealPeer> {
  const backend = createMemoryStorage({ persistence: createMemoryPersistence(), leaseTimeoutMs: 200 });
  const pubkey = pubOf(secretHex);
  const errors: unknown[] = [];
  const history = createRecordingHistoryBackend();
  const sendSpy = createGroupSendSpy();
  const adminDeliveries: RealPeer['adminDeliveries'] = [];
  const joinRequestChanges: string[] = [];
  const adminReceived: RealPeer['adminReceived'] = [];
  let hold!: HoldTransport;
  let session!: ReturnType<typeof createGroupSessionMembership>;
  let wrapped!: AccountClient['handle']['client'];
  let groupSender!: ReturnType<typeof createGroupRumorSender>;
  const handoverDecisions: unknown[] = [];
  const late = () => session;

  const wrapGroup = <G extends MarmotGroup | null | undefined>(group: G): G => (group ? (sendSpy.wrap(group as never) as unknown as G) : group);

  const result = await bootstrapAccountClient({
    eventSigner: createPrivateKeySigner(secretHex),
    signerKind: 'local',
    relays,
    guardApplicationPublications: true,
    history: Object.assign(history, { sweep: async () => undefined, dispose: () => undefined }),
    clientEvents: {
      groupRemoved: (e) => late().onGroupRemoved(e),
      inboxDisposition: (e) => late().onInboxDisposition(e),
      welcomeRecorded: (e) => late().onWelcomeRecorded(e),
      declineCandidate: (e) => late().onDeclineCandidate(e),
      cleanupDisposition: (e) => late().onCleanupDisposition(e),
      publication: (e) => { if (isDeclinePublicationRef(e.operationRef)) late().onDeclinePublication(e); },
      groupJoined: () => late().onInvitationCommitted(),
      intentFailed: () => undefined,
      groupBranchSwitched: (e) => { late().onGroupBranchSwitched(e); late().onInvitationCommitted(); },
      storeIncompatible: () => undefined,
    },
    onGroupNotification: (group, notification) => late().onGroupNotification(group, notification),
    onGroupAvailability: (groupId, availability) => late().onGroupAvailability(groupId, availability),
    inboxHandlers: {
      joinRequest: (e, m) => late().inboxHandlers.joinRequest(e, m),
      inviteContext: (e, m) => late().inboxHandlers.inviteContext(e, m),
      adminChannel: (e, m) => {
        try { adminReceived.push({ from: e.pubkey, type: (JSON.parse(e.content) as { type: string }).type }); } catch { /* observation only */ }
        return late().inboxHandlers.adminChannel(e, m);
      },
      admissionProof: (e, m) => late().inboxHandlers.admissionProof(e, m),
    },
    inboxRelayList: { ensure: async () => undefined },
    clientOptions: { historyTimeoutMs: 2000 },
    onError: (step, error) => void errors.push({ step, error }),
    onAccountOpened(handle, transport, attachGroup, onRelayRecovered) {
      const client = handle.client;
      const groups = new Proxy(client.groups, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop === 'get') return async (id: string) => wrapGroup(await target.get(id));
          if (prop === 'create') return async (...args: Parameters<typeof target.create>) => wrapGroup(await target.create(...args));
          if (prop === 'list') return async () => (await target.list()).map((g) => wrapGroup(g));
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
      const extensions = new Proxy(client.extensions, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop !== 'sendInboxRumor') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          return async (input: { to: string; rumor: { kind: number; content: string } }) => {
            const outcome = await (value as (i: unknown) => Promise<{ status: string }>).call(target, input);
            if (input.rumor.kind === APP_INBOX_KINDS.adminChannel) {
              let type = '?';
              try { type = (JSON.parse(input.rumor.content) as { type: string }).type; } catch { /* observation only */ }
              adminDeliveries.push({ to: input.to, status: outcome.status, type });
            }
            return outcome;
          };
        },
      });
      const invitations = new Proxy(client.invitations, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (prop === 'accept') return async (id: string) => wrapGroup(await target.accept(id));
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
      const wrappedClient = new Proxy(client, {
        get(target, prop) {
          if (prop === 'groups') return groups;
          if (prop === 'invitations') return invitations;
          if (prop === 'extensions') return extensions;
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
      const tracker = createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } });
      const sender = createGroupRumorSender({ ownPubkey: pubkey, tracker, guardApplicationPublications: true });
      groupSender = sender;
      wrapped = wrappedClient;
      session = createGroupSessionMembership({
        handle: { ...handle, client: wrappedClient } as typeof handle,
        transport, defaultRelays: relays, attachGroup, onRelayRecovered,
        history: { purge: async () => undefined },
        sender: { ...sender, forgetGroup: sender.forgetGroup },
        onGroupsChanged: () => undefined, onInvitationsChanged: () => undefined,
        onJoinRequestsChanged: (groupId) => void joinRequestChanges.push(groupId),
        handoverSync: { onDecision: (d) => void handoverDecisions.push(d) },
        onLeaveFailed: () => undefined, onLastAdminBlocked: () => undefined,
        onError: (e) => void errors.push(e),
      });
    },
    async afterGroupsListed(listed) {
      await session.syncListed(listed);
      await session.start();
    },
    seams: {
      isSecureContext: () => true,
      openStores: (pk) => openAccountStores(pk, backend, { leaseTimeoutMs: 200 }),
      createTransport: (rs): ClientTransport => {
        const base = createClientTransport({ relays: rs });
        hold = holdable(base.transport);
        return { ...base, transport: hold.transport };
      },
    },
  });
  if (result.status !== 'ready') throw new Error(`bootstrap ${JSON.stringify(result)}`);
  const account = result.account;
  return {
    pubkey, secret: secretHex, account, session, errors, sendSpy, adminDeliveries, history, adminReceived, get hold() { return hold; }, joinRequestChanges, handoverDecisions,
    group: async (groupId) => {
      const g = await wrapped.groups.get(groupId);
      if (!g) throw new Error(`unknown group ${groupId}`);
      return g as MarmotGroup;
    },
    sendMessage: async (groupId, content) => {
      const g = await wrapped.groups.get(groupId);
      if (!g) throw new Error(`unknown group ${groupId}`);
      return (await groupSender.sendGroupRumor(g as never, 9, content, [])).id;
    },
    stop: async () => { await session.dispose().catch(() => undefined); await account.teardown().catch(() => undefined); },
  } as RealPeer;
}
