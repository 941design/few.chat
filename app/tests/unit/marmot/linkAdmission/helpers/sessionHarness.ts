// @vitest-environment node
/**
 * Shared session harness of the S12 tests: the REAL `createGroupSessionMembership` composition root over fake-indexeddb,
 * with only the library client (group handle, inbox send) and the relay transport doubled. `sendInboxRumor` records every
 * gift-wrap the real v1 transport would send; `transport.publish` records every link-key event.
 */
import type { MarmotClient } from '@941design/marmot';
import type { Rumor } from '@941design/nostr-events/event';
import { vi } from 'vitest';
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { createGroupRumorSender, createOwnRowTracker } from '@/src/lib/marmot/send';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import type { AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { createFakeNets } from './linkKeyWraps';

export const A = 'ab'.repeat(32);
export const B = 'b2'.repeat(32);
export const GROUP = 'group-1';

/**
 * `admins` = the ACTIVE admins (`group.activeAdmins()`: listed admins that hold a leaf); `members` = leaf holders.
 * `listed` = the raw `group.admins` list; it defaults to `admins`, and a test sets it wider to model a listed admin
 * who holds no leaf (removed without demotion, or listed before accepting the Welcome).
 */
export type Roster = { admins: string[]; members: string[]; listed?: string[] };

/** A modelled library frame: while `live`, an account-scope send rejects `reentrant` and queued jobs wait until it closes. */
export type LibraryFrame = { live: boolean };

/**
 * Pitfall: `syncOverlay` queues roster jobs (`onAdminsChanged` / `onMembersChanged`) that run later, against whatever roster
 * `t.roster` holds WHEN THEY RUN. A test that mutates `t.roster` right after the first sync lets that stale job observe the new
 * roster and mask a missing admin-change trigger. Drain `t.jobs.idle()` after each sync, before causing the event under test.
 */
export function setup(opts: {
  own?: string; roster?: Roster; defaultOnError?: boolean; frame?: LibraryFrame; confirmation?: GroupSessionMembershipDeps['approvalConfirmation']; keyPackageEdge?: GroupSessionMembershipDeps['keyPackageEdge'];
  /** TEST-ONLY handover / sync timing seams of the session (S5). */
  handoverSync?: GroupSessionMembershipDeps['handoverSync'];
  /** Recipients whose delivery the (doubled) library reports as `failed` (`publish-refused`): nothing is recorded for them. */
  failTo?: ReadonlySet<string>;
  /** Awaited inside every inbox send before it completes: holds the "network" until its promise settles. */
  holdSends?: () => Promise<void>;
  /** Options of the doubled per-link-key relay (e.g. `replayOnSubscribe: false` so only the real backfill finds stored requests). */
  linkKeyRelay?: Parameters<typeof createFakeNets>[0];
} = {}) {
  const own = opts.own ?? A;
  const jobs = createJobQueue();
  let leased = true;
  const roster: Roster = opts.roster ?? { admins: [A, B], members: [A, B] };
  const group = {
    id: GROUP, name: 'First', members: () => roster.members, get admins() { return roster.listed ?? roster.admins; }, activeAdmins: () => roster.admins,
    isActiveAdmin: (account: string) => roster.admins.includes(account),
    relays: ['wss://relay.example'], synced: async () => {},
    rename: async () => {}, abandon: async () => {}, leave: async () => {}, leaves: (account?: string) => (account !== undefined && roster.members.includes(account) ? [{}] : []), invite: vi.fn(), removeMember: vi.fn(), setAdmins: vi.fn(),
    send: vi.fn().mockResolvedValue(undefined),
    pendingIntents: vi.fn().mockResolvedValue([]), publicationOutcomes: vi.fn().mockResolvedValue([]),
    acknowledgePublicationOutcomes: vi.fn().mockResolvedValue(undefined), ownMessageStatus: vi.fn(),
  };
  const invitations = {
    pending: vi.fn(async () => []), accept: async () => group, decline: async () => {},
    outcome: vi.fn<MarmotClient['invitations']['outcome']>().mockResolvedValue({ status: 'unknown' }),
    declineCandidates: vi.fn<MarmotClient['invitations']['declineCandidates']>().mockResolvedValue({ candidates: [], complete: true }),
    deliveries: vi.fn<MarmotClient['invitations']['deliveries']>().mockResolvedValue({ deliveries: [], complete: true }),
    currentIssuance: vi.fn<MarmotClient['invitations']['currentIssuance']>(),
    cleanupDisposition: vi.fn<MarmotClient['invitations']['cleanupDisposition']>(),
  };
  const wraps: Array<{ to: string; rumor: Rumor }> = [];
  const published: Array<{ relays: string[]; kind: number }> = [];
  const sender = createGroupRumorSender({ ownPubkey: own, tracker: createOwnRowTracker({ ports: { setStatus: () => undefined, forget: () => undefined } }), guardApplicationPublications: true });
  /** The per-link-key relay transports the session opened (inert fakes: no socket is ever created). */
  const linkKeyNets = createFakeNets(opts.linkKeyRelay);
  /** The relay-recovery listeners the session registered; the transport's EventTarget drops one when its signal aborts. */
  const relayListeners: Array<{ listener: () => void; signal: AbortSignal }> = [];
  const deps = {
    createLinkKeyTransport: linkKeyNets.createTransport,
    handle: {
      pubkey: own, leaseHeld: () => leased,
      // Faithful to the library: a job enqueued from inside a frame only runs once that frame has closed.
      enqueue: opts.frame
        ? ((job: () => Promise<void>, scope?: never) => jobs.enqueue(async () => { while (opts.frame!.live) await new Promise((resolve) => setTimeout(resolve, 1)); await job(); }, scope))
        : jobs.enqueue,
      client: {
        groups: { get: async (id: string) => (id === GROUP ? group : undefined), create: async () => group }, invitations,
        extensions: {
          sendInboxRumor: async ({ to, rumor }: { to: string; rumor: Rumor }) => {
            if (opts.frame?.live) throw Object.assign(new Error('reentrant'), { code: 'reentrant' });
            await opts.holdSends?.();
            if (opts.failTo?.has(to)) return { status: 'failed', reason: 'publish-refused' };
            wraps.push({ to, rumor });
            return { status: 'delivered' };
          },
        },
      },
    },
    transport: {
      requestWithDeadline: vi.fn(),
      publish: vi.fn(async (relays: string[], event: { kind: number }) => { published.push({ relays, kind: event.kind }); return Object.fromEntries(relays.map((r) => [r, { ok: true }])); }),
    },
    onRelayRecovered: (listener: () => void, signal: AbortSignal) => { relayListeners.push({ listener, signal }); },
    ...(opts.handoverSync ? { handoverSync: opts.handoverSync } : {}),
    ...(opts.confirmation ? { approvalConfirmation: opts.confirmation } : {}),
    ...(opts.keyPackageEdge ? { keyPackageEdge: opts.keyPackageEdge } : {}),
    defaultRelays: ['wss://relay.example'], history: { purge: vi.fn(async () => {}) }, sender: { ...sender, forgetGroup: vi.fn(sender.forgetGroup) },
    attachGroup: vi.fn(), onJoined: vi.fn(), onGroupsChanged: vi.fn(), onInvitationsChanged: vi.fn(), onJoinRequestsChanged: vi.fn(), onLeaveFailed: vi.fn(), onLastAdminBlocked: vi.fn(), ...(opts.defaultOnError ? {} : { onError: vi.fn() }),
  } as unknown as GroupSessionMembershipDeps;
  const session = createGroupSessionMembership(deps);
  const deliver = (author: string, message: AdminMessage | Record<string, unknown>, id: string) =>
    session.inboxHandlers.adminChannel({ id, pubkey: author, kind: APP_INBOX_KINDS.adminChannel, content: JSON.stringify(message), created_at: 1, tags: [] } as Rumor, {} as never);
  return {
    session, deps, group, roster, deliver, linkKeyNets, jobs, wraps, published, loseLease: () => { leased = false; }, own,
    relayListeners: () => relayListeners,
    /** A public relay recovered after an outage: every still-attached listener fires (as the transport's EventTarget would). */
    recoverRelays: () => { for (const { listener, signal } of [...relayListeners]) if (!signal.aborted) listener(); },
  };
}

