#!/usr/bin/env node
// Legacy-fixture capture (epic marmot-migration-robustness, S2).
//
// Builds the DEPLOYED LEGACY BUILD (commit 9eef568) in a scratch git worktree
// OUTSIDE the main tree, drives it with Playwright against the e2e strfry relay
// (capture.spec.ts: three profiles, three groups, admin grant, chat), and writes
// the captured IndexedDB / lp_* localStorage / kind-30443 key package / manifest
// to app/tests/fixtures/legacy-9eef568/.
//
// Re-run:   node scripts/legacy-fixture/capture.mjs [--scratch DIR] [--out DIR] [--keep] [--resume[=DIR] | --publish-only[=DIR]]
//   (no flag)       fresh random scratch dir; deleted on success, KEPT on failure
//   --resume        reuse the newest few-legacy-fixture-* dir owned by the current user
//                   (worktree, fork tarballs and install are reused), then capture + publish;
//                   --resume=DIR names that directory explicitly (it must be a real directory,
//                   not a symlink, named few-legacy-fixture-*, owned by this user, mode 0700)
//   --publish-only  copy the staged `out/` of the newest owned scratch dir into the fixture dir
//   On failure the exact cleanup command and the exact --resume invocation are printed. Refuses to start while the e2e compose
//   project has running containers (the capture wipes the e2e relay).
//
// Requirements: git, node >= 20, npm, docker (compose), Playwright browsers in
// ~/.cache/playwright-few (what `make playwright` installs; override with
// LEGACY_FIXTURE_BROWSERS_PATH — an ambient PLAYWRIGHT_BROWSERS_PATH is ignored), and the private @rotheric/visuals package at the
// pinned commit already installed in app/node_modules (it is copied, never
// fetched). This script NEVER runs npm in the main tree; every npm call has the
// scratch directory as cwd and a scratch npm cache.
//
// Why the install is not a plain `npm ci`:
//  - the lockfile pins the two 941design forks over git+ssh -> rewritten to https;
//  - npm's git-dependency preparation (`npm install` inside the fork checkout)
//    crashes on the forks' devDependency tree, so each fork is cloned at its
//    pinned commit, built with tsc, packed, and referenced as a local tarball;
//  - @rotheric/visuals is private -> dropped from the scratch manifest and
//    copied from app/node_modules afterwards;
//  - some hosts' npm drops random .js files while extracting -> the install is
//    verified (a .js.map without its .js) and repaired from `npm pack`.
//
// SCRATCH LOCATION: the scratch base is /dev/shm when it exists (the
// install is ~0.9 GB and some hosts have a small root disk), else $TMPDIR.
// Override the base with --scratch or LEGACY_FIXTURE_SCRATCH; the script always
// works in (and only ever deletes) its own few-legacy-fixture-<random> subdirectory.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSameVisualsCommit } from './visualsLock.mjs';

const LEGACY_SHA = '9eef5689c142e319b513e6a31117e0aed29ee122'; // the deployed legacy build
const LEGACY_COMMIT = LEGACY_SHA.slice(0, 7); // short form: fixture dir / manifest build label
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const scratchBase = resolve(
  opt('--scratch', process.env.LEGACY_FIXTURE_SCRATCH ?? (existsSync('/dev/shm') ? '/dev/shm' : tmpdir())),
);
const OWNED_PREFIX = 'few-legacy-fixture-';
// The script only ever creates, uses and deletes its OWN subdirectory of the scratch
// base; a pre-existing directory is never removed. --resume / --publish-only reuse the
// newest owned subdirectory (owned = name prefix AND a real directory (lstat: a symlink is
// refused) AND same uid as this process AND mode without group/other bits; --publish-only
// additionally needs a staged `out/`) or the directory named by `--resume=DIR`, and fail
// loudly when there is none: they never fall through to a fresh path.
const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;

/** Why `dir` is not an owned scratch directory, or undefined when it is one. */
function notOwnedReason(dir) {
  if (!basename(dir).startsWith(OWNED_PREFIX)) return `name does not start with ${OWNED_PREFIX}`;
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return 'does not exist';
  }
  if (!st.isDirectory()) return 'not a real directory (symlinks are refused)';
  if (uid !== undefined && st.uid !== uid) return 'not owned by the current user';
  if ((st.mode & 0o077) !== 0) return `mode ${(st.mode & 0o777).toString(8)} grants group/other access (expected 0700)`;
  return undefined;
}

