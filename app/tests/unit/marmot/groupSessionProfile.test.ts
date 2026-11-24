import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createGroupProfileActions } from '@/src/lib/marmot/groupSessionProfile';
import { loadProfileRequestMemo } from '@/src/lib/marmot/profileRequestStorage';
import { createGroupRumorSender, createOwnRowTracker, type SendableGroup } from '@/src/lib/marmot/send';

describe('group profile session', () => {
  it('skips fenced groups in both startup profile passes while sending to a writable group', async () => {
    const pubkey = 'ab'.repeat(32);
    const peer = 'cd'.repeat(32);
    const send = vi.fn<SendableGroup['send']>().mockResolvedValue(undefined);
    const healthy = {
      id: 'profile-startup-healthy', members: () => [pubkey, peer],
      send, pendingIntents: async () => [],
    };
    const groupOf = vi.fn(async () => healthy as never);
    const tracker = createOwnRowTracker({ ports: { setStatus: () => {} } });
    const actions = createGroupProfileActions({
      pubkey,
      signer: { signEvent: async (draft: object) => ({ ...draft, id: 'id', pubkey, sig: 'sig' }) } as never,
      sender: createGroupRumorSender({ ownPubkey: pubkey, tracker }),
      groupOf,
      profile: () => ({ nickname: 'Name', avatar: null }) as never,
      writable: () => true,
      isFenced: (id) => id !== healthy.id,
    });
    const ids = ['profile-startup-fenced', healthy.id];
    vi.stubGlobal('window', {});
    try {
      await actions.recoverMissingOwnProfiles(ids);
      await actions.requestProfiles(ids);
      expect(groupOf).not.toHaveBeenCalledWith(ids[0]);
      expect(send.mock.calls.map(([{ type, rumor }]) => [type, rumor.kind])).toEqual([
        ['application', 0], ['application', 30],
      ]);
      expect(await loadProfileRequestMemo(ids[0], peer)).toBeNull();
    } finally {
      await actions.dispose();
      tracker.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('continues the startup sweep when an earlier group fences after the roster read', async () => {
    const pubkey = 'ab'.repeat(32);
    const peer = 'cd'.repeat(32);
    const first = 'profile-fences-during-sweep';
    const second = 'profile-remains-writable';
    let fenced = false;
    const send = vi.fn();
    const actions = createGroupProfileActions({
      pubkey, signer: {} as never,
      sender: { sendGroupRumor: send } as never,
      groupOf: async (id) => ({ id, members: () => {
        if (id === first) fenced = true;
        return [pubkey, peer];
      } }) as never,
      profile: () => ({} as never), writable: () => true,
      isFenced: (id) => id === first && fenced,
    });
    vi.stubGlobal('window', {});
    try {
      await actions.requestProfiles([first, second]);
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: second }), expect.any(Number), expect.any(String), []);
      expect(await loadProfileRequestMemo(first, peer)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fences startup profile recovery when the account loses its lease during signing', async () => {
    let started!: () => void;
    let release!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const signing = new Promise<void>((resolve) => { release = resolve; });
    let writable = true;
    const pubkey = 'ab'.repeat(32);
    const send = vi.fn();
    const actions = createGroupProfileActions({
      pubkey,
      signer: { signEvent: async (draft: object) => {
        started();
        await signing;
        return { ...draft, id: 'id', pubkey, sig: 'sig' };
      } } as never,
      sender: { sendGroupRumor: send } as never,
      groupOf: async () => ({ id: 'pending-startup-profile' }) as never,
      profile: () => ({ nickname: 'Name', avatar: null }) as never,
      writable: () => writable,
    });
    const recovery = actions.recoverMissingOwnProfiles(['pending-startup-profile']);
    await begun;
    writable = false;
    release();
    await recovery;
    expect(send).not.toHaveBeenCalled();
    await actions.dispose();
  });

  it('fences a startup request that reaches memo storage after disposal', async () => {
    let release!: () => void;
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const peer = 'cd'.repeat(32);
    const actions = createGroupProfileActions({
      pubkey: 'ab'.repeat(32), signer: {} as never,
      sender: { sendGroupRumor: vi.fn() } as never,
      groupOf: async () => { started(); await pending; return { members: () => [peer] } as never; },
      profile: () => ({} as never), writable: () => true,
    });
    const request = actions.requestProfiles(['profile-fence']);
    await begun;
    await actions.dispose();
    release();
    await expect(request).rejects.toThrow('not writable');
    expect(await loadProfileRequestMemo('profile-fence', peer)).toBeNull();
  });
  it('reports interactive profile sends only after the send succeeds', async () => {
    const hook = vi.fn();
    vi.stubGlobal('window', { __fewTest: { onRumorSent: hook } });
    const send = vi.fn().mockRejectedValueOnce(new Error('send failed')).mockResolvedValueOnce({});
    const actions = createGroupProfileActions({
      pubkey: 'ab'.repeat(32),
      signer: { signEvent: async (draft: object) => ({ ...draft, id: 'id', pubkey: 'pk', sig: 'sig' }) } as never,
      sender: { sendGroupRumor: send } as never,
      groupOf: async () => ({} as never), profile: () => ({} as never), writable: () => true,
    });
    const profile = { nickname: 'Name', avatar: null } as never;
    try {
      expect(await actions.publishProfile(profile, ['g'], vi.fn())).toBe(false);
      expect(hook).not.toHaveBeenCalled();
      expect(await actions.publishProfile(profile, ['g'], vi.fn())).toBe(true);
      expect(hook).toHaveBeenCalledExactlyOnceWith(0);
    } finally { vi.unstubAllGlobals(); }
  });

});
