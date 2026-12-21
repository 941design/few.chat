/** Maximum UTF-8 byte length of a card's display name (DD 11). */
export const MAX_NAME_BYTES = 32;

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes, cutting only on a
 * codepoint boundary (never mid-character, never producing a broken
 * multi-byte sequence). Iterating a JS string with `for...of` walks by
 * Unicode codepoint, keeping surrogate pairs (e.g. emoji) intact. Exported
 * for the same cross-story reuse reason as `utf8ByteLength`.
 */
export function truncateUtf8(s: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(s).length <= maxBytes) return s;
  let byteCount = 0;
  let result = '';
  for (const ch of s) {
    const chByteLen = encoder.encode(ch).length;
    if (byteCount + chByteLen > maxBytes) break;
    byteCount += chByteLen;
    result += ch;
  }
  return result;
}