/** Value of `--name=VALUE`, `''` for a bare `--name`, undefined when absent. */
function eqFlag(name) {
  if (flag(name)) return '';
  const hit = argv.find((a) => a.startsWith(`${name}=`));
  return hit === undefined ? undefined : hit.slice(name.length + 1);
}

const resumeArg = eqFlag('--resume');
const publishOnlyArg = eqFlag('--publish-only');
const publishOnly = publishOnlyArg !== undefined;

function pickScratch() {
  const resuming = resumeArg !== undefined || publishOnly;
  if (!resuming) return join(scratchBase, OWNED_PREFIX + randomBytes(6).toString('hex'));
  const explicit = resumeArg || publishOnlyArg;
  if (explicit) {
    const dir = resolve(explicit);
    const why = notOwnedReason(dir);
    if (why) {
      console.error(`[legacy-fixture] refusing ${dir}: ${why}`);
      process.exit(1);
    }
    if (publishOnly && !existsSync(join(dir, 'out'))) {
      console.error(`[legacy-fixture] no staged capture found in ${dir}`);
      process.exit(1);
    }
    return dir;
  }
  const owned = existsSync(scratchBase)
    ? readdirSync(scratchBase)
        .filter((n) => n.startsWith(OWNED_PREFIX) && notOwnedReason(join(scratchBase, n)) === undefined)
        .map((n) => ({ n, st: lstatSync(join(scratchBase, n)) }))
        .filter(({ n }) => !publishOnly || existsSync(join(scratchBase, n, 'out')))
        .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
    : [];
  if (owned.length === 0) {
    const what = publishOnly ? 'no staged capture found' : 'no resumable scratch directory found';
    console.error(`[legacy-fixture] ${what} under ${scratchBase} (looked for ${OWNED_PREFIX}* real directories, mode 0700, owned by this user)`);
    process.exit(1);
  }
  return join(scratchBase, owned[0].n);
}
const scratch = pickScratch();
const outDir = resolve(opt('--out', join(REPO, 'app', 'tests', 'fixtures', `legacy-${LEGACY_COMMIT}`)));
const keep = flag('--keep');

const wt = join(scratch, 'src');
const wtApp = join(wt, 'app');
const forksDir = join(scratch, 'forks');
const stage = join(scratch, 'out');
const npmCache = join(scratch, 'npm-cache');
// Like the Makefile, pin the project's browser cache and ignore an ambient
// PLAYWRIGHT_BROWSERS_PATH (a shared cache may hold a different chromium build).
const browsers = process.env.LEGACY_FIXTURE_BROWSERS_PATH ?? join(homedir(), '.cache', 'playwright-few');
const compose = ['compose', '-f', join(REPO, 'docker-compose.e2e.yml')];

/** The scratch dir must not be inside the repository, by path and (once it exists) by real path. */
function assertOutsideRepo() {
  const inside = (p, root) => p === root || p.startsWith(root + '/');
  if (inside(resolve(scratch), REPO)) throw new Error(`scratch dir ${scratch} must be outside the repository`);
  if (existsSync(scratch) && inside(realpathSync(scratch), realpathSync(REPO))) {
    throw new Error(`scratch dir ${scratch} resolves inside the repository`);
  }
}
assertOutsideRepo();

