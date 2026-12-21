// app/src/themes/forest/manifest.ts
//
// GENERATED from ./themes.json (watercolor identity "Forest") — a light-paper
// theme following the shared light-paper watercolor pattern: white content surfaces +
// dark hue-tinted text (WCAG-AA gate passes by construction), a hue-derived
// brand scale, a hue-tinted paper appBg, and the "Forest" watercolor as a
// dynamic full-header banner with a captured 420x96 static fallback. Status +
// neutral tokens are shared across the watercolor themes (semantic, hue-independent).
// Auto-detected by scripts/generate-theme-registry.mjs's folder scan.
//
// Pure data: no Chakra import, no functions, no runtime schema.ts import.
import type { ThemeManifest } from '../schema';

export const manifest: ThemeManifest = {
  "id": "forest",
  "order": 7,
  "label": {
    "en": "Forest",
    "de": "Wald"
  },
  "description": {
    "en": "Deep mossy greens, blended fresh on every visit.",
    "de": "Tiefe, moosige Grüntöne, bei jedem Besuch neu verlaufen."
  },
  "previewColorScheme": "brand",
  "status": "stable",
  "colorScheme": "light",
  "colors": {
    "brand": [
      "#f3f9f0",
      "#d9f0d1",
      "#b8e7a7",
      "#8fdf71",
      "#68db3e",
      "#4eca21",
      "#41a51d",
      "#348019",
      "#285c15",
      "#1a390f"
    ],
    "success": [
      "#effaf4",
      "#d0f1de",
      "#a8e6c2",
      "#79d8a0",
      "#51cd85",
      "#35b66b",
      "#2c9658",
      "#227745",
      "#195733",
      "#103720"
    ],
    "warning": [
      "#fdf8ed",
      "#f9e9c8",
      "#f4d69a",
      "#eebf63",
      "#e9ad35",
      "#d39517",
      "#ae7b13",
      "#8a610f",
      "#65470b",
      "#402d07"
    ],
    "danger": [
      "#fbeef0",
      "#f4cdd3",
      "#eba2af",
      "#e17083",
      "#d8465e",
      "#c22942",
      "#a02237",
      "#7e1b2b",
      "#5d1420",
      "#3b0c14"
    ],
    "neutral": [
      "#f4f4f6",
      "#dedde4",
      "#c2c0ce",
      "#a19eb3",
      "#86819c",
      "#6c6783",
      "#59556d",
      "#464356",
      "#34313f",
      "#211f28"
    ],
    "successBg": "#e8f7ee",
    "successBorder": "#a9dfbf",
    "successText": "#136a3c",
    "warningBg": "#fff3d6",
    "warningBorder": "#f0c96a",
    "warningText": "#7a5400",
    "dangerBg": "#fdeaea",
    "dangerBorder": "#f1a8a3",
    "dangerText": "#8a1f24",
    "appBg": "#f3f5f2",
    "surfaceBg": "#ffffff",
    "surfaceMutedBg": "#f4f7f3",
    "surfaceRaisedBg": "#ffffff",
    "borderSubtle": "#dae6d6",
    "borderStrong": "#8fbf7d",
    "textMuted": "#586d50",
    "textStrong": "#1e281a",
    "buttonColorScheme": "brand"
  },
  "typography": {
    "fonts": {
      "heading": "\"Cormorant Garamond\", Georgia, serif",
      "body": "\"Inter\", system-ui, sans-serif"
    },
    "fontLoad": [
      {
        "family": "Cormorant Garamond",
        "weights": [
          500,
          600,
          700
        ]
      },
      {
        "family": "Inter",
        "weights": [
          400,
          500,
          600
        ]
      }
    ]
  },
  "shape": {
    "radii": {
      "sm": "8px",
      "md": "14px",
      "lg": "20px",
      "xl": "26px",
      "2xl": "32px",
      "full": "9999px"
    }
  },
  "treatments": {
    "card": "softDrop",
    "button": "softDrop",
    "nav": "softDrop",
    "surface": "none",
    "iconSet": "line",
    "banner": "/theme-banners/forest.svg",
    "dynamic": {
      "banner": {
        "generator": "watercolor",
        "style": {
          "anchorHue": 104,
          "scheme": "monochromatic",
          "saturation": 85,
          "lightness": 21
        },
        "render": {
          "baseColor": "#d9f0d1",
          "zones": 5,
          "spreadH": 460,
          "spreadV": 224,
          "zoneSize": 340,
          "overlap": 1,
          "darkening": 0.7,
          "bleed": 50,
          "grain": 0.01,
          "layerProb": 0.7,
          "smoothness": 12,
          "accent": 0.19,
          "accentPos": 0.41000000000000003,
          "halo": 12,
          "splatter": 3
        }
      }
    }
  }
};

export default manifest;
