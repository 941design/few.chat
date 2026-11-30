/**
 * Current-format key package check (AC-REC-5): the app-side gate in front of `group.invite`.
 *
 * The pre-adoption build published kind-30443 key packages too, but in a format the library cannot use (a different
 * `ts-mls` serialisation, none of the Marmot v2 baseline capabilities). The library would reject such an event with
 * `invalid-keypackage`; the app does not even offer it. A key package is "current" only when its content decodes
 * with the library's own codec AND its leaf advertises the Marmot v2 baseline (the same capability rule as the
 * library's `selectKeyPackage`). Anything else, including any error while checking, is NOT current: the check fails
 * closed and never defaults to "valid". Signature, lifetime and identity proof stay the library's verdict.
 *
 * Pure: no network, no storage, no clock.
 */
import { getKeyPackage, leafProofForm, marmotRequiredCapabilitiesExtensionForProfile } from '@941design/marmot-engine/core';
import type { MarmotGroup } from '@941design/marmot';
import type { NostrEvent } from '@941design/nostr-events/event';

export function isCurrentKeyPackageEvent(event: NostrEvent, profile?: MarmotGroup['protocolProfile']): boolean {
  try {
    const { leafNode } = getKeyPackage(event);
    const form = leafProofForm(leafNode);
    if (form === 'both' || (profile && form !== profile)) return false;
    const required = marmotRequiredCapabilitiesExtensionForProfile(form === 'current' ? 'current' : 'legacy').extensionData;
    const extensions: readonly unknown[] = leafNode.capabilities.extensions;
    const proposals: readonly unknown[] = leafNode.capabilities.proposals;
    return (required.extensionTypes ?? []).every((type) => extensions.includes(type)) &&
      (required.proposalTypes ?? []).every((type) => proposals.includes(type));
  } catch {
    return false;
  }
}