function run(cmd, args, { cwd = scratch, env = {}, allowFail = false, quiet = false } = {}) {
  if (!quiet) console.log(`[legacy-fixture] $ ${cmd} ${args.join(' ')}   (cwd ${cwd})`);
  const r = spawnSync(cmd, args, {
    cwd,
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: npmCache, ...env },
  });
  if (r.status !== 0 && !allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} failed with ${r.status}${r.stderr ? `\n${r.stderr}` : ''}`);
  }
  return r;
}

function git(args, opts) {
  return run('git', args, { cwd: REPO, ...opts });
}

// ---------------------------------------------------------------------------
// 1. scratch worktree of the legacy commit
// ---------------------------------------------------------------------------
function ensureWorktree() {
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  assertOutsideRepo(); // now that it exists: compare real paths (a symlinked base could point into the repo)
  if (existsSync(join(wt, '.git'))) {
    const head = git(['-C', wt, 'rev-parse', 'HEAD'], { quiet: true }).stdout.trim();
    const want = git(['rev-parse', `${LEGACY_SHA}^{commit}`], { quiet: true }).stdout.trim();
    if (head === want) return;
    git(['worktree', 'remove', '--force', wt]);
  }
  git(['worktree', 'prune']);
  git(['worktree', 'add', '--detach', wt, LEGACY_SHA]);
}

// ---------------------------------------------------------------------------
// 2. build the two pinned forks and install the legacy app against them
// ---------------------------------------------------------------------------
function pinnedSha(spec) {
  const m = /#([0-9a-f]{40})$/.exec(spec ?? '');
  if (!m) throw new Error(`expected a pinned git sha in ${spec}`);
  return m[1];
}

function buildFork(name, repoName, sha, extraInstall = []) {
  const dir = join(forksDir, name);
  // Resume only from a checkout that is complete AND at the pinned commit; an interrupted
  // earlier fetch/checkout (a .git without a working tree, or another HEAD) is redone.
  const checkedOut = () => {
    if (!existsSync(join(dir, 'package.json'))) return false;
    const head = run('git', ['rev-parse', 'HEAD'], { cwd: dir, quiet: true, allowFail: true });
    return head.status === 0 && head.stdout.trim() === sha;
  };
  const refetched = !checkedOut();
  if (refetched) {
    mkdirSync(dir, { recursive: true });
    run('git', ['init', '-q'], { cwd: dir });
    run('git', ['fetch', '-q', '--depth', '1', `https://github.com/941design/${repoName}.git`, sha], { cwd: dir });
    run('git', ['checkout', '-q', '-f', 'FETCH_HEAD'], { cwd: dir });
  }
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const tarball = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
  if (refetched) rmSync(join(dir, tarball), { force: true }); // a tarball from another checkout is stale
  if (existsSync(join(dir, tarball))) return join(dir, tarball);
  const flags = ['--legacy-peer-deps', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'];
  run('npm', ['install', ...flags], { cwd: dir });
  for (const t of extraInstall) run('npm', ['install', '--no-save', ...flags, t], { cwd: dir });
  const tsconfig = existsSync(join(dir, 'tsconfig.build.json')) ? 'tsconfig.build.json' : 'tsconfig.json';
  run('npx', ['tsc', '-b', tsconfig], { cwd: dir });
  run('npm', ['pack', '--ignore-scripts'], { cwd: dir });
  return join(dir, tarball);
}

// Best available guard: the copied app/node_modules/@rotheric/visuals carries no commit
// metadata (no gitHead, and it is absent from node_modules/.package-lock.json on hosts where
// it was installed by hand), so the installed commit cannot be read. We require the main
// lockfile to pin the same commit as the legacy lock, plus the 0.1.2 version check below.
// Once the main tree moves @rotheric/visuals off the legacy commit this refuses to run
// (fail-closed); restore the legacy package into a scratch install by other means then.
// installLegacyApp() runs this BEFORE its already-installed early return, so a resumed
// scratch is checked too.
function checkVisualsCommit(legacyResolved) {
  assertSameVisualsCommit(legacyResolved, JSON.parse(readFileSync(join(REPO, 'app', 'package-lock.json'), 'utf8')));
}

function installLegacyApp() {
  const pkgPath = join(wtApp, 'package.json');
  const lockPath = join(wtApp, 'package-lock.json');
  const pkg = JSON.parse(git(['show', `${LEGACY_SHA}:app/package.json`], { quiet: true }).stdout);
  const lock = JSON.parse(git(['show', `${LEGACY_SHA}:app/package-lock.json`], { quiet: true }).stdout);

  // Fresh install AND resume: refuse a different visuals commit before anything is reused.
  const legacyVisualsResolved = lock.packages['node_modules/@rotheric/visuals']?.resolved ?? '';
  checkVisualsCommit(legacyVisualsResolved);
  if (existsSync(join(wtApp, 'node_modules', '.legacy-fixture-installed'))) return;

  const tsMlsTgz = buildFork('ts-mls', 'ts-mls', pinnedSha(pkg.dependencies['ts-mls']));
  const marmotTgz = buildFork('marmot-ts', 'marmot-ts', pinnedSha(pkg.dependencies['@internet-privacy/marmot-ts']), [tsMlsTgz]);

  const local = { 'ts-mls': tsMlsTgz, '@internet-privacy/marmot-ts': marmotTgz };
  for (const [name, tgz] of Object.entries(local)) {
    pkg.dependencies[name] = `file:${tgz}`;
    lock.packages[''].dependencies[name] = `file:${tgz}`;
    lock.packages[`node_modules/${name}`].resolved = `file:${tgz}`;
    delete lock.packages[`node_modules/${name}`].integrity;
  }
  // Private package: dropped here, copied from the main tree's install below.
  delete pkg.dependencies['@rotheric/visuals'];
  delete lock.packages[''].dependencies['@rotheric/visuals'];
  delete lock.packages['node_modules/@rotheric/visuals'];

  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  writeFileSync(lockPath, JSON.stringify(lock, null, 2).replaceAll('git+ssh://git@github.com/', 'git+https://github.com/'));

  run('npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: wtApp });

  const visualsSrc = join(REPO, 'app', 'node_modules', '@rotheric', 'visuals');
  if (!existsSync(join(visualsSrc, 'package.json'))) {
    throw new Error(`${visualsSrc} missing: install the main app first (make install) so the pinned @rotheric/visuals can be copied`);
  }
  const visualsVersion = JSON.parse(readFileSync(join(visualsSrc, 'package.json'), 'utf8')).version;
  if (visualsVersion !== '0.1.2') throw new Error(`@rotheric/visuals ${visualsVersion} is not the 0.1.2 build 9eef568 pins`);
  // The version alone does not identify the build: checkVisualsCommit() above required the
  // main tree's lock to pin the same commit as the legacy lock.
  mkdirSync(join(wtApp, 'node_modules', '@rotheric'), { recursive: true });
  cpSync(visualsSrc, join(wtApp, 'node_modules', '@rotheric', 'visuals'), { recursive: true });

  verifyInstall();
  writeFileSync(join(wtApp, 'node_modules', '.legacy-fixture-installed'), new Date().toISOString());
}

/** A `.js.map` whose `.js` sibling is missing marks a file dropped during extraction. */
function findDroppedFiles(root) {
  const missing = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.js.map') && !existsSync(p.slice(0, -4))) missing.push(p.slice(0, -4));
    }
  };
  walk(root);
  return missing;
}

