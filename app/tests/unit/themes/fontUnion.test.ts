import { describe, expect, it } from 'vitest';
import { buildThemeFonts } from '@/src/themes/fontUnion';
import { lightManifestFixture, darkContentSurfaceManifestFixture } from './fixtures';

describe('themes/fontUnion: buildThemeFonts', () => {
  it('unions fontLoad entries across manifests', () => {
    const fonts = buildThemeFonts([lightManifestFixture, darkContentSurfaceManifestFixture]);
    const families = fonts.map((f) => f.family).sort();
    expect(families).toEqual(['Inter', 'Press Start 2P', 'VT323'].sort());
  });

  it('dedupes a family appearing in more than one manifest, merging weights', () => {
    const manifestA = {
      ...lightManifestFixture,
      id: 'a',
      typography: { ...lightManifestFixture.typography, fontLoad: [{ family: 'Shared', weights: [400] }] },
    };
    const manifestB = {
      ...lightManifestFixture,
      id: 'b',
      typography: { ...lightManifestFixture.typography, fontLoad: [{ family: 'Shared', weights: [700] }] },
    };
    const fonts = buildThemeFonts([manifestA, manifestB]);
    expect(fonts).toHaveLength(1);
    expect(fonts[0].family).toBe('Shared');
    expect(fonts[0].weights).toEqual([400, 700]);
  });

  it('ORs the ital flag across duplicate-family entries', () => {
    const manifestA = {
      ...lightManifestFixture,
      id: 'a',
      typography: { ...lightManifestFixture.typography, fontLoad: [{ family: 'Shared', ital: false }] },
    };
    const manifestB = {
      ...lightManifestFixture,
      id: 'b',
      typography: { ...lightManifestFixture.typography, fontLoad: [{ family: 'Shared', ital: true }] },
    };
    const fonts = buildThemeFonts([manifestA, manifestB]);
    expect(fonts[0].ital).toBe(true);
  });
});
