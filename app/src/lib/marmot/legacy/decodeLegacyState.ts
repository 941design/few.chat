/**
 * Minimal, read-only parser of the serialized ts-mls client state the deployed
 * legacy build stores in `few-groups-state` (commit 9eef568 / marmot-ts 0.6.0
 * fork cb0025c / ts-mls fork 9f0c7bd).
 *
 * The stored bytes are the TLS encoding of `[publicGroupState, groupState]`,
 * and `publicGroupState` begins with the RFC 9420 GroupContext:
 *
 *   u16 version (=1) | u16 cipher_suite | opaque group_id<V> | u64 epoch |
 *   opaque tree_hash<V> | opaque confirmed_transcript_hash<V> |
 *   Extension extensions<V>   where Extension = { u16 type; opaque data<V> }
 *
 * Past the GroupContext only the ratchet tree's length prefix is read (to
 * require that the tree is complete and followed by at least one byte). Neither
 * the tree's contents nor the private state are parsed: a blob cut inside the
 * private state, or a length-preserving byte change inside the tree, is not
 * detected and still yields the admins of the complete GroupContext (AC-LEG-2).
 *
 * This module deliberately re-implements the few lines of TLS it needs instead of
 * importing an MLS library (AC-LEG-3): the library that wrote the state is the
 * one the epic is moving away from.
 */
import { MARMOT_GROUP_DATA_EXTENSION_TYPE, readAdminPubkeys } from './marmotGroupData';
import { MAX_STATE_BYTES, TlsReader, toHex } from './tlsReader';

const MLS_10 = 1;

/**
 * Admin pubkeys of the group, or `undefined` when the bytes are not decodable legacy state.
 * An empty admin list is mapped to `undefined` too (-> 'unknown'): it carries no
 * eligibility information, so consumers need no separate `[]` case.
 */
export function decodeLegacyAdmins(state: Uint8Array, expectedGroupIdHex?: string): string[] | undefined {
  try {
    if (state.length === 0 || state.length > MAX_STATE_BYTES) return undefined;
    const r = new TlsReader(state);
    if (r.u16() !== MLS_10) return undefined;
    r.u16(); // cipher suite: any suite is fine, the group-data extension is suite independent
    const groupId = r.varBytes();
    // Compare lengths first so an oversized embedded id is never hex-encoded.
    if (expectedGroupIdHex !== undefined) {
      if (groupId.length * 2 !== expectedGroupIdHex.length || toHex(groupId) !== expectedGroupIdHex.toLowerCase()) return undefined;
    }
    r.skip(8); // epoch
    r.varBytes(); // tree hash
    r.varBytes(); // confirmed transcript hash
    const extensions = r.window(r.varint());
    let admins: string[] | undefined;
    while (extensions.remaining > 0) {
      const type = extensions.u16();
      const data = extensions.varBytes();
      if (type === MARMOT_GROUP_DATA_EXTENSION_TYPE && admins === undefined) admins = readAdminPubkeys(data);
    }
    if (admins === undefined) return undefined; // no group-data extension
    // The ratchet tree must fit in the blob and the private group state must
    // begin after it: a blob cut anywhere in the public group state is
    // 'unknown'. A cut inside the private tail is deliberately not detected.
    r.skip(r.varint());
    if (r.remaining === 0) return undefined;
    if (admins.length === 0) return undefined; // no admins recorded: nothing to attribute
    return admins;
  } catch {
    return undefined; // truncated, corrupt or foreign: the caller reports 'unknown'
  }
}
