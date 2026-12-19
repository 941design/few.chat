// Run from app/ after refreshing the avatar catalog or replacing an original.
// Optional argument: a directory of original <id>.png files for offline regeneration.
// Commit the output so static builds never need network or image tooling.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const { items } = JSON.parse(await readFile('src/data/avatarManifest.json', 'utf8'));
const directory = 'public/avatar-thumbs';
await mkdir(directory, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const { id, imageUrl } of items) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || imageUrl !== `//few.chat/assets/${id}.png`) {
      throw new Error(`Unexpected catalog entry for ${id}`);
    }
    const original = process.argv[2]
      ? await readFile(join(process.argv[2], id + '.png'))
      : await download('https:' + imageUrl);
    const webp = await page.evaluate(async (png) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      if (image.naturalWidth !== image.naturalHeight) throw new Error('Expected a square avatar');
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 144;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/webp', 0.88);
    }, original.toString('base64'));
    if (!webp.startsWith('data:image/webp;base64,')) throw new Error('WebP encoder unavailable');
    await writeFile(join(directory, id + '.webp'), Buffer.from(webp.split(',')[1], 'base64'));
  }
} finally {
  await browser.close();
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
