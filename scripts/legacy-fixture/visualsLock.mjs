// Pure helpers for capture.mjs: which @rotheric/visuals commit a lockfile pins, and the
// refusal when the main tree's pin differs from the legacy build's. Kept free of I/O so
// it is unit-tested (app/tests/unit/marmot/legacy/visualsLock.test.ts).

/** Commit sha a lock `resolved` URL pins (`...#<40 hex>`), or undefined. */
export function pinnedCommit(resolved) {
  return /#([0-9a-f]{40})$/.exec(resolved ?? '')?.[1];
}

/**
 * Throws unless the parsed main lockfile pins @rotheric/visuals at the same commit as the
 * legacy lock's `resolved` URL (fail-closed when either pin cannot be determined).
 */
export function assertSameVisualsCommit(legacyResolved, mainLock) {
  const legacy = pinnedCommit(legacyResolved);
  const main = pinnedCommit(mainLock?.packages?.['node_modules/@rotheric/visuals']?.resolved);
  if (!legacy || !main) throw new Error('cannot determine the pinned @rotheric/visuals commit from the legacy and main lockfiles');
  if (legacy !== main) {
    throw new Error(`main tree pins @rotheric/visuals at ${main}, the legacy build at ${legacy}: refusing to copy a different build`);
  }
}
