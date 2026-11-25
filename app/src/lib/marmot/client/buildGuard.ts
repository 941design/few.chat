import type { BuildGuard } from './wipe';

interface PublishedBuildGuardDeps {
  /** `process.env.NODE_ENV === 'production'`. Outside production `/version.json` does not exist: skip the check. */
  production: boolean;
  /** The id baked into this bundle (`NEXT_PUBLIC_BUILD_VERSION`); empty when the build carries none. */
  bundledBuildId: string;
  /** The `publishedBuild` module's fetch: `null` on every failure. */
  fetchPublishedBuildId(signal?: AbortSignal): Promise<string | null>;
}

/**
 * The real build guard (AC-VER-2). A production tab may run an incompatible wipe only while it is the published
 * build: a stale tab (published id differs) or one that cannot tell (fetch failed, or the bundle carries no id)
 * must leave the store alone, because the newer build that wrote it will read it fine. Fails closed.
 */
export function createPublishedBuildGuard(deps: PublishedBuildGuardDeps): BuildGuard {
  return {
    async check(signal) {
      if (!deps.production) return 'proceed';
      // An empty bundled id makes every retry futile; unreachable in practice because next.config always bakes an id.
      if (!deps.bundledBuildId) return 'unverifiable';
      const published = await deps.fetchPublishedBuildId(signal);
      if (published === null) return 'unverifiable';
      return published === deps.bundledBuildId ? 'proceed' : 'stale-build';
    },
  };
}
