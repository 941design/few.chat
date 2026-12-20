// app/src/components/ThemeIcon.tsx
//
// Renders a themed icon by resolving `manifest.treatments.iconSet`
// (canonical path — architecture.md's Implementation Constraint 10) against
// `treatments/iconSets.ts`'s icon-name -> iconify-id maps (S1 moved
// `ICON_MAP` there, renamed to `ICON_SETS`, and renamed its sub-keys to the
// manifest vocabulary: `default` -> `line`, `toy` -> `filled`, `pixel` ->
// `pixel`). Every currently-mapped icon name resolves to the same iconify id
// per theme as the pre-refactor `ICON_MAP` (AC-UX-2 / AC11).
//
// Boundary Rules: ThemeIcon -> treatments/iconSets (value), lib/theme (type
// only for the hook's definition shape, sourced indirectly via useAppTheme).
import React from 'react';
import { addCollection, Icon } from '@iconify/react';
import lucide from '@/src/data/lucide.json';
import { useAppTheme } from '@/src/hooks/useMoodTheme';
import { resolveIconId, type IconSetName } from '@/src/themes/treatments/iconSets';

// Subset of @iconify-json/lucide 1.2.168, licensed in public/lucide-LICENSE.txt.
// Resolve the shipped line icons during static export and on offline visits.
addCollection(lucide);

type ThemeIconProps = {
  name: string;
  size?: number | string;
  color?: string;
  className?: string;
  style?: React.CSSProperties;
  'aria-hidden'?: boolean;
};

function ThemeIcon({
  name,
  size = 20,
  color,
  className,
  style,
  'aria-hidden': ariaHidden = true,
}: ThemeIconProps) {
  const { activeThemeDefinition } = useAppTheme();
  const iconId = resolveIconId(name, activeThemeDefinition.treatments.iconSet);

  if (!iconId) {
    return null;
  }

  return (
    <Icon
      icon={iconId}
      ssr={iconId.startsWith('lucide:')}
      width={size}
      height={size}
      color={color}
      className={className}
      style={{ display: 'inline-block', verticalAlign: 'middle', flexShrink: 0, ...style }}
      aria-hidden={ariaHidden}
    />
  );
}

export default React.memo(ThemeIcon);

/** Get the raw icon identifier for use in non-React contexts. */
export function getThemeIconId(name: string, iconSet: IconSetName): string {
  return resolveIconId(name, iconSet);
}
