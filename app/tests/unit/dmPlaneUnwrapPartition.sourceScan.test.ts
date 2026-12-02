// @vitest-environment node
/**
 * Partition guard (AC-CHAN-7), a SOURCE SCAN: the only modules under app/src that may call `unwrapAndOpen(` are
 * directMessages.ts (the definition), lib/dmPlaneRumor.ts (the `openDmPlaneRumor` helper) and the allow-listed NON-DM-plane modules that
 * legitimately open app inbox kinds. Every DM-plane reader must go through `openDmPlaneRumor`, which drops the
 * library/inbox-plane kinds (admin channel 21065 carries link private keys).
 *
 * This suite reads source text, so it MUST be excluded from Stryker scratch includes (mutated/instrumented text
 * would break it).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

/** Non-DM-plane modules that legitimately open app kinds themselves. Adding to this list needs a reason. */
const ALLOWED_NON_DM_PLANE = new Set([
  'lib/directMessages.ts',
  'lib/dmPlaneRumor.ts', // the DM-plane helper: the single DM-plane caller, drops DM_PLANE_SKIPPED_KINDS
  'lib/pairing/pairingAck.ts', // pairing ack (21060) is an app kind the DM plane hands over
  'lib/marmot/linkAdmission/linkKeyReceive.ts', // link-key inbox: opens the admin channel (21065) with the link key
]);

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(e.name) ? [full] : [];
  });
}

/** Strip comments so doc mentions do not count as call sites. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('AC-CHAN-7: unwrapAndOpen call-site partition', () => {
  const callers = walk(SRC)
    .filter((f) => /\bunwrapAndOpen\s*\(/.test(code(fs.readFileSync(f, 'utf8'))))
    .map((f) => path.relative(SRC, f).split(path.sep).join('/'))
    .sort();

  it('only directMessages.ts, dmPlaneRumor.ts and the allow-listed non-DM-plane modules call unwrapAndOpen(', () => {
    expect(callers.filter((c) => !ALLOWED_NON_DM_PLANE.has(c))).toEqual([]);
  });

  it('the allow-list has no stale entries', () => {
    expect([...ALLOWED_NON_DM_PLANE].filter((a) => !callers.includes(a))).toEqual([]);
  });

  it('the DM-plane readers use openDmPlaneRumor', () => {
    for (const f of ['lib/directMessageNotifications.ts', 'components/contacts/ContactChat.tsx', 'components/ProfileHealWatcher.tsx']) {
      expect(fs.readFileSync(path.join(SRC, f), 'utf8'), f).toMatch(/openDmPlaneRumor\(/);
    }
  });
});
