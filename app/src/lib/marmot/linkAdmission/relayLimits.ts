/**
 * The single definition of what counts as an acceptable link relay set, shared by the maker side
 * (`linkKey.ts` normalisation) and the receiving side (`buildReplicatedLinkRecord` in
 * `inviteLinkStorage.ts`). Keeping one copy means a maker can never create a link whose relay set a
 * co-admin's receive path would reject. Pure: no storage, transport or React, so pure modules may import it.
 */

/** Max relay URLs accepted on a link; a wire message must not make us store an unbounded list. */
export const MAX_REPLICATED_RELAYS = 16;
/** Max length of one link relay URL. */
export const MAX_REPLICATED_RELAY_URL_LENGTH = 512;
export const INVITE_RELAY_HINT_PARAM = 'relay';

/** A non-empty, length-bounded ws:// or wss:// URL with a host. */
export function isRelayUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_REPLICATED_RELAY_URL_LENGTH) return false;
  try {
    const u = new URL(v);
    return (u.protocol === 'ws:' || u.protocol === 'wss:') && u.hostname.length > 0;
  } catch {
    return false;
  }
}
