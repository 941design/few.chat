// app/src/themes/schema.ts
//
// zod ThemeManifestSchema + inferred `ThemeManifest` type + validateManifest().
//
// This is the ONLY module in app/src/themes/ allowed a RUNTIME import of `zod`
// (architecture.md Boundary Rules; AC-BOUND-1). Every other client-bundle-
// reachable module in this tree must import `ThemeManifest` as a TYPE ONLY
// (`import type { ThemeManifest } from './schema'`), never at runtime, so
// `zod` never enters the client bundle.
//
// The manifest itself is pure data per spec.md §6.2: no Chakra import, no
// functions, fully serializable/zod-validatable. Enum-like fields
// (ElevationName, SurfacePatternName, IconSetName, ContentPanelName) are
// declared as literal unions INLINE here rather than imported from
// treatments/* — architecture.md's Boundary Rules do not grant schema.ts an
// edge to treatments/*, so the same literal values are independently
// declared in both places. They must be kept in sync by hand; see the
// authoring guide (S5) for the canonical treatment catalog.
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Shared primitive schemas
// ---------------------------------------------------------------------------

/** A localized string: English required, German optional (falls back to `en`). */
const LocalizedStringSchema = z
  .object({
    en: z.string().min(1),
    de: z.string().min(1).optional(),
  })
  .strict();

/**
 * A 10-step color scale expressed as an ordered tuple of hex/CSS color
 * strings, corresponding to steps [50, 100, 200, 300, 400, 500, 600, 700,
 * 800, 900] in that order. `createScale()` in buildChakraTheme.ts expands
 * this tuple into the `Record<number, string>` shape Chakra's `colors` theme
 * slot expects — kept as a flat tuple here (rather than pre-expanded) so
 * manifests can copy the same literal array style `theme.ts`'s themes used
 * pre-refactor (byte-identical migration, spec.md §6.8).
 */
const Scale10Schema = z.tuple([
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
]);

const ThemeColorSchemeSchema = z.enum(['brand', 'success', 'warning', 'danger']);

const ColorsSchema = z
  .object({
    brand: Scale10Schema,
    success: Scale10Schema,
    warning: Scale10Schema,
    danger: Scale10Schema,
    neutral: Scale10Schema,
    appBg: z.string(),
    backgroundImage: z.string().optional(),
    surfaceBg: z.string(),
    surfaceMutedBg: z.string(),
    surfaceRaisedBg: z.string(),
    borderSubtle: z.string(),
    borderStrong: z.string(),
    textMuted: z.string(),
    textStrong: z.string(),
    successBg: z.string(),
    successBorder: z.string(),
    successText: z.string(),
    warningBg: z.string(),
    warningBorder: z.string(),
    warningText: z.string(),
    dangerBg: z.string(),
    dangerBorder: z.string(),
    dangerText: z.string(),
    buttonColorScheme: ThemeColorSchemeSchema,
  })
  .strict();

/**
 * FontLoad — the family and axes a theme requests (see fontUnion.ts's
 * `buildThemeFonts`). Structurally duplicated
 * here (not imported) because schema.ts has no declared dependency edge to
 * fontUnion.ts.
 */
const FontLoadSchema = z
  .object({
    family: z.string().min(1),
    weights: z.array(z.number().int().positive()).optional(),
    ital: z.boolean().optional(),
    subset: z.string().optional(),
  })
  .strict();

