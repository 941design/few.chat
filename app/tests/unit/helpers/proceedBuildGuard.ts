import type { BuildGuard } from '@/src/lib/marmot/client/wipe';

/** Test stand-in for a build guard that always passes (production wiring uses createPublishedBuildGuard). */
export const proceedBuildGuard: BuildGuard = { check: async () => 'proceed' };
