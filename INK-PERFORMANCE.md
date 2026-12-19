# Watercolor banners in Few · performance notes for Ink

Few uses `@rotheric/visuals` 0.1.2 (tag `visuals-v0.1.2`). Please profile the cost of **painting the generated SVG** alongside the JavaScript cost of constructing it. The largest difference in this experiment occurred after the SVG string was ready.

## What users see

Few measures its header after theme hydration, passes its CSS dimensions and Spring parameters to a dedicated worker, then sets the returned SVG as a percent-encoded CSS background. Browsers without worker construction support use a scheduled main-thread fallback. We need a fresh composition per load, at the measured size, with the current palette and visual character.

Two mobile Lighthouse 12.8.2 runs on few.chat on 19 December 2026 identified the 412 × 64 header decoration as the largest contentful paint (LCP) at 10.84 and 11.14 seconds. The latter attributed 450 ms to first byte, 9,585 ms to load delay, 3 ms to loading the data URL and 1,103 ms to render delay. These are simulated page timings. The delay includes application startup and scheduling. Neither delay isolates Ink.

## Isolated measurements

Headless Chromium 145 on Linux arm64 with GPU disabled, no CPU throttling, three warmups then 20 fresh compositions per width. Each pair is median / 95th percentile using nearest ranks. The browser test ran alongside other work, so use these figures for direction only.

| CSS size | Randomization through SVG return (ms) | SVG characters | Canvas draw and readback at 2× (ms) |
| --- | ---: | ---: | ---: |
| 412 × 64 | 0.5 / 2.1 | 34,590 / 40,302 | 196 / 510 |
| 820 × 64 | 0.4 / 1.7 | 35,421 / 44,979 | 208 / 404 |
| 1440 × 64 | 0.5 / 8.8 | 36,658 / 46,318 | 260 / 546 |

A separate Node 22.23.5 run with five warmups and 100 samples per width gave median generation times of 0.35, 0.29 and 0.29 ms respectively. Median path counts were 62, 61 and 63. Random parameters vary between runs.

## Reproduction

Run in a browser module with the package imported through a bundler. Call the function sequentially 23 times per width and discard the first three samples. Keep the raw SVG for each slow case to replay the same artwork. Version 0.1.2 also uses Math.random() for jitter, so parameters alone cannot guarantee an identical composition. For repeatable generator comparisons, record and replay the random stream in an isolated test harness.

```js
import { randomizeParams, renderSVG } from '@rotheric/visuals'

async function sample(width) {
  const start = performance.now()
  const params = Object.assign(randomizeParams(), {
    anchorHue: 146, scheme: 'complementary', saturation: 51, lightness: 45,
    baseColor: '#d5ebdf', zones: 5, spreadH: 460, spreadV: 200, zoneSize: 340,
    overlap: 1, darkening: 0.7, bleed: 61, grain: 0.027, layerProb: 0.7,
    smoothness: 9, accent: 0.005, accentPos: 0.52, halo: 22, splatter: 3,
    format: 'banner', width, height: 64
  })
  const { svg } = renderSVG({ params })
  const generation = performance.now() - start
  const image = new Image(width, 64)
  image.src = 'data:image/svg+xml,' + encodeURIComponent(svg)
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = width * 2
  canvas.height = 128
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  const draw = performance.now()
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  ctx.getImageData(0, 0, canvas.width, canvas.height)
  return { generation, characters: svg.length, drawMs: performance.now() - draw, svg, params }
}
```

The draw timer excludes URL encoding and image decoding. It includes a synchronous pixel readback to force completion, which Few never performs. This software canvas test cannot predict CSS paint time on a phone.

## Suggested next experiment

1. Replay identical SVGs as CSS backgrounds on iOS Safari, Android Chrome and desktop at 1×, 2× and 3× pixel density. Record raster work, first visible frame, memory and any repaint on scroll.
2. Isolate turbulence and displacement, per-path blur, grain and blend groups one at a time in diagnostic builds. Compare against identical compositions to identify the expensive stage. These are hypotheses.
3. If one filter dominates, try bounding its intermediate surface or reusing its output. Check edge clipping, bleed, grain, transparency and colors with side-by-side screenshots before shipping any change. Keep the existing API and default artwork stable.
