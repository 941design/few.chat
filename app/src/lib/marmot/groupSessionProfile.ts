import type { EventSigner } from 'applesauce-core';
import type { MarmotGroup } from '@941design/marmot';
import type { UserProfile } from '@/src/types';
import { loadMemberProfiles } from './groupStorage';
import { loadProfileRequestMemo, recordRequestEmitted } from './profileRequestStorage';
import { PROFILE_RUMOR_KIND, serialiseProfileUpdate } from './profileSync';
import { PROFILE_REQUEST_KIND } from './profileRequestSync';
import { sweepStaleProfiles } from './profileRequestRunner';
import type { GroupRumorSender } from './send';

interface ProfileActionsOptions {
  pubkey: string;
  signer: EventSigner;
  sender: GroupRumorSender;
  groupOf(id: string): Promise<MarmotGroup | undefined>;
  profile(): UserProfile;
  writable(): boolean;
  isFenced?: (groupId: string) => boolean;
}

export function createGroupProfileActions(options: ProfileActionsOptions) {
  let disposed = false;
  const writes = new Set<Promise<unknown>>();
  const canWriteGroup = (id: string) => !disposed && options.writable() && !options.isFenced?.(id);
  const recordMemo: typeof recordRequestEmitted = (...args) => {
    if (disposed || !options.writable()) return Promise.reject(new Error('Group session is not writable'));
    if (options.isFenced?.(args[0])) return Promise.resolve();
    const write = recordRequestEmitted(...args);
    writes.add(write);
    void write.then(() => writes.delete(write), () => writes.delete(write));
    return write;
  };
  async function dispose() {
    disposed = true;
    await Promise.allSettled([...writes]);
  }

  async function sendOwnProfile(groupId: string): Promise<void> {
    if (!canWriteGroup(groupId)) return;
    const group = await options.groupOf(groupId);
    if (!group || !canWriteGroup(groupId)) return;
    try {
      const payload = await serialiseProfileUpdate(options.profile(), options.signer);
      if (!canWriteGroup(groupId)) return;
      await options.sender.sendGroupRumor(group, PROFILE_RUMOR_KIND, payload, []);
    } catch (error) {
      console.warn('[group profile] background send failed', error);
    }
  }

  async function recoverMissingOwnProfiles(groupIds: readonly string[]): Promise<void> {
    await Promise.all(groupIds.map(async (groupId) => {
      const profiles = await loadMemberProfiles(groupId);
      const ownProfile = profiles.some((profile) => profile.pubkeyHex === options.pubkey &&
        !profile.provisional && profile.signedEvent?.pubkey === options.pubkey);
      if (!ownProfile) await sendOwnProfile(groupId);
    }));
  }

  async function requestProfiles(groupIds: string[]): Promise<void> {
    await sweepStaleProfiles({
      groupIds: groupIds.filter(canWriteGroup),
      selfPubkeyHex: options.pubkey,
      now: Date.now(),
      getGroupMembers: async (groupId) => [...(await options.groupOf(groupId))?.members() ?? []],
      loadProfile: async (groupId, targetPubkey) => {
        const profiles = await loadMemberProfiles(groupId);
        return profiles.find(({ pubkeyHex }) => pubkeyHex === targetPubkey);
      },
      loadMemo: loadProfileRequestMemo,
      recordEmitted: recordMemo,
      sendRumor: async (groupId, content) => {
        if (!canWriteGroup(groupId)) return;
        const group = await options.groupOf(groupId);
        if (!group || !canWriteGroup(groupId)) return;
        await options.sender.sendGroupRumor(group, PROFILE_REQUEST_KIND, content, []);
        if (process.env.NODE_ENV !== 'production') {
          (window as Window & { __fewTest?: { onRumorSent?: (kind: number) => void } })
            .__fewTest?.onRumorSent?.(PROFILE_REQUEST_KIND);
        }
      },
    });
  }

  async function publishProfile(profile: UserProfile, groupIds: string[], signFailed: () => void): Promise<boolean> {
    groupIds = groupIds.filter(canWriteGroup);
    if (!groupIds.length) return true;
    let payload: string;
    try {
      if (process.env.NODE_ENV !== 'production' &&
          (window as Window & { __fewTest?: { forceProfileSignerFailure?: boolean } }).__fewTest?.forceProfileSignerFailure) {
        throw new Error('Profile signer unavailable');
      }
      payload = await serialiseProfileUpdate(profile, options.signer);
    } catch {
      signFailed();
      return false;
    }

    const sent = await Promise.allSettled(groupIds.map(async (groupId) => {
      const group = await options.groupOf(groupId);
      if (!group || !canWriteGroup(groupId)) return false;
      await options.sender.sendGroupRumor(group, PROFILE_RUMOR_KIND, payload, []);
      if (process.env.NODE_ENV !== 'production') {
        (window as Window & { __fewTest?: { onRumorSent?: (kind: number) => void } })
          .__fewTest?.onRumorSent?.(PROFILE_RUMOR_KIND);
      }
      return true;
    }));
    return sent.some((result) => result.status === 'fulfilled' && result.value);
  }

  return { sendOwnProfile, recoverMissingOwnProfiles, requestProfiles, publishProfile, dispose };
}
