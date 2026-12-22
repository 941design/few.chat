import type { StyleFunctionProps } from '@chakra-ui/react';
import { WCAG_AA_THRESHOLD, wcagRatio } from '../contrast';
import type { ThemeManifest } from '../schema';

// Chakra uses white labels on solid buttons and tints the background of
// outline and ghost buttons on hover and press. Resolve each palette once.
export function buttonTheme({ colors }: ThemeManifest) {
  const surfaces = [colors.appBg, colors.surfaceBg, colors.surfaceRaisedBg, colors.surfaceMutedBg];
  const palettes = new Map<string, { fill: string; hover: string; active: string; label: string }>();
  for (const scheme of ['brand', 'success', 'danger', 'warning', 'neutral'] as const) {
    const scale = colors[scheme];
    const shade = (start: number, backgrounds: string[]) => {
      const index = scale.findIndex((color, i) =>
        i >= start && backgrounds.every(bg => wcagRatio(color, bg) >= WCAG_AA_THRESHOLD)
      );
      return index < 0 ? 9 : index;
    };
    const fill = shade(5, ['#ffffff']);
    const label = shade(6, [...surfaces, scale[0], scale[1]]);
    const token = (index: number) => `${scheme}.${Math.min(index, 9) * 100}`;
    palettes.set(scheme, {
      fill: token(fill), hover: token(fill + 1), active: token(fill + 2), label: token(label),
    });
  }

  const palette = ({ colorMode, colorScheme }: StyleFunctionProps) =>
    colorMode === 'light' ? palettes.get(colorScheme) : undefined;
  const text = (props: StyleFunctionProps) => {
    const colors = palette(props);
    return colors ? { color: colors.label } : {};
  };

  const variants = {
    solid(props: StyleFunctionProps) {
      const colors = palette(props);
      if (!colors) return {};
      return {
        bg: colors.fill,
        _hover: { bg: colors.hover, _disabled: { bg: colors.fill } },
        _active: { bg: colors.active },
      };
    },
    outline: text,
    ghost: text,
    link: (props: StyleFunctionProps) => ({ ...text(props), _active: text(props) }),
  };

  // The navigation and chat controls also include native buttons.
  const brand = palettes.get('brand')!;
  return {
    components: { Button: { variants } },
    semanticTokens: {
      colors: {
        actionText: brand.label,
        actionBg: brand.fill,
        actionHoverBg: brand.hover,
      },
    },
  };
}
