// app/src/themes/lagoon/manifest.ts
//
// GENERATED from ./themes.json (watercolor identity "Lagoon") — a light-paper
// theme following the shared light-paper watercolor pattern: white content surfaces +
// dark hue-tinted text (WCAG-AA gate passes by construction), a hue-derived
// brand scale, a hue-tinted paper appBg, and the "Lagoon" watercolor as a
// dynamic full-header banner with a captured 420x96 static fallback. Status +
// neutral tokens are shared across the watercolor themes (semantic, hue-independent).
// Auto-detected by scripts/generate-theme-registry.mjs's folder scan.
//
// Pure data: no Chakra import, no functions, no runtime schema.ts import.
import type { ThemeManifest } from '../schema';

export const manifest: ThemeManifest = {
  "id": "lagoon",
  "order": 13,
  "label": {
    "en": "Lagoon",
    "de": "Lagune"
  },
  "description": {
    "en": "Teal water washes, cool and clear.",
    "de": "Türkisgrüne Wasserverläufe, kühl und klar."
  },
  "previewColorScheme": "brand",
  "status": "stable",
  "colorScheme": "light",
  "colors": {
    "brand": [
      "#f0f9f7",
      "#d1f0e8",
      "#a7e7d7",
      "#71dfc4",
      "#3edbb3",
      "#21caa0",
      "#1da583",
      "#198066",
      "#155c4a",
      "#0f392e"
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
    "appBg": "#f2f5f4",
    "surfaceBg": "#ffffff",
    "surfaceMutedBg": "#f3f6f6",
    "surfaceRaisedBg": "#ffffff",
    "borderSubtle": "#d7e5e1",
    "borderStrong": "#82baac",
    "textMuted": "#506d65",
    "textStrong": "#1a2825",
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
    "banner": "/theme-banners/lagoon.svg",
    "dynamic": {
      "banner": {
        "generator": "watercolor",
        "style": {
          "anchorHue": 165,
          "scheme": "monochromatic",
          "saturation": 73,
          "lightness": 42
        },
        "render": {
          "baseColor": "#d1f0e8",
          "zones": 5,
          "spreadH": 460,
          "spreadV": 239,
          "zoneSize": 340,
          "overlap": 1,
          "darkening": 0.7,
          "bleed": 50,
          "grain": 0.006,
          "layerProb": 0.7,
          "smoothness": 19,
          "accent": 0.13,
          "accentPos": 0.61,
          "halo": 12,
          "splatter": 3
        }
      }
    }
  }
};

export default manifest;
