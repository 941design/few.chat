import type { MarmotClient } from '@941design/marmot';
import { getKeyPackage, leafProofForm } from '@941design/marmot-engine/core';
import type { NostrEvent } from '@941design/nostr-events/event';

export type KeyPackageEnsureOutcome = 'created' | 'present';

export function keyPackageProfile(event: NostrEvent) {
  try {
    return leafProofForm(getKeyPackage(event).leafNode);
  } catch {
    // An unreadable persisted slot cannot serve invitations for either profile.
    return undefined;
  }
}

export async function ensureKeyPackage(
  client: Pick<MarmotClient, 'keyPackages'>,
): Promise<KeyPackageEnsureOutcome> {
  const existing = await client.keyPackages.list();
  const forms = new Set(existing.map(keyPackageProfile));
  let outcome: KeyPackageEnsureOutcome = 'present';
  // Each profile needs its own invitation slot, including for fresh accounts
  // whose first invitation might come from an existing Legacy group.
  for (const profile of ['current', 'legacy'] as const) {
    if (forms.has(profile)) continue;
    await client.keyPackages.create({ lastResort: true, profile });
    outcome = 'created';
  }
  return outcome;
}
