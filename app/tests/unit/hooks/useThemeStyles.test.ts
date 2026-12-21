// app/tests/unit/hooks/useThemeStyles.test.ts
//
// Locks `computeThemeStyles()` — the pure core of `useThemeStyles()` —
// against FROZEN, independently hardcoded expectations (never derived from
// `treatments/elevation.ts` / `treatments/patterns.ts`, which would make
// this a tautology that can never fail). Exercises the exact manifest-driven
// lookup path `useThemeStyles()` uses at runtime (`computeThemeStyles` takes
// a real `AppThemeDefinition`, not a mock).
//
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeThemeStyles } from '@/src/hooks/useThemeStyles';
import { APP_THEMES } from '@/src/lib/theme';
import type { AppThemeName } from '@/src/lib/theme';

// Spring represents the surface treatments. Check every shipped fallback separately.
const THEME_IDS: AppThemeName[] = ['spring'];
const BANNER_IDS = Object.keys(APP_THEMES) as AppThemeName[];
const FROZEN = { card: {}, button: {}, nav: {}, surface: {}, contentPanel: null };

describe('computeThemeStyles (AC-UX-1 / AC10): byte-identical per-theme BoxProps', () => {
  it.each(THEME_IDS)('%s: returns exactly the six ThemeStyles fields, no visualStyle/isFunTheme', (id) => {
    const result = computeThemeStyles(APP_THEMES[id]);
    expect(Object.keys(result).sort()).toEqual(
      ['bannerDecorStyle', 'buttonStyle', 'cardStyle', 'contentPanelStyle', 'navStyle', 'surfaceStyle'].sort()
    );
    expect(result).not.toHaveProperty('visualStyle');
    expect(result).not.toHaveProperty('isFunTheme');
  });

  it.each(THEME_IDS)('%s: cardStyle/buttonStyle/navStyle/surfaceStyle match the FROZEN values', (id) => {
    const result = computeThemeStyles(APP_THEMES[id]);
    expect(result.cardStyle).toEqual(FROZEN.card);
    expect(result.buttonStyle).toEqual(FROZEN.button);
    expect(result.navStyle).toEqual(FROZEN.nav);
    expect(result.surfaceStyle).toEqual(FROZEN.surface);
  });

  it.each(THEME_IDS)('%s: contentPanelStyle matches the FROZEN value (null for the light spring theme)', (id) => {
    const result = computeThemeStyles(APP_THEMES[id]);
    expect(result.contentPanelStyle).toEqual(FROZEN.contentPanel);
  });

  it('reflects treatments: a synthetic manifest with a raw card override changes the computed cardStyle', () => {
    // Proves computeThemeStyles genuinely reads the manifest rather than
    // returning a constant — a raw override must flow into the output.
    const withOverride = {
      ...APP_THEMES.spring,
      treatments: {
        ...APP_THEMES.spring.treatments,
        overrides: { card: { borderWidth: '5px' } },
      },
    };
    const result = computeThemeStyles(withOverride);
    expect(result.cardStyle).toEqual({ borderWidth: '5px' });
    expect(result.cardStyle).not.toEqual(computeThemeStyles(APP_THEMES.spring).cardStyle);
  });

  describe('bannerDecorStyle: boxProps/style split hard contract', () => {
    it.each(THEME_IDS)('%s: boxProps is the fixed decoration-position object and never carries backgroundImage', (id) => {
      const { bannerDecorStyle } = computeThemeStyles(APP_THEMES[id]);
      expect(bannerDecorStyle).not.toBeNull();
      expect(bannerDecorStyle!.boxProps).toEqual({
        position: 'absolute',
        left: '0',
        top: '50%',
        transform: 'translateY(-50%)',
        w: 'clamp(220px, 33vw, 420px)',
        h: '96px',
        pointerEvents: 'none',
        zIndex: 0,
        opacity: 0.95,
      });
      expect(bannerDecorStyle!.boxProps).not.toHaveProperty('backgroundImage');
    });

    it.each(BANNER_IDS)('%s: style carries the external backgroundImage, distinct top-level object from boxProps', (id) => {
      const { bannerDecorStyle } = computeThemeStyles(APP_THEMES[id]);
      expect(bannerDecorStyle!.style.backgroundImage).toBe(`url("/theme-banners/${id}.svg")`);
      expect(bannerDecorStyle!.style.backgroundSize).toBe('100% 100%');
      expect(bannerDecorStyle!.style.backgroundRepeat).toBe('no-repeat');
      // Split contract: boxProps and style are two separate top-level keys,
      // never merged into one BoxProps (Chakra drops data-URI
      // backgroundImage when merged — architecture.md hard contract).
      expect(bannerDecorStyle).toHaveProperty('boxProps');
      expect(bannerDecorStyle).toHaveProperty('style');
      expect((bannerDecorStyle!.boxProps as Record<string, unknown>).style).toBeUndefined();
    });

    it.each(BANNER_IDS)('%s: ships the referenced SVG outside the registry', (id) => {
      const asset = APP_THEMES[id].treatments.banner;
      expect(asset).toBe(`/theme-banners/${id}.svg`);
      const svg = readFileSync(new URL(`../../../public${asset}`, import.meta.url), 'utf8');
      expect(svg).toMatch(/^<svg .*viewBox="0 0 420 96"/);
      expect(svg.trim()).toMatch(/<\/svg>$/);
    });
  });
});
