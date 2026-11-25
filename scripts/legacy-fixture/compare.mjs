#!/usr/bin/env node
// Compare a fresh legacy-fixture capture against the committed fixture.
//
//   node scripts/legacy-fixture/compare.mjs <fresh-dir> [--committed DIR]
//
// <fresh-dir> is a capture output dir (capture.mjs --out <dir>). The committed fixture
// defaults to app/tests/fixtures/legacy-9eef568. Group ids and key material legitimately
// differ between captures, so groups are matched by name within a profile.
// Emits a JSON summary on stdout; exits 1 on any mismatch, 2 on unusable input.
//   per profile:  pubkey equal
//   per group:    creator, admin set, member set equal
//   decoder:      for EVERY state row of every fresh profile, decodeLegacyAdmins(row) equals
//                 the admins of the fresh manifest group with that id (and no row is orphaned)
// The decoder (TypeScript) is bundled on the fly with the app's esbuild; nothing is written
// outside a temp dir that is removed afterwards.

import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const args = process.argv.slice(2);
const ci = args.indexOf('--committed');
const committedDir = resolve(ci >= 0 ? args[ci + 1] : join(REPO, 'app', 'tests', 'fixtures', 'legacy-9eef568'));
const freshDir = args.find((a, i) => !a.startsWith('--') && (ci < 0 || i !== ci + 1));
if (!freshDir) {
  console.error('usage: compare.mjs <fresh-dir> [--committed DIR]');
  process.exit(2);
}

const readJson = (dir, f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
const sorted = (a) => [...a].sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

async function loadDecoder() {
  const { buildSync } = createRequire(join(REPO, 'app', 'package.json'))('esbuild');
  const tmp = mkdtempSync(join(tmpdir(), 'legacy-compare-'));
  try {
    const outfile = join(tmp, 'decoder.mjs');
    buildSync({
      entryPoints: [join(REPO, 'app', 'src', 'lib', 'marmot', 'legacy', 'decodeLegacyState.ts')],
      bundle: true, format: 'esm', platform: 'node', outfile, logLevel: 'silent',
    });
    return (await import(pathToFileURL(outfile).href)).decodeLegacyAdmins;
  } finally {
    // The module is already evaluated; the temp bundle is no longer needed.
    rmSync(tmp, { recursive: true, force: true });
  }
}

const fresh = readJson(freshDir, 'manifest.json');
const committed = readJson(committedDir, 'manifest.json');
const decodeLegacyAdmins = await loadDecoder();

const summary = { fresh: freshDir, committed: committedDir, build: { fresh: fresh.build, committed: committed.build }, profiles: {}, decoder: [], pass: true };
const fail = () => { summary.pass = false; };
if (fresh.build !== committed.build) fail();

for (const label of new Set([...Object.keys(committed.profiles), ...Object.keys(fresh.profiles)])) {
  const c = committed.profiles[label];
  const f = fresh.profiles[label];
  const entry = (summary.profiles[label] = { present: Boolean(c && f), pubkeyEqual: false, groups: {} });
  if (!c || !f) { fail(); continue; }
  entry.pubkeyEqual = c.pubkey === f.pubkey;
  if (!entry.pubkeyEqual) fail();
  for (const name of new Set([...c.groups.map((g) => g.name), ...f.groups.map((g) => g.name)])) {
    const cg = c.groups.find((g) => g.name === name);
    const fg = f.groups.find((g) => g.name === name);
    if (!cg || !fg) { entry.groups[name] = { present: false }; fail(); continue; }
    const r = {
      present: true,
      creatorEqual: cg.creator === fg.creator,
      adminsEqual: same(cg.admins, fg.admins),
      membersEqual: same(cg.members, fg.members),
    };
    entry.groups[name] = r;
    if (!(r.creatorEqual && r.adminsEqual && r.membersEqual)) fail();
  }
}

const bytesOf = (v) => (v && v.$t === 'u8' ? Uint8Array.from(Buffer.from(v.hex, 'hex')) : v && v.bytes && v.bytes.$t === 'u8' ? Uint8Array.from(Buffer.from(v.bytes.hex, 'hex')) : undefined);
for (const [label, p] of Object.entries(fresh.profiles)) {
  const dump = readJson(freshDir, p.file);
  const rows = dump.indexedDB?.['few-groups-state']?.stores?.state?.rows ?? [];
  const byId = new Map(p.groups.map((g) => [g.id, g]));
  for (const [key, value] of rows) {
    const g = byId.get(key);
    const bytes = bytesOf(value);
    const got = bytes ? decodeLegacyAdmins(bytes, key) : undefined;
    const ok = Boolean(g && got && same(got, g.admins));
    summary.decoder.push({ profile: label, groupId: key, group: g?.name ?? null, manifestAdmins: g ? sorted(g.admins) : null, decodedAdmins: got ? sorted(got) : null, match: ok });
    if (!ok) fail();
  }
  for (const g of p.groups) {
    if (!rows.some(([k]) => k === g.id)) { summary.decoder.push({ profile: label, groupId: g.id, group: g.name, manifestAdmins: sorted(g.admins), decodedAdmins: null, match: false, note: 'manifest group has no state row' }); fail(); }
  }
}
if (summary.decoder.length === 0) fail();

console.log(JSON.stringify(summary, null, 2));
process.exit(summary.pass ? 0 : 1);
