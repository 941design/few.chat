import { STORAGE_KEYS } from '@/src/types';

// Reading the local account binding must not load the remote signer stack.
export function parseSignerAccountPubkey(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;
}

export function loadVerifiedNip46Account(storage: Pick<Storage, 'getItem'>): string | null {
  try {
    const binding = JSON.parse(storage.getItem(STORAGE_KEYS.nip46Account) ?? 'null');
    return binding?.source === 'get_public_key' ? parseSignerAccountPubkey(binding.pubkey) : null;
  } catch {
    return null;
  }
}
