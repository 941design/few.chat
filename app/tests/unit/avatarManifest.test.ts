import { readdirSync, readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import manifest from '@/src/data/avatarManifest.json';
import thumbnailSources from '@/src/data/avatarThumbnailSources.json';

describe('avatarManifest', () => {
  it('ships a static WebP thumbnail for every catalog entry', () => {
    for (const { id } of manifest.items) {
      const bytes = readFileSync(new URL(`../../public/avatar-thumbs/${id}.webp`, import.meta.url));
      expect(bytes.toString('ascii', 8, 12), id).toBe('WEBP');
    }
  });

  // Whether a thumbnail still matches its original needs the originals:
  // `node scripts/generate-avatar-thumbnails.mjs --check` compares them.
  it('ships no thumbnail without a catalog entry and records the original of each one', () => {
    const ids = manifest.items.map(item => item.id).sort();
    const shipped = readdirSync(new URL('../../public/avatar-thumbs/', import.meta.url)).map(name => name.replace(/\.webp$/, '')).sort();
    expect(shipped).toEqual(ids);
    expect(Object.keys(thumbnailSources).sort()).toEqual(ids);
    for (const hash of Object.values(thumbnailSources)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('declares the generated pixel widths to the browser', () => {
    const script = readFileSync(new URL('../../scripts/generate-avatar-thumbnails.mjs', import.meta.url), 'utf8');
    const component = readFileSync(new URL('../../src/components/AvatarThumbnail.tsx', import.meta.url), 'utf8');
    const [, thumbnail] = script.match(/const THUMBNAIL_SIZE = (\d+);/)!;
    const [, original] = script.match(/const ORIGINAL_SIZE = (\d+);/)!;
    expect(component).toContain(`const THUMBNAIL_WIDTH = ${thumbnail};`);
    expect(component).toContain(`const ORIGINAL_WIDTH = ${original};`);
  });

  it('every imageUrl uses a protocol-relative or https URL, not http://', () => {
    /**
     * Regression test: avatar images blocked by mixed-content policy on HTTPS
     *
     * Bug report: bug-reports/avatar-images-placeholder-mobile.md
     * Fixed: 2026-03-24
     * Root cause: imageUrl fields were hardcoded as http:// URLs; browsers silently
     *   block HTTP image loads from HTTPS pages (mixed-content policy), causing
     *   all avatar images to show placeholders on mobile and production.
     *
     * Protection: Ensures no future manifest regeneration re-introduces http:// imageUrls.
     */
    for (const item of manifest.items) {
      expect(
        item.imageUrl,
        `Avatar ${item.id} has an http:// imageUrl — must use protocol-relative (//) or https://`
      ).not.toMatch(/^http:\/\//);
    }
  });
});