/** A registry tarball URL (`https://host/<name>/-/<file>.tgz`); git, file: and other specs are not. */
const isRegistryTarball = (resolved) => typeof resolved === 'string' && /^https?:\/\/[^/]+\/.+\/-\/[^/]+\.tgz$/.test(resolved);

/**
 * Restore `file` (a path inside the installed package at `pkgDir`) from the source the
 * lockfile pins the package to. Locally built packages are repaired from their own packed
 * tarball and are NEVER substituted by the registry's package of the same name; the
 * registry is used only when the lock `resolved` is a registry tarball URL.
 */
function repairFile(file, pkgDir, meta, lock) {
  const nm = join(wtApp, 'node_modules');
  const inPackage = file.slice(pkgDir.length + 1);
  if (meta.name === '@rotheric/visuals') {
    throw new Error(`${file} is missing from the copied @rotheric/visuals; it is private and not on the registry: reinstall the main tree (make install) and re-run`);
  }
  const resolved = lock.packages?.[`node_modules/${relative(nm, pkgDir).split('\\').join('/')}`]?.resolved;
  const tmp = join(scratch, 'repair');
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  let tgz;
  if (typeof resolved === 'string' && resolved.startsWith('file:')) {
    tgz = resolved.slice('file:'.length); // the fork's own packed tarball
    if (!existsSync(tgz)) throw new Error(`cannot repair ${file}: ${tgz} (lock resolved) does not exist`);
  } else if (isRegistryTarball(resolved)) {
    run('npm', ['pack', resolved, '--silent'], { cwd: tmp, quiet: true });
    tgz = join(tmp, readdirSync(tmp).find((f) => f.endsWith('.tgz')));
  } else {
    throw new Error(`cannot repair ${file}: ${meta.name} is not locked to a registry tarball or a local file (resolved: ${resolved ?? 'none'}); reinstall`);
  }
  run('tar', ['xzf', tgz, `package/${inPackage}`], { cwd: tmp, quiet: true });
  cpSync(join(tmp, 'package', inPackage), file);
}

function verifyInstall() {
  const nm = join(wtApp, 'node_modules');
  const lock = JSON.parse(readFileSync(join(wtApp, 'package-lock.json'), 'utf8'));
  for (let attempt = 0; attempt < 3; attempt++) {
    const missing = findDroppedFiles(nm);
    if (missing.length === 0) {
      console.log('[legacy-fixture] scratch install verified (no dropped .js files)');
      return;
    }
    console.log(`[legacy-fixture] repairing ${missing.length} dropped file(s):\n  ${missing.join('\n  ')}`);
    for (const file of missing) {
      let dir = dirname(file);
      // Walk up to the owning package: a package.json with both name and version
      // (nested {"type":"module"} marker manifests have neither).
      let meta;
      for (;;) {
        const pj = join(dir, 'package.json');
        if (existsSync(pj)) {
          const m = JSON.parse(readFileSync(pj, 'utf8'));
          if (m.name && m.version) {
            meta = m;
            break;
          }
        }
        if (dir === nm || dirname(dir) === dir) throw new Error(`no owning package.json (name+version) found for ${file}`);
        dir = dirname(dir);
      }
      repairFile(file, dir, meta, lock);
    }
  }
  throw new Error('scratch install still has dropped files after repair');
}

