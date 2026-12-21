This is a [Next.js](https://nextjs.org/) project bootstrapped with [`create-next-app`](https://github.com/vercel/next.js/tree/canary/packages/create-next-app).

## Getting Started

Install dependencies with `npm ci` and lifecycle scripts enabled. The postinstall step applies the versioned Marmot patch in `patches/`. It preserves each relay's response to a failed group join publication so the client can explain the failure. When upgrading Marmot, check whether its delivery result includes per-relay reasons before updating or removing the patch.

Then run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `pages/index.tsx`. The page auto-updates as you edit the file.

This app is configured for static export via Next.js, so it does not use API routes under `pages/api`.

## Feature Notes

- Shared-group members are persisted into a contacts list for direct messaging.
- Contacts can be hidden or archived from that list. Hidden contacts stay in storage and can be revealed and unarchived later.

## Loading artwork and the QR scanner

The shared theme registry stores [fallback artwork paths](../docs/themes/authoring-guide.md#6-banner-and-asset-options).
A successful dynamic header render should make no requests to `/theme-banners/`.

The scan tab and inline scan buttons open a dialog immediately. Opening it loads
`QrScanBody`, which handles the camera and resolves contact and invitation links.
The dialog offers a retry if the download fails. The shared QR modal also
loads the camera only in scan mode. QR image generation lives separately in
`src/lib/generateQrDataUrl.ts`. Keep the profile name helpers
in `src/lib/displayName.ts` so startup code can use them independently of the
contact-card codec. Other features can still load shared dependencies separately.

To check the request behavior, run the Playwright specs `banner-decor` and
`mobile-qr-scanner-fab`. The `qr-scan-invite-camera` spec exercises decoding and
navigation using a simulated camera.

## Measuring startup

Run these commands from the repository root with Node.js, npm and Chrome or Chromium installed. Use `make playwright` for the project browser, or set `CHROME_PATH` to a browser executable.

```sh
make build
make lighthouse-local
make lighthouse
```

The local target snapshots the existing `app/out` export, prepares gzip responses and starts a temporary server on loopback. Rebuild after edits. Use `make lighthouse-local LOCAL_DIST=/path/to/export` to compare a saved export. The production target defaults to https://few.chat/ and accepts `LIGHTHOUSE_URL` for a running site. Neither audit deploys anything. The app can still contact external services during an audit.

Reports go under `test-results/lighthouse/`. Compare medians of at least three sequential mobile runs per build on the same idle machine. Check first paint, Speed Index, largest paint, blocking time and total bytes separately. The public homepage renders before the account session starts, so the build's first-load JavaScript figure excludes work that still runs in the background.

## Static assets

Inter and Cormorant Garamond are served from `public/fonts`. The source package versions and Unicode ranges are recorded in `styles/fonts.css`. Keep the licenses with the files. Theme validation checks coverage of requested weights.

Catalog thumbnails are a snapshot. Refresh them whenever originals change, even for replacements under existing IDs. From the repository root, after `make playwright`, run

```sh
(cd app && PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/playwright-few" node scripts/generate-avatar-thumbnails.mjs)
```

An optional argument points to a directory of original `<id>.png` files for offline regeneration. The script also records the hash of every original in `src/data/avatarThumbnailSources.json`. Review and commit that file and the generated WebP files in `app/public/avatar-thumbs` alongside catalog changes. Remove obsolete thumbnails when retiring entries. Stored profiles and shared cards continue to reference original URLs.

To find out whether the committed thumbnails still match the originals, add `--check`. It needs no browser, downloads the originals (or reads them from the optional directory) and lists stale, missing and left-over thumbnails.

```sh
(cd app && node scripts/generate-avatar-thumbnails.mjs --check)
```

Thumbnails are 144 pixels wide. Small avatars use them. Where an avatar is drawn larger than a thumbnail can cover at the screen's pixel density, as in the avatar picker on most screens, the browser loads the 512 pixel original instead.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js/) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/deployment) for more details.

### Messaging startup

In a fresh browser tab, inspect the User Timing marks in the Performance panel or run the following in DevTools.

```js
performance.getEntriesByType('mark')
  .filter(entry => entry.name.startsWith('few:messaging:'))
  .map(({ name, startTime }) => [name, Math.round(startTime)])
```

Times are milliseconds since navigation. Each mark records only the first occurrence in this document. No identity or message data is recorded.

| Mark suffix | Meaning |
| --- | --- |
| `requested` | Identity bundle requested after the wipe check and any first-visit grace period |
| `identity` | Local identity available in React, possibly before an external signer reconnects |
| `groups` | Group account lease held and session installed |
| `dm-subscribed` | Local DM handlers registered, prior to any guarantee of relay delivery |

The DM watcher waits for the authenticated inbox, unread scans and the group readiness check. Other watchers may already be connecting to the general publisher. Outbox discovery does not delay inbox registration. A newly admitted pairing updates the pending-contact bell before requesting the publisher for its best-effort profile reply.

A quiet first visit gives the homepage 500 ms before requesting identity and messaging in parallel. Saved accounts, direct routes and early interaction bypass the delay. Background startup remains automatic. Missing marks can reflect a pending wipe, unsupported storage, another tab holding the group lease, or a connection failure. Compare fresh and returning visits separately.

The relay suite's `dm-messaging-startup.spec.ts` holds individual development chunks to check both download paths. Use a static export for Lighthouse comparisons. The two environments have different bundling and timing.
