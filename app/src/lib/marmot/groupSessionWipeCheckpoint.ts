import { createStore, del, get, set } from 'idb-keyval';
import type { WipeCheckpoint } from './client/wipe';
import { STORAGE_KEYS } from '@/src/types';
import { DeviceWipeAccountChangedError } from '../storage';
import { loadStoredIdentity } from '../nostrKeys';
import { loadVerifiedNip46Account, parseSignerAccountPubkey } from '../nip46Perms';
import { openAccountStores } from './client/storage';
import { clearAllGroupData } from './groupSessionStores';

const store = createStore('few-group-wipe-checkpoints', 'intents');

/** Account-scoped app cleanup intent, separate from the library's wiped stores. */
export const groupSessionWipeCheckpoint: WipeCheckpoint = {
  read: (pubkey) => get(pubkey, store),
  write: (pubkey, previousMarker) => set(pubkey, { previousMarker }, store),
  clear: (pubkey) => del(pubkey, store),
};

// A settings wipe is an intent to finish the entire operation, even after a crash.
const applicationKey = (pubkey: string) => `application:${pubkey}`;

export async function resumeApplicationWipe(
  stores: import('@941design/marmot/storage').WritableStores,
  clear: (pubkey: string) => Promise<void>,
): Promise<void> {
  const pubkey = stores.account.account;
  if (!await get(applicationKey(pubkey), store)) return;
  if (!stores.lease.held) throw new Error('Cannot wipe without the account lease');
  await stores.account.wipe({ reason: 'application' });
  if (!stores.lease.held) throw new Error('Account lease lost during wipe');
  await clear(pubkey);
  if (!stores.lease.held) throw new Error('Account lease lost during wipe cleanup');
  await del(applicationKey(pubkey), store);
}

export async function wipeApplicationGroups(
  stores: import('@941design/marmot/storage').WritableStores,
  clear: (pubkey: string) => Promise<void>,
): Promise<void> {
  if (!stores.lease.held) throw new Error('Cannot wipe without the account lease');
  await set(applicationKey(stores.account.account), true, store);
  await resumeApplicationWipe(stores, clear);
}

export function isStoredWipeAccount(mode: string, owner: string | null): boolean {
  const storedMode = localStorage.getItem(STORAGE_KEYS.signerMode) ?? 'local';
  if (mode !== storedMode) return false;
  if (owner === null) return mode === 'local' && localStorage.getItem(STORAGE_KEYS.nostrIdentity) === null;
  const storedOwner = mode === 'local' ? loadStoredIdentity()?.pubkeyHex
    : mode === 'nip46' ? loadVerifiedNip46Account(localStorage)
    : mode === 'nip07' ? parseSignerAccountPubkey(localStorage.getItem(STORAGE_KEYS.nip07Account))
    : null;
  return storedOwner?.toLowerCase() === owner.toLowerCase();
}

/** Recover a confirmed device wipe before starting the account's normal providers. */
export async function resumeDeviceWipeGroups(owner: string): Promise<void> {
  const mode = localStorage.getItem(STORAGE_KEYS.signerMode) ?? 'local';
  const assertOwner = () => {
    if (!isStoredWipeAccount(mode, owner)) throw new DeviceWipeAccountChangedError();
  };
  assertOwner();
  const opened = await openAccountStores(owner);
  if (opened.status !== 'opened') throw new Error('The group account lease is unavailable');
  try {
    assertOwner();
    if (opened.stores.account.account !== owner) throw new Error('The leased account differs from the pending wipe');
    await wipeApplicationGroups(opened.stores, clearAllGroupData);
    assertOwner();
  } finally {
    await opened.stores.close();
  }
}
