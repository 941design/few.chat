import type { NostrEvent } from '@941design/nostr-events/event';
import type { PublishResponse } from '@941design/nostr-events/transport/contract';
import { canonicalRelayUrl } from './relayUrl';

/**
 * Per-relay key-package coverage.
 *
 * The library accepts a key-package publish as soon as ANY target relay acks it, so a relay that
 * refuses (or never answers) is skipped silently. This module republishes the account's EXISTING
 * kind-30443 slot events to the relays that are not yet known to hold them, counts a relay as covered
 * only on a real acknowledgement, and keeps a local, per-account record of that knowledge so a later
 * boot can repair what an interrupted relay-settings save left behind.
 *
 * Privacy: only the account's own key-package events (public by design) are ever published here; the
 * record never leaves the device. Profile data (kind 0) is never touched.
 */

const KEY_PACKAGE_KIND = 30443;
/** localStorage key prefix; one record per account, removed by the device reset. */
export const KEY_PACKAGE_COVERAGE_PREFIX = 'few-key-package-coverage:';

const RETRY_ROUNDS = 2; // first attempt + one bounded retry

interface CoverageRecord {
  /** Relays that acknowledged every event in `slotIds`. */
  relays: string[];
  slotIds: string[];
}

type Publish = (relays: string[], event: NostrEvent, opts?: { signal?: AbortSignal }) => Promise<Record<string, PublishResponse>>;

export interface KeyPackageCoverageInput {
  pubkey: string;
  /** The configured relay set that should hold the key packages. */
  relays: readonly string[];
  /** The account's current slot events (`keyPackages.list()`). */
  slots: readonly NostrEvent[];
  publish: Publish;
  /** False once the lease is lost or the caller aborted: nothing is published or recorded after that. */
  isLive: () => boolean;
  /**
   * `save`: a relay-settings save just rotated the slots; publish to every relay.
   * `boot`: publish only to relays missing from the record (all of them if the slots changed or the
   * record is absent).
   */
  mode: 'save' | 'boot';
  signal?: AbortSignal;
  /** Re-read just before the record write; false (slots rotated meanwhile) skips the write. */
  slotIdsStillCurrent?: (publishedIds: readonly string[]) => Promise<boolean>;
}

interface KeyPackageCoverageResult {
  /** True when nothing was attempted because the caller is no longer live (or there was nothing to publish). */
  skipped: boolean;
  covered: string[];
  uncovered: string[];
  /** Number of publish calls made (0 for a full-coverage no-op). */
  publishes: number;
}

export function coverageStorageKey(pubkey: string): string {
  return KEY_PACKAGE_COVERAGE_PREFIX + pubkey;
}

function readRecord(pubkey: string): CoverageRecord | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(coverageStorageKey(pubkey));
    if (raw == null) return undefined;
    const parsed: unknown = JSON.parse(raw);
    const isStrings = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every((item) => typeof item === 'string');
    if (parsed && typeof parsed === 'object' &&
        isStrings((parsed as CoverageRecord).relays) && isStrings((parsed as CoverageRecord).slotIds)) {
      return parsed as CoverageRecord;
    }
  } catch {
    // Unavailable storage or malformed JSON: treat as no record, which only causes a harmless republish.
  }
  return undefined;
}

function writeRecord(pubkey: string, record: CoverageRecord): void {
  try {
    globalThis.localStorage?.setItem(coverageStorageKey(pubkey), JSON.stringify(record));
  } catch {
    // Storage is advisory; without it the next boot simply republishes.
  }
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item) => b.includes(item));

export async function ensureKeyPackageCoverage(input: KeyPackageCoverageInput): Promise<KeyPackageCoverageResult> {
  const { pubkey, publish, isLive, signal } = input;
  // Spellings that differ only by normalisation (trailing slash, case) are one relay.
  const canon = (relay: string) => canonicalRelayUrl(relay) ?? relay;
  const relays = [...new Map(input.relays.map((relay) => [canon(relay), relay])).values()];
  for (const event of input.slots) {
    if (event.kind !== KEY_PACKAGE_KIND || event.pubkey !== pubkey) {
      throw new Error(`Refusing to publish kind ${event.kind} event from ${event.pubkey}: only own kind ${KEY_PACKAGE_KIND} key packages are allowed`);
    }
  }
  const skipped = (): KeyPackageCoverageResult => ({ skipped: true, covered: [], uncovered: relays, publishes: 0 });
  if (!input.slots.length || !relays.length || !isLive() || signal?.aborted) return skipped();

  const slotIds = input.slots.map(({ id }) => id);
  const record = readRecord(pubkey);
  const recordCurrent = !!record && sameSet(record.slotIds, slotIds);
  const recorded = new Set((record?.relays ?? []).map(canon));
  const known = input.mode === 'boot' && recordCurrent ? relays.filter((relay) => recorded.has(canon(relay))) : [];
  const targets = relays.filter((relay) => !known.includes(relay));
  if (!targets.length) {
    // Forget relays that left the configured set; nothing to publish.
    if (record && record.relays.length !== known.length) writeRecord(pubkey, { relays: known, slotIds });
    return { skipped: false, covered: known, uncovered: [], publishes: 0 };
  }

  // relay -> slot ids it has not acknowledged yet
  const pending = new Map(targets.map((relay) => [relay, new Set(slotIds)]));
  // Only a relay that answered ok:false gets a second round. The transport reports a silent relay's deadline as
  // ok:false ('publish-timeout') too, so it IS retried once; a relay with no response entry, or a publish that
  // throws, is not.
  let eligible = new Set(targets);
  let publishes = 0;
  for (let round = 0; round < RETRY_ROUNDS && pending.size; round++) {
    const refused = new Set<string>();
    // One round = all slots in parallel, so a silent relay costs one deadline, not one per slot.
    publishes += input.slots.length;
    await Promise.all(input.slots.map(async (event) => {
      const wanting = [...pending].filter(([relay, ids]) => eligible.has(relay) && ids.has(event.id)).map(([relay]) => relay);
      if (!wanting.length) { publishes--; return; }
      let responses: Record<string, PublishResponse> = {};
      try {
        responses = await publish(wanting, event, signal ? { signal } : undefined);
      } catch {
        // A failed attempt leaves these relays uncovered; a later boot repairs them.
        return;
      }
      // The transport may key its answers by a normalised form of the URL we passed in.
      const byCanonical = new Map(Object.entries(responses).map(([url, response]) => [canon(url), response]));
      for (const relay of wanting) {
        const response = responses[relay] ?? byCanonical.get(canon(relay));
        if (!response) continue;
        if (response.ok || response.message?.startsWith('duplicate:')) {
          const ids = pending.get(relay)!;
          ids.delete(event.id);
          if (!ids.size) pending.delete(relay);
        } else {
          refused.add(relay);
        }
      }
    }));
    if (!isLive() || signal?.aborted) return skipped();
    eligible = new Set([...refused].filter((relay) => pending.has(relay)));
  }

  const covered = relays.filter((relay) => known.includes(relay) || (targets.includes(relay) && !pending.has(relay)));
  const uncovered = relays.filter((relay) => !covered.includes(relay));
  if (!isLive() || signal?.aborted) return skipped();
  // The slots may have rotated while we were publishing; recording the old ids would claim coverage for them.
  if (input.slotIdsStillCurrent && !(await input.slotIdsStillCurrent(slotIds))) {
    return { skipped: false, covered, uncovered, publishes };
  }
  writeRecord(pubkey, { relays: covered, slotIds });
  return { skipped: false, covered, uncovered, publishes };
}
