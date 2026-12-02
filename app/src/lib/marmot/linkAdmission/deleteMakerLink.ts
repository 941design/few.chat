/**
 * The admin-side deletion path for one invite link (AC-KEY-5, deletion clause), kept out of the React
 * modal so it can be tested without a DOM: the modal only supplies ports.
 *
 * Order is the point: LOCAL DELETION NEVER WAITS ON A RELAY. The record is read once, removed locally, and
 * only then is the NIP-09 deletion of the link-key 10050 published, signed with the key and relay set held in
 * the in-memory copy of that record. The key therefore only has to outlive the stored record in memory, and
 * a slow or dead relay can neither delay the removal nor keep the key on disk.
 *
 * Failure policy: a publish failure leaves the record gone. AC-KEY-5 treats a stale live link as worse than
 * a stale 10050; a failed publish is reported in the result (`deletionPublished: false`) and logged by error
 * name only (an error chain could carry key material), and the 10050 then lapses with the link's own expiry.
 * A record without a key or relay set (legacy or an expired stub) has nothing to publish and is just removed.
 */
import type { InviteLink } from '../inviteLinkStorage';
import { publishLinkKeyDeletion, type LinkKeyPublish } from './linkKey';

interface DeleteMakerLinkParams {
  nonce: string;
  /** Reads the stored record (production: `getInviteLink`). */
  load: (nonce: string) => Promise<InviteLink | undefined>;
  /** Publishes through the session transport (production: `membership.publishLinkKeyEvent`). */
  publish: LinkKeyPublish;
  /** Removes the record (production: `deleteInviteLink`). Runs BEFORE any publish. */
  remove: (nonce: string) => Promise<void>;
  /**
   * Runs the moment the local removal has completed, before the publish starts, so a UI can drop the row
   * without waiting for a relay. Receives the record loaded before removal (undefined when none was stored),
   * which carries `groupId` and `nonce`. This is the seam for the S12/S4 `link-deleted` admin-channel send.
   * A throw here is logged and never stops the publish or undoes the deletion.
   */
  onRemoved?: (record: InviteLink | undefined) => void;
  publishOptions?: { attempts?: number; retryDelayMs?: number; sleep?: (ms: number) => Promise<void> };
  /** Defaults to console.error; receives an error NAME only. */
  logError?: (message: string, errorName: string) => void;
}

interface DeleteMakerLinkResult {
  /** True when a link-key deletion was acknowledged by a relay. False for keyless records and failed publishes. */
  deletionPublished: boolean;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

export async function deleteMakerLink(params: DeleteMakerLinkParams): Promise<DeleteMakerLinkResult> {
  const { nonce, load, publish, remove, onRemoved, publishOptions } = params;
  const log = params.logError ?? ((message, name) => console.error(message, name));
  const record = await load(nonce);

  await remove(nonce);
  if (onRemoved) {
    try {
      onRemoved(record);
    } catch (error) {
      log('[deleteMakerLink] post-removal callback failed:', errorName(error));
    }
  }

  let deletionPublished = false;
  if (record?.privateKey && record.relays && record.relays.length > 0) {
    try {
      await publishLinkKeyDeletion({
        privateKey: record.privateKey,
        relays: record.relays,
        relayListEventId: record.relayListEventId,
        publish,
        ...publishOptions,
      });
      deletionPublished = true;
    } catch (error) {
      log('[deleteMakerLink] link-key deletion was not published; the record is already removed:', errorName(error));
    }
  }

  return { deletionPublished };
}
