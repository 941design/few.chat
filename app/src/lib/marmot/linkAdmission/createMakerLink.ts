/**
 * The maker-side creation path for one invite link (AC-KEY-1, AC-KEY-2, AC-KEY-4), kept out of the
 * React modal so it can be tested without a DOM: the modal only supplies ports and renders the result.
 *
 * Order matters and is the whole point of this function:
 *   1. publish the link-key kind-10050 and wait for the first relay ack (throws if none acks),
 *   2. persist the link record with its private key, relay set and maker pubkey,
 *   3. only then build the URL and return it.
 * So a link URL exists only for a link that is both reachable and stored; a failure at step 1 or 2
 * leaves no URL and (for step 1) no record. A failure at step 2 additionally requests deletion of the
 * just-published 10050 (best effort), since no stored record will ever use it.
 *
 * `linkAdmissionService.createLink` is the production caller: it supplies the relay set and publish port from the
 * session, the session-bound `persist`, and sends `link-created` once the URL exists. This file sends nothing itself.
 */
import { buildInviteUrl } from '../inviteLinkGeneration';
import { buildNewInviteLink, type InviteLink, type LinkInsertOutcome } from '../inviteLinkStorage';
import { normaliseAdvertisedRelayUrl } from '../invitations/relayUrlPolicy';
import { publishLinkKeyDeletion, publishLinkKeyRelayList, type LinkKeyPair, type LinkKeyPublish } from './linkKey';

interface CreateMakerLinkParams {
  nonce: string;
  groupId: string;
  groupName: string;
  /** The maker account's pubkey (hex): the record's account scope and `makerPubkey`. */
  ownerPubkey: string;
  /** The maker account's npub: the URL's `admin=` (kept so old clients still work). */
  adminNpub: string;
  /** The link's own keypair, generated once per link. */
  keyPair: LinkKeyPair;
  /**
   * The link relay set: the session's configured default relays. These may differ from the relays the
   * account's own advertised kind-10050 lists (e.g. a foreign-client list); the link's own 10050 is what
   * requesters resolve, so only this set matters for the link.
   */
  relays: readonly string[];
  /** Unix ms. */
  createdAt: number;
  publish: LinkKeyPublish;
  /**
   * Insert-only persist (production: `insertLinkRecordIfAbsent(link, allowed)` with a session-bound
   * `allowed`). Must resolve to the outcome; anything but 'inserted' (a nonce collision, or the session
   * went away meanwhile) aborts creation so no URL is returned for a record this call did not store.
   */
  persist: (link: InviteLink) => Promise<LinkInsertOutcome>;
  /** Retry tuning for the first-ack wait; tests inject `sleep`. */
  publishOptions?: { attempts?: number; retryDelayMs?: number; sleep?: (ms: number) => Promise<void> };
}

/** The link record was not inserted (collision or session gone). Carries only the outcome, no key material. */
export class LinkPersistError extends Error {
  constructor(readonly outcome: Exclude<LinkInsertOutcome, 'inserted'>) {
    super(`link record was not stored: ${outcome}`);
    this.name = 'LinkPersistError';
  }
}

/** Best effort: a failed cleanup never replaces the error that caused it (the 10050 then lapses with its expiry). */
async function cleanupOrphanRelayList(params: CreateMakerLinkParams, relayListEventId: string, relays: readonly string[]): Promise<void> {
  try {
    await publishLinkKeyDeletion({
      privateKey: params.keyPair.privateKey,
      relays,
      publish: params.publish,
      relayListEventId,
      ...params.publishOptions,
    });
  } catch {
    // Deliberately swallowed and not logged: the error chain could carry key material.
  }
}

export async function createMakerLink(params: CreateMakerLinkParams): Promise<{ link: InviteLink; url: string }> {
  const { keyPair, relays } = params;
  let relayHint: string | undefined;
  const relayList = await publishLinkKeyRelayList({
    privateKey: keyPair.privateKey,
    relays,
    publish: async (target, event) => {
      const result = await params.publish(target, event);
      const acknowledged = target.filter((relay) => result[relay]?.ok);
      relayHint = acknowledged.find((relay) => normaliseAdvertisedRelayUrl(relay)) ?? acknowledged[0];
      return result;
    },
    createdAt: Math.floor(params.createdAt / 1000),
    ...params.publishOptions,
  });
  const link = buildNewInviteLink({
    nonce: params.nonce,
    groupId: params.groupId,
    createdAt: params.createdAt,
    ownerPubkey: params.ownerPubkey,
    privateKey: keyPair.privateKey,
    // The set exactly as published (normalised, de-duplicated), so record and 10050 cannot disagree.
    relays: relayList.tags.map(([, relay]) => relay),
    relayListEventId: relayList.id,
  });
  // The 10050 for this key is already out. If the record that would let this device use the link is not
  // stored by this call (persist threw, nonce collision, gone session or closed dialog), nobody holds the
  // key any more, so the 10050 is an orphan: request its deletion from the in-memory key before failing.
  let outcome: LinkInsertOutcome;
  try {
    outcome = await params.persist(link);
  } catch (error) {
    await cleanupOrphanRelayList(params, relayList.id, link.relays ?? []);
    throw error;
  }
  if (outcome !== 'inserted') {
    // 'exists-same': the same key is already stored, so a live link uses this key and its 10050 coordinate (the
    // replaceable event this call just re-published). Requesting deletion would kill that link on a retry.
    if (outcome !== 'exists-same') await cleanupOrphanRelayList(params, relayList.id, link.relays ?? []);
    throw new LinkPersistError(outcome);
  }
  const url = buildInviteUrl({
    nonce: params.nonce,
    adminNpub: params.adminNpub,
    groupName: params.groupName,
    linkKeyNpub: keyPair.npub,
    relayHint,
  });
  return { link, url };
}
