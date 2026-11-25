// @vitest-environment node
/**
 * VQ-S2-020: scripts/legacy-fixture/capture.mjs must refuse a different @rotheric/visuals
 * commit on a fresh install AND when resuming an already-installed scratch.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertSameVisualsCommit, pinnedCommit } from '../../../../../scripts/legacy-fixture/visualsLock.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const resolved = (sha: string) => `git+https://github.com/941design/ink.git#${sha}`;
const lockWith = (r: string | undefined) => ({ packages: { 'node_modules/@rotheric/visuals': { resolved: r } } });

describe('assertSameVisualsCommit', () => {
  it('accepts the same commit', () => {
    expect(() => assertSameVisualsCommit(resolved(SHA_A), lockWith(resolved(SHA_A)))).not.toThrow();
  });

  it('refuses a mismatched commit with an explanatory error', () => {
    expect(() => assertSameVisualsCommit(resolved(SHA_A), lockWith(resolved(SHA_B)))).toThrow(/refusing to copy a different build/);
  });

  it('fails closed when either pin is missing', () => {
    expect(() => assertSameVisualsCommit('', lockWith(resolved(SHA_A)))).toThrow(/cannot determine/);
    expect(() => assertSameVisualsCommit(resolved(SHA_A), lockWith(undefined))).toThrow(/cannot determine/);
    expect(() => assertSameVisualsCommit(resolved(SHA_A), {})).toThrow(/cannot determine/);
  });

  it('pinnedCommit only accepts a 40-hex fragment', () => {
    expect(pinnedCommit(resolved(SHA_A))).toBe(SHA_A);
    expect(pinnedCommit('git+https://x/y.git#abc')).toBeUndefined();
    expect(pinnedCommit(undefined)).toBeUndefined();
  });
});

describe('capture.mjs call ordering', () => {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.resolve(HERE, '../../../../../scripts/legacy-fixture/capture.mjs'), 'utf8');
  const body = src.slice(src.indexOf('function installLegacyApp()'));

  it('checks the visuals commit before the already-installed early return', () => {
    const check = body.indexOf('checkVisualsCommit(');
    const early = body.indexOf(".legacy-fixture-installed'))) return");
    expect(check).toBeGreaterThan(-1);
    expect(early).toBeGreaterThan(-1);
    expect(check).toBeLessThan(early);
  });

  it('checkVisualsCommit delegates to the shared helper against the main lockfile', () => {
    const fn = src.slice(src.indexOf('function checkVisualsCommit('), src.indexOf('function installLegacyApp()'));
    expect(fn).toMatch(/assertSameVisualsCommit\(legacyResolved, JSON\.parse\(readFileSync\(join\(REPO, 'app', 'package-lock\.json'\)/);
  });
});
