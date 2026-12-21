import { parseStructured } from '@/src/lib/marmot/parseStructured';

/**
 * True iff `content` parses (via `parseStructured`) to a non-null, non-
 * `image` `StructuredContent` — i.e. belongs to the informative-announcement
 * family. Generic over ANY parseStructured result, including announcement
 * types added after this module lands — no per-type special-casing.
 */
export function isInformativeAnnouncementContent(content: string): boolean {
  const structured = parseStructured(content);
  return structured !== null && structured.type !== 'image';
}

/** Only poll and call notices allow moderation. New announcement types default to immutable. */
export function isAdministrativeHistory(content: string): boolean {
  const notice = parseStructured(content);
  return notice !== null && notice.type !== 'image' && notice.type !== 'call_notice'
    && notice.type !== 'poll_open' && notice.type !== 'poll_close';
}
