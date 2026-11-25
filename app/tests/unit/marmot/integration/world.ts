/**
 * S9 shared fixtures for the cross-cutting property tests. Everything here drives the REAL producers (claim,
 * deprecation, reconcile, the group session's sync and purge, the overlay storage) over fake-indexeddb, seeded from the
 * committed legacy fixture. No production module is mocked; the only stand-ins are the library group handle (a plain
 * object with the accessors the session reads) and the history sink's `purge` (a recorder).
 */
import { createJobQueue } from '@/src/lib/marmot/client/fifo';
import { createGroupSessionMembership, type GroupSessionMembershipDeps } from '@/src/lib/marmot/groupSessionMembership';
import { loadAllGroups } from '@/src/lib/marmot/groupStorage';
import { createAccountHistoryStore } from '@/src/lib/marmot/history';
import { addMessageRef, getBlob, getMessageRefs, setBlob } from '@/src/lib/marmot/mediaPersistence';
import type { Group } from '@/src/types';
import { clearProfileStores, profile, seedProfile, snapshotHistory, type ProfileLabel } from '../deprecation/legacySeed';

export const ACCOUNTS = { a: profile('a').pubkey, b: profile('b').pubkey, c: profile('c').pubkey } as const;
export type AccountLabel = keyof typeof ACCOUNTS;

/** Every legacy group of the fixture (ids shared between profiles appear once). */
export const LEGACY_IDS: readonly string[] = [...new Set((['a', 'b', 'c'] as ProfileLabel[]).flatMap((label) => profile(label).groups.map((g) => g.id)))].sort();

export const FIXED_AT = 1_700_000_000_000;

/** Seeds the device of a browser that ran the legacy build for all three fixture profiles, and returns the history snapshot. */
export async function seedDevice(): Promise<Array<[string, string]>> {
  await clearProfileStores();
  for (const label of ['a', 'b', 'c'] as ProfileLabel[]) await seedProfile(label);
  return snapshotHistory();
}

export const teardownDevice = clearProfileStores;

/** The overlay rows of one id, as stored (owner rows and the bare row), sorted by key for comparison. */
export async function rowsById(id: string): Promise<Group[]> {
  return (await loadAllGroups()).filter((row) => row.id === id)
    .sort((x, y) => (x.accountPubkey ?? '').localeCompare(y.accountPubkey ?? ''));
}

export async function allRows(): Promise<Group[]> {
  return (await loadAllGroups()).sort((x, y) => `${x.accountPubkey ?? ''}:${x.id}`.localeCompare(`${y.accountPubkey ?? ''}:${y.id}`));
}

/** A library group handle with the accessors the session's sync and removal check read. */
export function libraryGroup(id: string, members: readonly string[], admins: readonly string[]) {
  return {
    id, name: `Live ${id.slice(0, 6)}`, epoch: 1n, relays: ['wss://relay.example'],
    members: () => [...members], activeAdmins: () => [...admins], admins: [...admins], leaves: () => [],
    synced: async () => undefined,
  };
}

/** A real group session of `account` over the real overlay, with a lease the test can pull. */
export function openSession(account: string) {
  const jobs = createJobQueue();
  let leased = true;
  const purges: string[] = [];
  const errors: unknown[] = [];
  const deps = {
    handle: {
      pubkey: account, leaseHeld: () => leased, enqueue: jobs.enqueue,
      client: {
        groups: { get: async () => undefined, create: async () => { throw new Error('not used'); } },
        invitations: {
          pending: async () => [], accept: async () => { throw new Error('not used'); }, decline: async () => undefined,
          outcome: async () => ({ status: 'unknown' }), declineCandidates: async () => ({ candidates: [], complete: true }),
          deliveries: async () => ({ deliveries: [], complete: true }), currentIssuance: async () => undefined, cleanupDisposition: async () => undefined,
        },
        extensions: { sendInboxRumor: async () => ({ status: 'delivered' }) },
      },
    },
    transport: { requestWithDeadline: async () => ({ events: [], timedOut: false }) },
    defaultRelays: ['wss://relay.example'],
    history: { purge: async (id: string) => { purges.push(id); } },
    sender: { sendGroupRumor: async () => undefined, forgetGroup: () => undefined },
    attachGroup: () => undefined, onJoined: () => undefined, onGroupsChanged: () => undefined, onInvitationsChanged: () => undefined,
    onJoinRequestsChanged: () => undefined, onLeaveFailed: () => undefined, onLastAdminBlocked: () => undefined,
    onError: (error: unknown) => { errors.push(error); },
  } as unknown as GroupSessionMembershipDeps;
  const session = createGroupSessionMembership(deps);
  return {
    session, purges, errors, loseLease: () => { leased = false; },
    async close() { await session.dispose().catch(() => undefined); jobs.dispose(); },
  };
}

/** No session's purger was ever asked to purge a legacy group (a purge deletes its history). */
export function legacyPurgesOf(sessions: Iterable<{ purges: readonly string[] }>): string[] {
  return [...sessions].flatMap((session) => session.purges.filter((id) => LEGACY_IDS.includes(id)));
}

export interface AllHistory {
  /** Group-id keyed stores of the legacy device: chat, member profiles, request memos. */
  keyval: Array<[string, string]>;
  /** `few-group-history:<account>` rows of every account (the sink's retained messages). */
  accountHistory: Record<string, string>;
  /** The media cache (blob + message refs) per legacy group. */
  media: Array<[string, string]>;
}

const MEDIA_FINGERPRINT = 'f'.repeat(64) + ':nonce:mip04-v2';

/** Adds the history a deployed device also has: sink rows per account and a cached image per legacy group. */
export async function seedExtraHistory(): Promise<void> {
  for (const account of Object.values(ACCOUNTS)) {
    const store = createAccountHistoryStore(account);
    for (const groupId of LEGACY_IDS) {
      const entry = { groupId, eventId: `ev-${account.slice(0, 6)}-${groupId.slice(0, 6)}`, rumor: { id: 'r'.repeat(64), kind: 9, content: 'kept', tags: [], created_at: 1, pubkey: account }, orderingKey: { account, generation: 0, epoch: 0, counter: 0 } };
      await store.putRow({ entry, seq: await store.nextSeq(groupId), dispatched: true } as never);
    }
  }
  for (const groupId of LEGACY_IDS) {
    await setBlob(groupId, MEDIA_FINGERPRINT, { bytes: new Uint8Array([1, 2, 3]), type: 'image/png' });
    await addMessageRef(groupId, MEDIA_FINGERPRINT, `msg-${groupId.slice(0, 6)}`);
  }
}

/** Every history store a purge could damage, as comparable text (non-mutating reads only). */
export async function snapshotAllHistory(): Promise<AllHistory> {
  const accountHistory: Record<string, string> = {};
  for (const account of Object.values(ACCOUNTS)) accountHistory[account] = JSON.stringify(await createAccountHistoryStore(account).listAllRows());
  const media: Array<[string, string]> = [];
  for (const groupId of LEGACY_IDS) media.push([groupId, JSON.stringify([await getBlob(groupId, MEDIA_FINGERPRINT), await getMessageRefs(groupId, MEDIA_FINGERPRINT)])]);
  return { keyval: await snapshotHistory(), accountHistory, media };
}