const TypographySchema = z
  .object({
    fonts: z
      .object({
        heading: z.string().min(1),
        body: z.string().min(1),
        display: z.string().optional(),
      })
      .strict(),
    fontLoad: z.array(FontLoadSchema),
    fontSizes: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const ShapeSchema = z
  .object({
    radii: z.record(z.string(), z.string()).optional(),
    borderWidths: z.record(z.string(), z.string()).optional(),
  })
  .strict();

/** Matches treatments/elevation.ts's ElevationName (kept in sync by hand). */
const ElevationNameSchema = z.enum(['flat', 'softDrop', 'hardDrop', 'pixelBevel', 'floralGlow']);
/** Matches treatments/patterns.ts's SurfacePatternName. */
const SurfacePatternNameSchema = z.enum(['none', 'studs', 'grid', 'petals']);
/** Matches treatments/iconSets.ts's IconSetName. */
const IconSetNameSchema = z.enum(['line', 'filled', 'pixel']);
/** Matches treatments/elevation.ts's ContentPanelName. */
const ContentPanelNameSchema = z.enum(['panel']);

/**
 * Raw Chakra prop escape hatch, keyed by the surface it overrides. Left
 * permissive (`z.record(z.string(), z.unknown())` per surface) since zod
 * cannot meaningfully validate arbitrary Chakra style-prop shapes; the
 * authoring guide (S5) documents this escape hatch's stated limits (§3).
 */
const RawOverridesSchema = z
  .object({
    card: z.record(z.string(), z.unknown()).optional(),
    button: z.record(z.string(), z.unknown()).optional(),
    nav: z.record(z.string(), z.unknown()).optional(),
    surface: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/**
 * Closed, build-time generator catalog for dynamic (load-time-generated)
 * visual elements (spec.md §2 G2, §6 Architecture & seams). v1 has exactly
 * one entry, `'watercolor'`. Declared inline here — never imported from
 * `treatments/dynamicVisuals.ts` — following this file's own established
 * convention for enum-like fields (see header comment / ElevationNameSchema
 * etc. above): kept in sync by hand, pinned by a
 * themes-validation.test.ts describe block (AC-BOUND-1 carried guarantee,
 * mirroring the existing enum-catalog-schema-treatment-sync pattern) once
 * `treatments/dynamicVisuals.ts`'s `DYNAMIC_GENERATORS` registry exists (S2).
 * An out-of-catalog value MUST fail `.parse()` (AC-VAL-1).
 */
const DynamicGeneratorNameSchema = z.enum(['watercolor']);

/**
 * The pinned colour identity a dynamic element renders within (spec.md §5,
 * the converged ink contract). Composition varies per generation; this
 * token fixes the centre. Bounds are exact per the converged contract
 * (AC-VAL-2) — do not narrow or widen without re-confirming against
 * proposals/dynamic-banner/ink-channel-log.md.
 */
const StyleTokenSchema = z
  .object({
    anchorHue: z.number().min(0).max(359),
    scheme: z.enum([
      'monochromatic',
      'analogous',
      'analogous-accent',
      'split-complementary',
      'triadic',
      'complementary',
    ]),
    saturation: z.number().min(20).max(100),
    lightness: z.number().min(20).max(75),
  })
  .strict();

/**
 * A manifest-declared visual element generated at load time (spec.md §1/§6,
 * `treatments.dynamic.<surface>`). Additive: the presence of a dynamic
 * element never removes the requirement for the corresponding static
 * treatment (e.g. `treatments.banner` stays required — AC-STRUCT-2). This
 * shape is pure data; WHEN/HOW it renders is owned by
 * `treatments/dynamicVisuals.ts` (the generator registry, S2) and
 * `useDynamicBanner.ts` (the client-only render hook, S3) — schema.ts only
 * validates the declaration.
 */
const DynamicElementSchema = z
  .object({
    generator: DynamicGeneratorNameSchema,
    style: StyleTokenSchema,
    /** Unused in Phase A/v1 (banner only); admitted now so v2's button/card
     * fills (masked into a component shape) need no schema redesign. */
    clip: z.enum(['button', 'card', 'avatar']).optional(),
    /**
     * Perf-knob escape hatch (e.g. a "lite" vs "full" generation preset).
     * Left permissive (`z.record(z.string(), z.unknown())`, same escape
     * hatch as `RawOverridesSchema` above) since the exact knob field set
     * is not yet nailed down (architecture.md Open Questions) and zod
     * cannot meaningfully validate arbitrary per-generator knobs anyway.
     */
    render: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/**
 * `treatments.dynamic` — optional, additive sibling map next to the static
 * treatment fields (AC-STRUCT-1). A manifest that omits this key entirely
 * validates and renders exactly as before this epic (opt-in, purely
 * additive — spec.md §2 G1/G2). Only `banner` is implemented end-to-end in
 * Phase A; `background` is admitted now (v2 expands it) so the schema
 * shape does not need to change later.
 */
const DynamicTreatmentsSchema = z
  .object({
    banner: DynamicElementSchema.optional(),
    background: DynamicElementSchema.optional(),
  })
  .strict();

const TreatmentsSchema = z
  .object({
    card: ElevationNameSchema,
    button: ElevationNameSchema,
    nav: ElevationNameSchema,
    surface: SurfacePatternNameSchema,
    iconSet: IconSetNameSchema,
    banner: z.string(),
    contentPanel: ContentPanelNameSchema.optional(),
    overrides: RawOverridesSchema.optional(),
    dynamic: DynamicTreatmentsSchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// ThemeManifest
// ---------------------------------------------------------------------------

/**
 * The full per-theme manifest shape. `.strict()` at every object level
 * rejects unexpected/extra keys rather than silently passing them through
 * (so a typo'd or stray field fails loudly at `validateManifest()` time).
 */
export const ThemeManifestSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/, 'id must match ^[a-z][a-z0-9-]*$ and equal the folder basename'),
    order: z.number().int().positive(),
    label: LocalizedStringSchema,
    description: LocalizedStringSchema,
    previewColorScheme: ThemeColorSchemeSchema,
    author: z.string().optional(),
    license: z.string().optional(),
    status: z.enum(['stable', 'experimental', 'hidden']).optional(),
    colorScheme: z.enum(['light', 'dark']),
    colors: ColorsSchema,
    typography: TypographySchema,
    shape: ShapeSchema.optional(),
    treatments: TreatmentsSchema,
    contentSurface: z.boolean().optional(),
  })
  .strict();

export type ThemeManifest = z.infer<typeof ThemeManifestSchema>;

/**
 * Parses and validates raw data against `ThemeManifestSchema`. Throws
 * (zod's `ZodError`) on any missing/mistyped/extra field rather than
 * silently returning a partially-valid object — callers that want a
 * non-throwing result should use `ThemeManifestSchema.safeParse` directly.
 */
export function validateManifest(data: unknown): ThemeManifest {
  return ThemeManifestSchema.parse(data);
}
