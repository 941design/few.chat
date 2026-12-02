/**
 * One well-formed sample of every admin-channel message type (AC-CHAN-5), shared by the admin-channel tests and later
 * stories. The private key is a recognisable constant so leak assertions can search for it.
 */
import type {
  AdminMessage,
  AdminMessageType,
  LinkCreatedMessage,
  LinkDeletedMessage,
  LinkHandoverMessage,
  LinkSyncRequestMessage,
  RequestForwardedMessage,
  RequestResolvedMessage,
  WireEvent,
  WireLinkRecord,
  WireLinkStub,
  WireTombstone,
} from '@/src/lib/marmot/linkAdmission/adminChannel';

export const SAMPLE_LINK_PRIVATE_KEY = 'e1'.repeat(32);
export const SAMPLE_MAKER = 'a1'.repeat(32);

export function sampleLinkRecord(over: Partial<WireLinkRecord> = {}): WireLinkRecord {
  return {
    nonce: 'n'.repeat(8),
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_000_000 + 86_400_000,
    makerPubkey: SAMPLE_MAKER,
    privateKey: SAMPLE_LINK_PRIVATE_KEY,
    relays: ['wss://relay.example'],
    relayListEventId: 'f2'.repeat(32),
    ...over,
  };
}

const wireEvent = (kind: number): WireEvent => ({ id: '01'.repeat(32), pubkey: 'b2'.repeat(32), created_at: 1_700_000_000, kind, tags: [['p', 'c3'.repeat(32)]], content: '{}', sig: '02'.repeat(64) });

export const sampleStub = (): WireLinkStub => ({ nonce: 's'.repeat(8), createdAt: 1_600_000_000_000, expiresAt: 1_600_086_400_000, makerPubkey: SAMPLE_MAKER });

export const sampleTombstones = (): WireTombstone[] => [
  { kind: 'deleted', nonce: 'd'.repeat(8) },
  { kind: 'denied', nonce: 'n'.repeat(8), requester: 'd4'.repeat(32), expiresAt: 1_700_086_400_000 },
  { kind: 'approved', nonce: 'n'.repeat(8), requester: 'e5'.repeat(32) },
];

export function sampleMessages(groupId: string): Record<AdminMessageType, AdminMessage> {
  const linkCreated: LinkCreatedMessage = { type: 'link-created', groupId, link: sampleLinkRecord() };
  const linkDeleted: LinkDeletedMessage = { type: 'link-deleted', groupId, nonce: 'n'.repeat(8) };
  const linkHandover: LinkHandoverMessage = { type: 'link-handover', groupId, links: [sampleLinkRecord()], stubs: [sampleStub()], tombstones: sampleTombstones() };
  const linkSyncRequest: LinkSyncRequestMessage = { type: 'link-sync-request', groupId };
  const requestResolved: RequestResolvedMessage = { type: 'request-resolved', groupId, nonce: 'n'.repeat(8), requester: 'd4'.repeat(32), outcome: 'approved' };
  const requestForwarded: RequestForwardedMessage = { type: 'request-forwarded', groupId, nonce: 'n'.repeat(8), seal: wireEvent(13), rumor: wireEvent(21059), link: sampleLinkRecord() };
  return {
    'link-created': linkCreated,
    'link-deleted': linkDeleted,
    'link-handover': linkHandover,
    'link-sync-request': linkSyncRequest,
    'request-resolved': requestResolved,
    'request-forwarded': requestForwarded,
  };
}
