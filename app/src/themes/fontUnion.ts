// app/src/themes/fontUnion.ts
//
// buildThemeFonts(manifests) -> FontLoad[] (deduplicated union across all
// manifests). The faces themselves are served locally from styles/fonts.css;
// themes-validation.test.ts checks that file against this union. Pure — no `@chakra-ui/react`, no runtime `schema.ts` import
// (architecture.md Boundary Rules: "fontUnion -> (nothing; pure ...)"; this
// module must itself be zod-free per AC-BOUND-1, since registry.generated.ts
// imports `buildThemeFonts` from here and is client-bundle-reachable).
//
// `ThemeManifest` is imported as a TYPE ONLY — fontUnion.ts has no runtime
// dependency edge to schema.ts.
import type { ThemeManifest } from './schema';

/**
 * A font family plus the load axes (weights / italic / subset) a theme
 * requests. Structurally mirrors (but is
 * declared independently of) `ThemeManifest['typography']['fontLoad'][number]`
 * — schema.ts has no dependency edge to fontUnion.ts, so the two are kept in
 * sync by hand rather than shared via import.
 */
export type FontLoad = {
  family: string;
  weights?: number[];
  ital?: boolean;
  subset?: string;
};

/**
 * Deduplicates `fontLoad` entries across all manifests by family name. When
 * the same family appears in more than one manifest, the union of `weights`
 * is taken (sorted ascending) and `ital` is OR'd, so one set of local faces
 * covers every theme that uses the family.
 */
export function buildThemeFonts(manifests: ThemeManifest[]): FontLoad[] {
  const byFamily = new Map<string, FontLoad>();

  for (const manifest of manifests) {
    for (const font of manifest.typography.fontLoad) {
      const existing = byFamily.get(font.family);
      if (!existing) {
        byFamily.set(font.family, {
          family: font.family,
          ...(font.weights ? { weights: [...font.weights].sort((a, b) => a - b) } : {}),
          ...(font.ital !== undefined ? { ital: font.ital } : {}),
          ...(font.subset !== undefined ? { subset: font.subset } : {}),
        });
        continue;
      }

      if (font.ital) {
        existing.ital = true;
      }
      if (font.weights && font.weights.length > 0) {
        const merged = new Set([...(existing.weights ?? []), ...font.weights]);
        existing.weights = Array.from(merged).sort((a, b) => a - b);
      }
      if (font.subset && !existing.subset) {
        existing.subset = font.subset;
      }
    }
  }

  return Array.from(byFamily.values());
}