// ---------------------------------------------------------------------------
// 3. run the capture spec against the e2e relay
// ---------------------------------------------------------------------------
function assertRelayIdle() {
  const r = run('docker', [...compose, 'ps', '-q'], { cwd: REPO, quiet: true, allowFail: true });
  if (r.status !== 0) throw new Error(`cannot inspect the e2e compose project (docker compose ps failed): ${r.stderr ?? ''}`);
  if (r.stdout.trim().length > 0) {
    throw new Error('the e2e compose project has running containers (an e2e run may be using the relay); the capture wipes that relay. Stop it first: docker compose -f docker-compose.e2e.yml down -v');
  }
}

function capture() {
  if (!existsSync(browsers)) {
    throw new Error(`Playwright browsers not found at ${browsers} (run \`make playwright\` or set LEGACY_FIXTURE_BROWSERS_PATH)`);
  }
  cpSync(join(HERE, 'capture.spec.ts'), join(wtApp, 'tests', 'e2e', 'groups-legacy-capture.spec.ts'));
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  // A wiped relay is required: stale gift wraps from earlier runs pollute the join flows.
  run('docker', [...compose, 'down', '-v'], { cwd: REPO, allowFail: true });
  run('docker', [...compose, 'up', '-d', '--wait'], { cwd: REPO });
  try {
    run('node', ['scripts/run-e2e.mjs', 'tests/e2e/groups-legacy-capture.spec.ts'], {
      cwd: wtApp,
      env: {
        E2E_GROUPS: '1',
        PLAYWRIGHT_BROWSERS_PATH: browsers,
        LEGACY_FIXTURE_OUT: stage,
        LEGACY_FIXTURE_BUILD: LEGACY_COMMIT,
      },
    });
  } finally {
    run('docker', [...compose, 'down', '-v'], { cwd: REPO, allowFail: true });
  }
  assertStageComplete();
}

const FIXTURE_FILES = ['manifest.json', 'keypackage-30443.json', 'profile-a.json', 'profile-b.json', 'profile-c.json'];

function assertStageComplete() {
  for (const f of FIXTURE_FILES) {
    if (!existsSync(join(stage, f)) || statSync(join(stage, f)).size === 0) throw new Error(`staged capture is incomplete: missing ${f}`);
  }
}

function publish() {
  assertStageComplete();
  // Overwrite the known fixture files in place rather than removing the directory:
  // recursive removal on a virtiofs/sshfs project mount can leave ghost entries.
  // assertStageComplete() guarantees every known file is staged, so a plain copy
  // replaces the full set; nothing else in outDir is touched.
  mkdirSync(outDir, { recursive: true });
  for (const name of FIXTURE_FILES) cpSync(join(stage, name), join(outDir, name), { force: true });
  console.log(`[legacy-fixture] fixtures written to ${outDir}`);
}

function cleanup() {
  if (keep) return;
  git(['worktree', 'remove', '--force', wt], { allowFail: true });
  git(['worktree', 'prune'], { allowFail: true });
  rmSync(scratch, { recursive: true, force: true });
}

try {
  if (publishOnly) {
    // Re-publish the staged output of a previous run (e.g. after a failed copy).
    publish();
    process.exit(0);
  }
  assertRelayIdle();
  ensureWorktree();
  installLegacyApp();
  capture();
  publish();
  cleanup();
  console.log('[legacy-fixture] done');
} catch (e) {
  console.error(`[legacy-fixture] FAILED: ${e instanceof Error ? e.message : e}`);
  if (existsSync(scratch)) {
    const q = (p) => `'${p.replaceAll("'", "'\\''")}'`;
    const outArg = argv.includes('--out') ? ` --out ${q(outDir)}` : '';
    console.error(`[legacy-fixture] scratch kept at ${scratch} for inspection. Re-run with:`);
    console.error(`  node scripts/legacy-fixture/capture.mjs --resume=${q(scratch)}${outArg}`);
    console.error('or clean up with:');
    console.error(`  git worktree remove --force ${q(wt)}; git worktree prune; rm -rf ${q(scratch)}`);
  }
  process.exit(1);
}
