/**
 * Bounds-checked big-endian reader for the TLS presentation language as used by
 * MLS (RFC 9420 §2.1): fixed-width integers and variable-length vectors whose
 * length prefix is the 1/2/4-byte QUIC-style varint (RFC 9420 §2.1.2).
 *
 * Every read validates the remaining length before touching the buffer and
 * signals failure by throwing `LegacyDecodeError`; callers in this module wrap
 * a whole decode in one try/catch and map any failure to `'unknown'`.
 */

export class LegacyDecodeError extends Error {}

/** Bytes this module is willing to inspect; real client states are far below. */
export const MAX_STATE_BYTES = 64 * 1024 * 1024;

export class TlsReader {
  private pos = 0;

  constructor(
    private readonly data: Uint8Array,
    private readonly end: number = data.length,
  ) {
    if (end < 0 || end > data.length) throw new LegacyDecodeError('window out of range');
  }

  get offset(): number {
    return this.pos;
  }

  get remaining(): number {
    return this.end - this.pos;
  }

  u8(): number {
    if (this.remaining < 1) throw new LegacyDecodeError('truncated u8');
    return this.data[this.pos++];
  }

  u16(): number {
    if (this.remaining < 2) throw new LegacyDecodeError('truncated u16');
    const v = (this.data[this.pos] << 8) | this.data[this.pos + 1];
    this.pos += 2;
    return v;
  }

  skip(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.remaining) throw new LegacyDecodeError('skip out of range');
    this.pos += n;
  }

  bytes(n: number): Uint8Array {
    if (!Number.isSafeInteger(n) || n < 0 || n > this.remaining) throw new LegacyDecodeError('read out of range');
    const out = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  /** MLS variable-length integer (1, 2 or 4 bytes, canonical form only; the 8-byte form is rejected). */
  varint(): number {
    const first = this.u8();
    const prefix = first >> 6;
    if (prefix === 0) return first & 0x3f;
    // RFC 9420 §2.1.2: the shortest encoding is mandatory, so an overlong prefix is corrupt.
    // ts-mls' encoder always emits the shortest form (codec/variableLength.js: <64 → 1 byte,
    // <16384 → 2, else 4), so states written by the legacy fork never trip this.
    if (prefix === 1) {
      const v = ((first & 0x3f) << 8) | this.u8();
      if (v < 64) throw new LegacyDecodeError('non-canonical 2-byte varint');
      return v;
    }
    if (prefix === 2) {
      const b1 = this.u8();
      const b2 = this.u8();
      const b3 = this.u8();
      const v = (((first & 0x3f) << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
      if (v < 16384) throw new LegacyDecodeError('non-canonical 4-byte varint');
      return v;
    }
    throw new LegacyDecodeError('8-byte varint not supported');
  }

  /** `opaque x<V>`: varint length, then that many bytes. */
  varBytes(): Uint8Array {
    return this.bytes(this.varint());
  }

  /** A reader over the next `n` bytes, consuming them from this reader. */
  window(n: number): TlsReader {
    const start = this.pos;
    this.skip(n);
    return new TlsReader(this.data, start + n).seek(start);
  }

  private seek(pos: number): this {
    this.pos = pos;
    return this;
  }
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}
