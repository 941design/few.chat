import { expect, it } from 'vitest';
import { getChakraTheme } from '@/src/themes/buildChakraTheme';
import { WCAG_AA_THRESHOLD, wcagRatio } from '@/src/themes/contrast';
import { APP_THEMES } from '@/src/themes/registry.generated';

it.each(Object.values(APP_THEMES))('keeps enabled button labels readable in $id', manifest => {
  const theme = getChakraTheme(manifest);
  const variants = theme.components.Button.variants;
  const { appBg, surfaceBg, surfaceMutedBg, surfaceRaisedBg } = manifest.colors;
  for (const colorScheme of ['brand', 'success', 'danger', 'warning', 'neutral'] as const) {
    const props = { theme, colorMode: 'light', colorScheme };
    const resolve = (token: string) => {
      if (token === 'white') return '#ffffff';
      const [scheme, step] = token.split('.');
      return theme.colors[scheme][step];
    };
    const solid = variants.solid(props);
    for (const bg of [solid.bg, solid._hover.bg, solid._active.bg]) {
      expect(wcagRatio(resolve(solid.color), resolve(bg)), bg).toBeGreaterThanOrEqual(WCAG_AA_THRESHOLD);
    }
    for (const variant of ['outline', 'ghost', 'link']) {
      const style = variants[variant](props);
      for (const state of [style, style._hover, style._active]) {
        const label = resolve(state.color ?? style.color);
        const surfaces = state.bg && state.bg !== 'transparent'
          ? [resolve(state.bg)]
          : [appBg, surfaceBg, surfaceMutedBg, surfaceRaisedBg];
        for (const bg of surfaces) {
          expect(wcagRatio(label, bg), `${variant} ${label} on ${bg}`).toBeGreaterThanOrEqual(WCAG_AA_THRESHOLD);
        }
      }
    }
  }
});
