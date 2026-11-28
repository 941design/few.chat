import { describe, it, expect, vi } from 'vitest';
import manifest from '@/src/data/avatarManifest.json';
import { pickRandomAvatar, ensureAvatar } from '@/src/lib/avatar';
import type { UserProfile } from '@/src/types';

const manifestUrls = new Set(manifest.items.map((item) => item.imageUrl));

describe('pickRandomAvatar', () => {
  it('can select every image in the bundled manifest', () => {
    const random = vi.spyOn(Math, 'random');
    try {
      const selected = new Set<string>();
      for (let index = 0; index < manifest.items.length; index += 1) {
        random.mockReturnValue((index + 0.5) / manifest.items.length);
        selected.add(pickRandomAvatar().imageUrl);
      }
      expect(selected).toEqual(manifestUrls);
    } finally {
      random.mockRestore();
    }
  });
});

describe('ensureAvatar', () => {
  it('backfills a random avatar when the profile has none', () => {
    const profile: UserProfile = { nickname: 'Jo', avatar: null };
    const ensured = ensureAvatar(profile);
    expect(ensured.avatar).not.toBeNull();
    expect(manifestUrls.has(ensured.avatar!.imageUrl)).toBe(true);
    // Nickname is preserved untouched.
    expect(ensured.nickname).toBe('Jo');
  });

  it('returns the same profile object unchanged when an avatar is already set', () => {
    const profile: UserProfile = {
      nickname: 'Jo',
      avatar: { imageUrl: '//few.chat/assets/existing.png' },
    };
    // Same reference — no needless copy, so no spurious persist/broadcast.
    expect(ensureAvatar(profile)).toBe(profile);
  });
});
