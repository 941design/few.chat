/**
 * Test helper: a link record as a CO-ADMIN holds it (replicated from the maker, S8), i.e. `makerPubkey` is another
 * account and `ownerPubkey` is the receiving account. Shared by the acceptance-core session tests (S11) and the
 * link-key / forwarded-entry stories that follow.
 */
import { buildReplicatedLinkRecord } from '@/src/lib/marmot/inviteLinkStorage';
import type { InviteLink } from '@/src/lib/marmot/inviteLinkStorage';

export const CO_ADMIN_MAKER = 'de'.repeat(32);

export function buildCoAdminLink(params: {
  nonce: string;
  groupId: string;
  /** The account that holds (receives) the replicated record. */
  receiverPubkey: string;
  /** The account that made the link; defaults to a fixed other account. */
  makerPubkey?: string;
  now?: number;
}): InviteLink {
  const now = params.now ?? Date.now();
  const link = buildReplicatedLinkRecord({
    nonce: params.nonce,
    groupId: params.groupId,
    createdAt: now,
    expiresAt: now + 3_600_000,
    privateKey: '34'.repeat(32),
    relays: ['wss://relay.example'],
    makerPubkey: params.makerPubkey ?? CO_ADMIN_MAKER,
    receiverPubkey: params.receiverPubkey,
    receivedAt: now,
  });
  if (!link) throw new Error('buildCoAdminLink: replicated record rejected');
  return link;
}
