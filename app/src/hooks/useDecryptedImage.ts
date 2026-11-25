import { useState, useEffect, useRef } from 'react';
import { useMarmot } from '@/src/context/MarmotContext';
import { getBlob, setBlob, attachmentFingerprint, groupMediaCachePort } from '@/src/lib/marmot/mediaPersistence';
import { BlossomNotFoundError } from '@/src/lib/media/blossomClient';
import { readCachedGroupImage, type ChatMediaAttachment, type DirectMediaAttachment, type GroupImageService } from '@/src/lib/media/imageMessage';

type State =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'decrypt-failed' }
  | { status: 'not-found' };

type DecryptedMedia = { bytes: Uint8Array; type: string };

type DecryptMediaFn = (attachment: ChatMediaAttachment) => Promise<DecryptedMedia>;

// Dedup the fetch+decrypt+cache work — NOT the resulting object URL.
// Sharing object URLs across consumers makes per-consumer revoke() unsafe;
// each hook instance must own its own URL.
const inFlightDecrypts = new Map<string, Promise<DecryptedMedia>>();

export function __resetInFlightForTests(): void {
  inFlightDecrypts.clear();
}

export async function fetchDecryptedMedia(
  groupId: string,
  attachment: DirectMediaAttachment,
  decryptMedia: DecryptMediaFn,
): Promise<DecryptedMedia> {
  const fingerprint = attachmentFingerprint(attachment);
  const cached = await getBlob(groupId, fingerprint);
  if (cached) {
    return { bytes: cached.bytes, type: cached.type };
  }

  const key = `${groupId}:${fingerprint}`;
  if (!inFlightDecrypts.has(key)) {
    const promise = (async () => {
      const decrypted = await decryptMedia(attachment);

      await setBlob(groupId, fingerprint, { bytes: decrypted.bytes, type: decrypted.type });
      return decrypted;
    })();

    inFlightDecrypts.set(key, promise);
    // .finally() returns a new promise that re-rejects on the original
    // rejection — swallow it here so a failed fetch with no consumer attached
    // (e.g. cancelled callers) does not surface as an unhandled rejection.
    promise.finally(() => inFlightDecrypts.delete(key)).catch(() => {});
  }

  return inFlightDecrypts.get(key)!;
}

/**
 * Group image bytes. The cache is read FIRST and needs no handle (a deprecated group has none). Only a miss needs
 * the live group and the image service to fetch and decrypt; a deprecated group with no cached copy is not an
 * error: it is `BlossomNotFoundError`, which the bubble renders as the translated "image unavailable" placeholder.
 */
export async function loadGroupImageBytes(deps: {
  groupId: string;
  imeta: readonly string[];
  deprecated: boolean;
  getGroup: (groupId: string) => Promise<unknown>;
  groupImages: Pick<GroupImageService, 'loadImage'> | null;
  cache?: Parameters<typeof readCachedGroupImage>[2];
}): Promise<DecryptedMedia> {
  const cached = await readCachedGroupImage(deps.groupId, deps.imeta, deps.cache ?? groupMediaCachePort).catch(() => undefined);
  if (cached) return cached;
  // No handle to fetch with (a deprecated group, or none yet: the sync view / client may not be up) is the
  // "unavailable" placeholder, never the generic decrypt error.
  if (deps.deprecated || !deps.groupImages) throw new BlossomNotFoundError('group-image-uncached');
  const group = await deps.getGroup(deps.groupId);
  if (!group) throw new BlossomNotFoundError('group-image-uncached');
  return deps.groupImages.loadImage(group as Parameters<GroupImageService['loadImage']>[0], { imeta: [...deps.imeta] });
}

/**
 * A legacy-shaped group attachment (the pre-adoption build persisted marmot-ts `MediaAttachment` objects: sha256,
 * nonce, version 'mip04-v2', url; no `imeta`), cached under `${groupId}:${sha256}:${nonce}:${version}` which is
 * `attachmentFingerprint`. Reads that cache without a handle. A miss has nothing to fetch with: a deprecated or
 * unknown group is the "unavailable" placeholder; a live group has no direct decryptor in a group thread.
 */
export async function loadLegacyGroupImageBytes(deps: {
  groupId: string;
  attachment: DirectMediaAttachment;
  deprecated: boolean;
  groupImages: unknown;
  cache?: { getBlob(groupId: string, fingerprint: string): Promise<{ bytes: Uint8Array; type: string } | null | undefined> };
}): Promise<DecryptedMedia> {
  const cached = await (deps.cache ?? groupMediaCachePort).getBlob(deps.groupId, attachmentFingerprint(deps.attachment)).catch(() => undefined);
  if (cached) return { bytes: cached.bytes, type: cached.type };
  if (deps.deprecated || !deps.groupImages) throw new BlossomNotFoundError('legacy-group-image-uncached');
  throw new Error('Direct image decryptor unavailable');
}

export class ObjectUrlSlot {
  private url: string | null = null;

  set(blob: Blob): string {
    this.revoke();
    this.url = URL.createObjectURL(blob);
    return this.url;
  }

  revoke(): void {
    if (this.url) {
      URL.revokeObjectURL(this.url);
      this.url = null;
    }
  }

  get current(): string | null {
    return this.url;
  }
}

export function useDecryptedImage(
  groupId: string,
  attachment: ChatMediaAttachment | null | undefined,
  decryptMedia?: DecryptMediaFn,
): State {
  const [state, setState] = useState<State>({ status: 'loading' });
  const { getGroup, groupImages, isGroupDeprecated } = useMarmot();
  const slotRef = useRef<ObjectUrlSlot | null>(null);
  if (slotRef.current === null) slotRef.current = new ObjectUrlSlot();

  // Group loading reads the original imeta, including its role and locators.
  // The direct decryptor also uses the URL and type beyond the cache fingerprint.
  const attachmentKey = !attachment ? null : 'imeta' in attachment
    ? JSON.stringify(['group', attachment.imeta])
    : JSON.stringify(['direct', attachmentFingerprint(attachment), attachment.url, attachment.type]);

  useEffect(() => {
    const slot = slotRef.current!;
    let cancelled = false;

    if (!attachment) {
      slot.revoke();
      setState({ status: 'loading' });
      return;
    }

    setState({ status: 'loading' });

    const load = 'imeta' in attachment
      ? loadGroupImageBytes({ groupId, imeta: attachment.imeta, deprecated: isGroupDeprecated(groupId), getGroup, groupImages })
      : decryptMedia
        ? fetchDecryptedMedia(groupId, attachment, decryptMedia)
        : loadLegacyGroupImageBytes({ groupId, attachment, deprecated: isGroupDeprecated(groupId), groupImages });
    load
      .then(({ bytes, type }) => {
        if (cancelled) return;
        const url = slot.set(new Blob([bytes as unknown as BlobPart], { type }));
        setState({ status: 'ready', url });
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof BlossomNotFoundError) {
          setState({ status: 'not-found' });
        } else {
          setState({ status: 'decrypt-failed' });
        }
      });

    return () => {
      cancelled = true;
      slot.revoke();
    };
    // The key contains the inputs to loading, independent of row object identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupId, attachmentKey, decryptMedia, getGroup, groupImages, isGroupDeprecated]);

  return state;
}
