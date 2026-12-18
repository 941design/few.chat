import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { AccountClientHandle } from './client';

type Session = Pick<AccountClientHandle, 'pubkey' | 'client' | 'leaseHeld'>;
const hex = /^[a-f0-9]{64}$/;
function reply(code: string, offer: string) {
  return bytesToHex(sha256(new TextEncoder().encode(code + '.' + offer)));
}

export interface RecoveryChallenge {
  code: string;
  admin: string;
  groupId: string;
  member: string;
  leaf: string;
  epoch: string;
  parent: string;
  started: number;
  wasAdmin: boolean;
}

export async function beginRecovery(session: Session, groupId: string, member: string): Promise<RecoveryChallenge> {
  const group = await session.client.groups.get(groupId);
  if (!group || !session.leaseHeld() || session.pubkey === member || !group.isActiveAdmin(session.pubkey)) throw new Error('Unavailable');
  const leaves = group.leaves(member);
  if (leaves.length !== 1) throw new Error('Expected one current device');
  const code = ['few1', group.protocolProfile, groupId, session.pubkey, member, bytesToHex(crypto.getRandomValues(new Uint8Array(32)))].join('.');
  return { code, parent: group.recoveryParent, admin: session.pubkey, groupId, member, leaf: leaves[0].leafKey, epoch: String(group.epoch),
    started: Date.now(), wasAdmin: group.isActiveAdmin(member) };
}

export async function requestRecovery(session: Session, code: string): Promise<string> {
  const [version, profile, groupId, to, account, nonce, extra] = code.trim().split('.');
  if (version !== 'few1' || (profile !== 'current' && profile !== 'legacy') || extra !== undefined ||
      !hex.test(nonce) || !hex.test(groupId) || !hex.test(to) || to === account || session.pubkey !== account ||
      await session.client.groups.get(groupId) || !session.leaseHeld()) throw new Error('Invalid recovery code');
  const { offerId } = await session.client.keyPackages.offer({ groupId, to, profile });
  return reply(code.trim(), offerId);
}

export class RecoveryClockError extends Error {}

export function checkRecoveryTime(started: number, createdSeconds: number, now: number) {
  // Allow five minutes of clock skew without extending the admin's approval window.
  if (now < started || createdSeconds < Math.floor(started / 1000) - 300 ||
      createdSeconds > Math.floor(now / 1000) + 300) throw new RecoveryClockError();
  if (now - started > 900_000) throw new Error('Recovery expired');
}

export async function approveRecovery(session: Session, challenge: RecoveryChallenge, response: string) {
  const { groupId, member, epoch, leaf, admin, started } = challenge;
  if (!hex.test(response) || admin !== session.pubkey || !session.leaseHeld()) throw new Error('Invalid approval');
  const group = await session.client.groups.get(groupId);
  const offer = (await session.client.invitations.offers(groupId)).find(o => o.from === member && reply(challenge.code, o.offerId) === response);
  if (!offer || offer.groupId !== groupId || offer.from !== member || offer.keyPackageEvent.pubkey !== member ||
      offer.receivedAt < started ||
      !group || !session.leaseHeld() || group.isActiveAdmin(member) !== challenge.wasAdmin ||
      !group.isActiveAdmin(admin)) throw new Error('No matching fresh offer');
  checkRecoveryTime(started, offer.keyPackageEvent.created_at, Date.now());
  const [delivery] = await group.replaceDevice(offer.keyPackageEvent, leaf, BigInt(epoch), challenge.parent);
  if (!session.leaseHeld() || group.leaves(member).length !== 1 || group.leaves(member)[0].leafKey === leaf)
    return 'pending';
  return delivery.status;
}
