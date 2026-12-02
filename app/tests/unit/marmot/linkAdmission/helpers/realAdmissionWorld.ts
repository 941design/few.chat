/**
 * S13: the three-account world of the real-client admission tests. A (maker) and B are admins of one group created through the
 * REAL session (`session.create`, `session.invite`, `session.accept`); R is a third real account that has not joined. Every
 * account runs the real composition root over a real library client and ONE `FakeRelay` (`helpers/realSessionPeer.ts`).
 *
 * The link and join-request stores are device-global by design (production: one account per device), so in this single-process
 * world B's replicated copy of a nonce cannot be stored beside A's: B's `link-created` is delivered and processed (the
 * inbound decision is a conflict) and B's approval reads the one record. The account-scoped stores (tombstones, parking,
 * overlay) are separate per account.
 */
import { FakeRelay } from '@941design/nostr-events/transport/contract/conformance';
import type { MarmotGroup } from '@941design/marmot';
import { nip19 } from 'nostr-tools';
import { startRealPeer, pubOf, type RealPeer } from './realSessionPeer';
import { clearAllInviteLinks } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { clearAllOutboundJoinRequests } from '@/src/lib/marmot/outboundJoinRequests';
import { clearAllLinkAdmissionState } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { clearAllLinkKeySeen } from '@/src/lib/marmot/linkAdmission/linkKeySeenIdbPort';

export const SECRETS = { a: 'a1'.repeat(32), b: 'b2'.repeat(32), r: 'c3'.repeat(32) };
export const NONCE = '0123456789abcdef0123456789abcdef';
export const DAVE = 'd4'.repeat(32); // the URL's admin=: a pubkey that never acts

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 40_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

export async function resetAdmissionStores(): Promise<void> {
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
  await clearAllOutboundJoinRequests();
  await clearAllLinkAdmissionState();
  await clearAllLinkKeySeen();
}

export interface World {
  relay: FakeRelay;
  url: string;
  a: RealPeer;
  b: RealPeer;
  r: RealPeer;
  groupId: string;
  groupOf(peer: RealPeer): Promise<MarmotGroup>;
  stop(): Promise<void>;
}

export async function buildWorld(): Promise<World> {
  await resetAdmissionStores();
  const relay = new FakeRelay();
  const url = await relay.start();
  const a = await startRealPeer(SECRETS.a, [url]);
  const b = await startRealPeer(SECRETS.b, [url]);
  const r = await startRealPeer(SECRETS.r, [url]);
  const created = await a.session.create('Club', { admins: [b.pubkey] });
  const groupId = created.id;
  await a.session.invite(groupId, b.pubkey);
  await until(async () => (await b.account.handle.client.invitations.pending()).length === 1, 'B holds the invitation');
  const [invitation] = await b.account.handle.client.invitations.pending();
  await b.session.accept(invitation.id);
  await until(async () => (await a.group(groupId)).members().length === 2 && (await b.group(groupId)).members().length === 2, 'A and B are members');
  await (await a.group(groupId)).synced();
  await (await b.group(groupId)).synced();
  const stop = async () => {
    for (const p of [a, b, r]) await p.stop();
    await relay.stop();
  };
  return { relay, url, a, b, r, groupId, groupOf: (p) => p.group(groupId), stop };
}

export const npubOf = (peer: RealPeer) => nip19.npubEncode(peer.pubkey);
export { pubOf };
