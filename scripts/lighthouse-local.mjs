// Audit a production export over loopback. Gzip avoids the large transfer
// penalty of serving raw Next bundles with a plain development file server.
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';

const root = process.argv[2] ?? fileURLToPath(new URL('../app/out/', import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

// Snapshot only ordinary export files. Compression and filesystem timing
// stay outside the measured requests, and rebuilds during the audit cannot change served files.
const files = new Map();
async function snapshot(relative = '') {
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative + '/' + entry.name;
    if (entry.isDirectory()) await snapshot(path);
    if (!entry.isFile()) continue;
    const body = await readFile(join(root, path));
    const ext = extname(path);
    const gzip = ['.js', '.html', '.css', '.json', '.svg'].includes(ext) ? gzipSync(body) : undefined;
    files.set(path, { body, gzip, type: types[ext] ?? 'application/octet-stream' });
  }
}
await snapshot();
if (!files.has('/index.html')) throw new Error('Missing static homepage. Run make build first.');

const server = createServer((req, res) => {
  let path;
  try {
    path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    return res.writeHead(400).end();
  }
  const file = files.get(path.endsWith('/') ? path + 'index.html' : path);
  if (!file) return res.writeHead(404).end();
  res.setHeader('Content-Type', file.type);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Vary', 'Accept-Encoding');
  const encodings = (req.headers['accept-encoding'] ?? '').split(',').map(value => value.trim());
  if (file.gzip && encodings.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(file.gzip);
  } else {
    res.end(file.body);
  }
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const url = `http://127.0.0.1:${server.address().port}/`;
  const child = spawn('bash', [fileURLToPath(new URL('./lighthouse.sh', import.meta.url)), url], { stdio: 'inherit' });
  const [code] = await once(child, 'exit');
  process.exitCode = code ?? 1;
} finally {
  server.close();
}
