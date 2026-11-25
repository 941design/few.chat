/**
 * The member display map of a group detail, shared by the live and the deprecated view: stored member profiles,
 * gaps filled from the global contact cache (which never confirms membership), and the own profile overlaid
 * (never depends on MLS). Pure.
 */
import type { MemberProfile } from '@/src/types';

type CachedMember = { nickname?: string; avatar?: MemberProfile['avatar']; updatedAt: string };

export function buildMemberProfileMap(input: {
  profiles: readonly MemberProfile[];
  memberPubkeys: readonly string[];
  contactCache: Record<string, CachedMember | undefined>;
  ownPubkey: string | null | undefined;
  ownProfile: { nickname?: string; avatar?: MemberProfile['avatar'] };
  now?: () => string;
}): { map: Record<string, MemberProfile>; confirmed: Set<string> } {
  const map: Record<string, MemberProfile> = {};
  // Members who have sent a profile in this group (confirmed membership). Provisional entries fill the display
  // name but do NOT confirm membership.
  const confirmed = new Set<string>();
  for (const p of input.profiles) {
    map[p.pubkeyHex] = p;
    if (!p.provisional) confirmed.add(p.pubkeyHex);
  }
  for (const pk of input.memberPubkeys) {
    const cached = input.contactCache[pk];
    if (!map[pk] && cached?.nickname) {
      map[pk] = { pubkeyHex: pk, nickname: cached.nickname, avatar: cached.avatar ?? null, updatedAt: cached.updatedAt };
    }
  }
  if (input.ownPubkey) {
    confirmed.add(input.ownPubkey);
    if (input.ownProfile.nickname) {
      map[input.ownPubkey] = {
        pubkeyHex: input.ownPubkey,
        nickname: input.ownProfile.nickname,
        avatar: input.ownProfile.avatar ?? null,
        updatedAt: (input.now ?? (() => new Date().toISOString()))(),
      };
    }
  }
  return { map, confirmed };
}
