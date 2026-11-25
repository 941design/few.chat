// @vitest-environment node
/**
 * AC-LEG-3: app/src/lib/marmot/legacy/ must not import an MLS or Marmot
 * library — directly or through any relative / `@/` alias import it reaches.
 * This is a guard for the boundary rule; AC-LEG-1 carries the behaviour.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, '../../../..');
const LEGACY_DIR = path.join(APP_ROOT, 'src/lib/marmot/legacy');

const FORBIDDEN = [/^@internet-privacy\/marmot-ts(\/|$)/, /^ts-mls(\/|$)/, /^@941design\/marmot/];

/**
 * Every module specifier in static/dynamic imports, re-exports and require() calls.
 * Comment stripping is regex-based: a string literal containing `/*` (or `//` right after a
 * quote or colon) is not handled and could hide a following import from the scan.
 */
function specifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const out: string[] = [];
  const patterns = [
    /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
    /\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g,
  ];
  for (const re of patterns) for (const m of code.matchAll(re)) out.push(m[1]);
  return out;
}

function resolveLocal(from: string, spec: string, appRoot: string): string | undefined {
  const base = spec.startsWith('@/') ? path.join(appRoot, spec.slice(2)) : spec.startsWith('.') ? path.resolve(path.dirname(from), spec) : undefined;
  if (!base) return undefined;
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return undefined;
}

function listSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listSources(p) : /\.(ts|tsx|js|mjs)$/.test(e.name) ? [p] : [];
  });
}

/** Forbidden imports reachable from `roots` (the roots' own imports and everything they import locally). */
function scanForForbidden(roots: string[], appRoot: string): string[] {
  const seen = new Set<string>();
  const hits: string[] = [];
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of specifiers(readFileSync(file, 'utf8'))) {
      if (FORBIDDEN.some((re) => re.test(spec))) hits.push(`${path.relative(appRoot, file)} imports ${spec}`);
      const local = resolveLocal(file, spec, appRoot);
      if (local) queue.push(local);
    }
  }
  return hits;
}

describe('AC-LEG-3: legacy/ imports no MLS or Marmot library', () => {
  it('the module exists and has sources to scan', () => {
    expect(listSources(LEGACY_DIR).length).toBeGreaterThanOrEqual(3);
  });

  it('no forbidden import in legacy/ or anything it imports transitively', () => {
    expect(scanForForbidden(listSources(LEGACY_DIR), APP_ROOT)).toEqual([]);
  });

  it('only relative imports leave the module (nothing else, not even idb libraries)', () => {
    for (const file of listSources(LEGACY_DIR)) {
      for (const spec of specifiers(readFileSync(file, 'utf8'))) {
        expect(spec.startsWith('./') || spec.startsWith('../'), `${path.basename(file)} imports ${spec}`).toBe(true);
      }
    }
  });

  describe('the scanner itself fails on what it must (guard against a vacuous scan)', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'legacy-scan-'));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    const write = (name: string, body: string) => {
      const p = path.join(tmp, name);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, body);
      return p;
    };

    it('direct imports of each forbidden family', () => {
      for (const spec of ['@internet-privacy/marmot-ts', 'ts-mls', 'ts-mls/dist/x.js', '@941design/marmot', '@941design/marmot-react']) {
        const f = write(`d-${spec.replace(/\W/g, '_')}.ts`, `import { x } from '${spec}';\nexport const y = x;\n`);
        expect(scanForForbidden([f], tmp), spec).toHaveLength(1);
      }
    });

    it('re-exports, side-effect imports and dynamic imports', () => {
      const bodies = [
        `export * from 'ts-mls';`,
        `import 'ts-mls';`,
        `const m = await import('ts-mls');`,
        `const m = require('ts-mls');`,
        'const m = await import(`ts-mls`);',
        'const m = require(`ts-mls`);',
      ];
      for (const [i, body] of bodies.entries()) {
        expect(scanForForbidden([write(`e-${i}.ts`, body)], tmp), body).toHaveLength(1);
      }
    });

    it('transitive relative imports, including through an index file and the @/ alias', () => {
      write('leaf/bad.ts', `import { z } from 'ts-mls';\nexport const q = z;\n`);
      write('leaf/index.ts', `export * from './bad';\n`);
      const viaIndex = write('root-a.ts', `import { q } from './leaf';\nexport const r = q;\n`);
      expect(scanForForbidden([viaIndex], tmp)).toHaveLength(1);
      const viaAlias = write('root-b.ts', `import { q } from '@/leaf';\nexport const r = q;\n`);
      expect(scanForForbidden([viaAlias], tmp)).toHaveLength(1);
    });

    it('ignores mentions in comments and strings that are not imports', () => {
      const f = write('ok.ts', `// import x from 'ts-mls'\n/* import y from 'ts-mls' */\nexport const s = "from 'ts-mls'";\n`);
      expect(scanForForbidden([f], tmp)).toEqual([]);
    });
  });
});
