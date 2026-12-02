/**
 * activeGroupGates.ts — the roster gates of the admin channel's INBOUND side, read from the LIVE library group handle.
 *
 * DELIBERATE DIVERGENCE from `handlers/groupGates.ts` (`createGroupGates`): that gate answers "is admin" from the raw
 * `group.admins` (the listed `adminPubkeys`), which still names an admin who no longer holds a leaf (removed without
 * demotion, or listed before their Welcome was accepted). Link PRIVATE KEYS travel on this channel, so authority here
 * must be exactly the library's own: `group.activeAdmins()` (the listed admins that hold a current leaf; the library
 * uses it for every authority decision). Whether the chat handlers should move to the active form too is a separate
 * decision; `createGroupGates` and its other users are left untouched.
 *
 *   - `isGroupAdmin`: the pubkey is in `group.activeAdmins()`.
 *   - `isGroupMember`: the pubkey is in `group.members()`, which the library reads from the ratchet tree (leaf holders),
 *     so the parking rule (AC-SEC-5) only ever parks a message of a current leaf holder.
 *   - A group that is no longer held answers `false` (fail closed); an accessor that throws makes the gate reject, so
 *     the caller can tell "unreadable" from "not an admin".
 *
 * Pure module: no React, no context, no client construction.
 */
/** The part of the library group handle this gate reads (both live, synchronous accessors). */
interface ActiveGateGroup {
  members(): readonly string[];
  activeAdmins(): readonly string[];
}

type ActiveGroupOf = (groupId: string) => Promise<ActiveGateGroup | undefined>;

interface ActiveGroupGates {
  isGroupAdmin(groupId: string, pubkeyHex: string): Promise<boolean>;
  isGroupMember(groupId: string, pubkeyHex: string): Promise<boolean>;
}

const lower = (hex: string): string => (typeof hex === 'string' ? hex.toLowerCase() : '');

export function createActiveGroupGates(groupOf: ActiveGroupOf): ActiveGroupGates {
  if (typeof groupOf !== 'function') throw new TypeError('createActiveGroupGates: required port "groupOf" is missing or not a function');
  return {
    async isGroupAdmin(groupId, pubkeyHex) {
      const who = lower(pubkeyHex);
      if (who.length === 0) return false;
      const group = await groupOf(groupId);
      return group ? group.activeAdmins().some((admin) => lower(admin) === who) : false;
    },
    async isGroupMember(groupId, pubkeyHex) {
      const who = lower(pubkeyHex);
      if (who.length === 0) return false;
      const group = await groupOf(groupId);
      return group ? group.members().some((member) => lower(member) === who) : false;
    },
  };
}
