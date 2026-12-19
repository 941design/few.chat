// Run from app/ after refreshing the avatar catalog or replacing an original.
//   node scripts/generate-avatar-thumbnails.mjs [originals-dir]   regenerate
//   node scripts/generate-avatar-thumbnails.mjs --check [originals-dir]
// Optional directory: original <id>.png files for offline use.
// Commit the output so static builds never need network or image tooling.
//
// src/data/avatarThumbnailSources.json records the hash of the original each
// thumbnail was made from. --check compares the current originals with it and
// lists thumbnails that are stale, missing or left over, without a browser.
import { readFile, mkdir, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

// AvatarThumbnail.tsx declares these widths to the browser. Keep them in step.
const THUMBNAIL_SIZE = 144;
const ORIGINAL_SIZE = 512;

const args = process.argv.slice(2);
const check = args.includes('--check');
const originals = args.find(arg => arg !== '--check');
const { items } = JSON.parse(await readFile('src/data/avatarManifest.json', 'utf8'));
const directory = 'public/avatar-thumbs';
const sourcesFile = 'src/data/avatarThumbnailSources.json';

async function original({ id, imageUrl }) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || imageUrl !== `//few.chat/assets/${id}.png`) {
    throw new Error(`Unexpected catalog entry for ${id}`);
  }
  const png = originals ? await readFile(join(originals, id + '.png')) : await download('https:' + imageUrl);
  // The PNG header carries the pixel size at fixed offsets.
  if (png.readUInt32BE(16) !== ORIGINAL_SIZE || png.readUInt32BE(20) !== ORIGINAL_SIZE) {
    throw new Error(`Expected a ${ORIGINAL_SIZE}px square original for ${id}`);
  }
  return { png, hash: createHash('sha256').update(png).digest('hex') };
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

if (check) {
  const recorded = JSON.parse(await readFile(sourcesFile, 'utf8'));
  const shipped = new Set((await readdir(directory)).filter(name => name.endsWith('.webp')).map(name => name.slice(0, -5)));
  const problems = [];
  for (const item of items) {
    if (!shipped.delete(item.id)) problems.push(`missing thumbnail: ${item.id}`);
    else if ((await original(item)).hash !== recorded[item.id]) problems.push(`stale thumbnail: ${item.id}`);
  }
  for (const id of shipped) problems.push(`thumbnail without catalog entry: ${id}`);
  for (const problem of problems) console.error(problem);
  console.log(problems.length ? `${problems.length} thumbnail problem(s)` : `All ${items.length} thumbnails match their originals`);
  process.exit(problems.length ? 1 : 0);
}

await mkdir(directory, { recursive: true });
const { chromium } = await import('@playwright/test');
const browser = await chromium.launch();
const sources = {};
try {
  const page = await browser.newPage();
  for (const item of items) {
    const { png, hash } = await original(item);
    const webp = await page.evaluate(async ({ png, size }) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/webp', 0.88);
    }, { png: png.toString('base64'), size: THUMBNAIL_SIZE });
    if (!webp.startsWith('data:image/webp;base64,')) throw new Error('WebP encoder unavailable');
    await writeFile(join(directory, item.id + '.webp'), Buffer.from(webp.split(',')[1], 'base64'));
    sources[item.id] = hash;
  }
} finally {
  await browser.close();
}
await writeFile(sourcesFile, JSON.stringify(sources, null, 2) + '\n');
