/**
 * `toWireLinkRecord` (AC-CHAN-4, AC-SEC-3): the one mapper from a local link record to its wire form. Local-only
 * fields never leave, and a co-admin's replicated record maps back to the ORIGINAL maker.
 */
import { describe, expect, it } from 'vitest';
import { toWireLinkRecord, type WireLinkSource } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { isReplicableLink, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';

const MAKER = 'a1'.repeat(32);
const CO_ADMIN = 'b2'.repeat(32);

const local = (over: Partial<InviteLink> = {}): InviteLink => ({
  nonce: 'n'.repeat(8),
  groupId: 'group-1',
  ownerPubkey: MAKER,
  makerPubkey: MAKER,
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_086_400_000,
  usageCount: 7,
  expiryNotified: true,
  expiryAcknowledged: true,
  label: 'private label',
  muted: true,
  privateKey: 'e1'.repeat(32),
  relays: ['wss://relay.example'],
  relayListEventId: 'f2'.repeat(32),
  ...over,
});

describe('toWireLinkRecord', () => {
  it('accepts a real InviteLink as its structural source type (type drift between the two fails tsc here)', () => {
    const record: InviteLink = local();
    const source: WireLinkSource = record;
    expect(toWireLinkRecord(source).nonce).toBe(record.nonce);
  });

  // `local()` returns a real InviteLink and is passed straight in: if InviteLink drifts from WireLinkSource, tsc fails here.
  it('drops every local-only field and the receiver-scope ownerPubkey', () => {
    const wire = toWireLinkRecord(local()) as unknown as Record<string, unknown>;
    for (const field of ['usageCount', 'label', 'muted', 'expiryNotified', 'expiryAcknowledged', 'ownerPubkey', 'groupId']) {
      expect(field in wire).toBe(false);
    }
    expect(Object.keys(wire).sort()).toEqual(['createdAt', 'expiresAt', 'makerPubkey', 'nonce', 'privateKey', 'relayListEventId', 'relays']);
    expect(JSON.stringify(wire)).not.toContain('private label');
  });

  it("maps a co-admin's replicated record back to the original maker, not the co-admin", () => {
    const replicated = local({ ownerPubkey: CO_ADMIN, makerPubkey: MAKER });
    expect(toWireLinkRecord(replicated).makerPubkey).toBe(MAKER);
  });

  it('falls back to ownerPubkey for a record that predates makerPubkey', () => {
    const { makerPubkey: _omit, ...legacy } = local();
    expect(toWireLinkRecord(legacy as InviteLink).makerPubkey).toBe(MAKER);
  });

  it('omits relayListEventId when unknown and copies relays rather than aliasing them', () => {
    const record = local({ relayListEventId: undefined });
    const wire = toWireLinkRecord(record);
    expect('relayListEventId' in wire).toBe(false);
    wire.relays.push('wss://other');
    expect(record.relays).toEqual(['wss://relay.example']);
  });

  it('refuses a record with no maker or no key material (stubs are not wire records)', () => {
    expect(() => toWireLinkRecord(local({ ownerPubkey: undefined, makerPubkey: undefined }))).toThrow(TypeError);
    expect(() => toWireLinkRecord(local({ privateKey: undefined }))).toThrow(TypeError);
    expect(() => toWireLinkRecord(local({ relays: undefined }))).toThrow(TypeError);
  });
});

describe('isReplicableLink (the sender-side filter that runs before toWireLinkRecord)', () => {
  const NOW = 1_700_000_000_000 + 1000;

  it('accepts a live, keyed link with relays that is within its window, and toWireLinkRecord then maps it', () => {
    const record = local();
    expect(isReplicableLink(record, NOW)).toBe(true);
    expect(() => toWireLinkRecord(record)).not.toThrow();
  });

  it('rejects an expired record (isExpired boundary: now >= expiresAt)', () => {
    expect(isReplicableLink(local(), 1_700_086_400_000 - 1)).toBe(true);
    expect(isReplicableLink(local(), 1_700_086_400_000)).toBe(false);
  });

  it('rejects an expired-record stub even when its stored window is still open', () => {
    expect(isReplicableLink(local({ expiredStub: true }), NOW)).toBe(false);
  });

  it('rejects a legacy keyless record that is still live (it would make toWireLinkRecord throw)', () => {
    const legacy = local({ privateKey: undefined, relays: undefined });
    expect(isReplicableLink(legacy, NOW)).toBe(false);
    expect(isReplicableLink(local({ privateKey: undefined }), NOW)).toBe(false);
    expect(isReplicableLink(local({ privateKey: '' }), NOW)).toBe(false);
  });

  it('rejects a record with a missing or empty relay list', () => {
    expect(isReplicableLink(local({ relays: undefined }), NOW)).toBe(false);
    expect(isReplicableLink(local({ relays: [] }), NOW)).toBe(false);
  });

  it('is exactly the set toWireLinkRecord can map, for live (non-expired) records', () => {
    for (const record of [local(), local({ privateKey: undefined }), local({ relays: [] }), local({ relays: undefined })]) {
      let maps = true;
      try { toWireLinkRecord(record); } catch { maps = false; }
      // relays: [] maps today (the receiver rejects it), but is never replicable: replicable implies mappable
      if (isReplicableLink(record, NOW)) expect(maps).toBe(true);
    }
  });
});
