import { DM_PLANE_SKIPPED_KINDS, unwrapAndOpen, type UnsignedRumor } from '@/src/lib/directMessages';

/**
 * The ONE entry point DM-plane readers use to open a gift wrap (AC-CHAN-7). Opens the wrap with the strict
 * `unwrapAndOpen` (seal signature, sender binding, canonical rumor id; it still THROWS on any failure, so callers'
 * existing catch blocks are unchanged) and returns `null` for every kind in `DM_PLANE_SKIPPED_KINDS`: those rumors
 * (admin channel, which carries link private keys; admission proof; join request; invite context; library control
 * kinds) belong to the library/inbox plane, and a DM-plane reader must neither process nor log them. Callers treat
 * `null` as "not ours": return/continue without touching state. Every other kind (chat, reaction, edit, pairing ack,
 * DM profile pair, ...) is returned untouched.
 */
export async function openDmPlaneRumor(
  giftWrap: import('nostr-tools').NostrEvent,
  selfPrivKeyHex: string,
): Promise<UnsignedRumor | null> {
  const rumor = await unwrapAndOpen(giftWrap, selfPrivKeyHex);
  return DM_PLANE_SKIPPED_KINDS.has(rumor.kind) ? null : rumor;
}
