/**
 * Shared pieces of the S13 session-level properties (AC-RECV-5, AC-XINV-1): one keyed link whose private key reaches the
 * receiving admin through the REAL `link-created` path, requests wrapped to the link key, and a bounded settle helper.
 * The session itself comes from `sessionHarness.setup` (the real `createGroupSessionMembership`).
 */
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { DAY_MS } from '@/src/lib/marmot/inviteLinkStorage';
import { loadAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { A, GROUP } from './sessionHarness';
import { buildWrap, type BuiltWrap } from './linkKeyWraps';

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const LINK_NONCE = '0000000000000000000000000000c0de';
export const LINK_RELAY = 'wss://link-only.example';

export interface TestLink { nonce: string; privateKey: string; publicKey: string }

export function freshLink(nonce = LINK_NONCE): TestLink {
  const secret = generateSecretKey();
  return { nonce, privateKey: bytesToHex(secret), publicKey: getPublicKey(secret) };
}

/** The `link-created` wire record of `link`, made by `maker`. */
export function wireLinkOf(link: TestLink, maker: string, now = Date.now()) {
  return { nonce: link.nonce, createdAt: now - 1000, expiresAt: now - 1000 + DAY_MS, makerPubkey: maker, privateKey: link.privateKey, relays: [LINK_RELAY] };
}

export function requestFor(link: TestLink, name = 'Rae', requesterSecret?: Uint8Array): BuiltWrap {
  return buildWrap({ linkPubkey: link.publicKey, nonce: link.nonce, requesterName: name, ...(requesterSecret ? { requesterSecret } : {}) });
}

/** A request and a RESEND of it: same requester, same link, a different rumor (and so wrap) id, as a requester that sends twice. */
export function requestWithResend(link: TestLink, name = 'Rae'): { first: BuiltWrap; resend: BuiltWrap } {
  const secret = generateSecretKey();
  return { first: requestFor(link, name, secret), resend: requestFor(link, `${name} again`, secret) };
}

export const rowsOf = async (nonce = LINK_NONCE) => (await loadAllPendingJoinRequests(A)).filter((r) => r.groupId === GROUP && r.nonce === nonce);

/** Polls until `ready()` holds (at most `maxMs`), then lets late duplicates show up for `lingerMs`. Returns whether it became ready. */
export async function settleUntil(ready: () => Promise<boolean> | boolean, maxMs = 2500, lingerMs = 60): Promise<boolean> {
  const end = Date.now() + maxMs;
  let ok = await ready();
  while (!ok && Date.now() < end) { await sleep(10); ok = await ready(); }
  await sleep(lingerMs);
  return ok;
}
