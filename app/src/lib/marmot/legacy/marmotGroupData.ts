/**
 * Admin list of the Marmot group-data extension (type 0xf2ee, MIP-01), in the
 * layout the deployed legacy build writes (version 2):
 *
 *   u16 version(=2) | 32B nostr_group_id | name<V> | description<V> |
 *   admin_pubkeys<V> (concatenated 32-byte keys) | ...
 *
 * Any other version is unverified against the legacy build and is rejected
 * (LegacyDecodeError -> 'unknown'). Only the leading fields up to
 * `admin_pubkeys` are read; everything after them (relays, image fields) is
 * irrelevant here and left unparsed.
 */
import { LegacyDecodeError, TlsReader, toHex } from './tlsReader';

export const MARMOT_GROUP_DATA_EXTENSION_TYPE = 0xf2ee;

/** Largest admin list read; a longer one is treated as corrupt (-> 'unknown') before any string is allocated. */
const MAX_ADMINS = 1024;

export function readAdminPubkeys(extensionData: Uint8Array): string[] {
  const r = new TlsReader(extensionData);
  const version = r.u16();
  if (version !== 2) throw new LegacyDecodeError(`unsupported group-data version ${version}`);
  r.skip(32); // nostr_group_id
  r.varBytes(); // name
  r.varBytes(); // description
  const admins = r.varBytes();
  if (admins.length > MAX_ADMINS * 32) throw new LegacyDecodeError(`more than ${MAX_ADMINS} admins`);
  if (admins.length % 32 !== 0) throw new LegacyDecodeError('admin_pubkeys is not a multiple of 32 bytes');
  const out: string[] = [];
  for (let i = 0; i < admins.length; i += 32) out.push(toHex(admins.subarray(i, i + 32)));
  return out;
}
