// @vitest-environment node
/**
 * Residual source scan of the composition root (hook logic cannot be rendered here: no jsdom). The startup sequences
 * themselves (claim, listing, claim -> reconcile -> sync) are tested as behaviour in startup.test.ts; only wiring that
 * has no extractable behaviour stays pinned here: the real decoder injection (composition root -> startup) and the deprecated-row exclusions of the
 * overlay read.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relative: string) => readFileSync(path.resolve(__dirname, '../../../../', relative), 'utf8');
const context = read('src/context/MarmotContext.tsx');
const startup = read('src/lib/marmot/deprecation/startup.ts');

describe('composition wiring', () => {
  it('injects the real legacy decoder from the composition root; startup.ts never imports the legacy module (VQ-S3-001)', () => {
    expect(startup).not.toMatch(/from ['"][^'"]*\/legacy['"]/);
    expect(startup).not.toMatch(/readLegacyAdmins\?:/);
    expect(context).toMatch(/import \{ readLegacyAdmins \} from '@\/src\/lib\/marmot\/legacy'/);
    expect(context).toMatch(/claimLegacyOnce\(owner, [\s\S]*?\}, \{ readLegacyAdmins \}\)/);
    expect(context).toMatch(/claimThenReconcile\(\{[\s\S]*?\n\s+readLegacyAdmins,/);
    expect(context).not.toMatch(/claimLegacyGroups\(/);
  });

  it('wires the claim effect and the client-less listing on both no-client paths, through the module index (VQ-S3-017/024)', () => {
    expect(context).toMatch(/from '@\/src\/lib\/marmot\/deprecation';/);
    expect(context).not.toMatch(/marmot\/deprecation\/startup/);
    expect(context).toMatch(/void claimLegacy\(owner\)/);
    expect(context.match(/listWithoutClient\(\);/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('feeds deprecated rows to neither the DM overlay nor the invite-expiry scope', () => {
    const start = context.indexOf('const shown = source ?');
    const end = context.indexOf('void initInviteExpiries()', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const reload = context.slice(start, end);
    expect(reload).toContain('shown.filter((group) => !isDeprecated(group))');
    expect(reload).toContain('dmOverlay.current = active;');
    expect(reload).toContain('scopeInviteExpiriesToOwner(owner, active.map(');
    expect(reload).toContain('setGroups(shown)');
  });
});
