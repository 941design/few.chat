// @vitest-environment node
/**
 * Sync guard for the device wipe, a SOURCE SCAN driven from write CALL SITES.
 *
 * Enforced: every `localStorage|sessionStorage|storage .setItem(`, `fencedSetItem(`, `writeItem(` and `writeBackupLocalState(`
 * call under app/src must pass a first argument that starts with a name registered with the wipe
 * (STORAGE_KEYS.<key>, a deviceLocalKeys export, a DEVICE_WIPE_LOCAL_PREFIXES constant) or a deliberate
 * survivor (DEVICE_WIPE_KEY, RESET_GENERATION_KEY), or matches the reviewed per-file ALLOWLIST below.
 * String literals and unknown identifiers fail. Also enforced: every string export of deviceLocalKeys.ts is
 * in DEVICE_LOCAL_KEYS, and every allowlisted builder is checked against its file text.
 *
 * NOT enforced (limits of a text scan): writes through an aliased storage object (`const s = localStorage`),
 * keys computed far from the call, and keys written by third-party code (e.g. chakra-ui-color-mode).
 *
 * Reads source text, so it MUST be excluded from Stryker scratch includes.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORAGE_KEYS } from '@/src/types';
import * as deviceLocalKeys from '@/src/lib/deviceLocalKeys';
import { DEVICE_WIPE_LOCAL_PREFIXES, GROUP_TAB_PREFIX } from '@/src/lib/storage';
import { DEVICE_WIPE_KEY, RESET_GENERATION_KEY } from '@/src/lib/deviceWipeLock';
import { BACKUP_STATUS_PREFIX } from '@/src/lib/backup/status';
import { INTERRUPTED_TEXT_PREFIX } from '@/src/lib/marmot/send/interruptedText';
import { DM_SEND_PREFIX } from '@/src/lib/dmInterruptedSend';
import { FOREIGN_INBOX_RELAY_LIST_PREFIX, LEGACY_DISCOVERY_PREFIX } from '@/src/lib/marmot/client/inboxRelayOwnership';
import { KEY_PACKAGE_COVERAGE_PREFIX } from '@/src/lib/marmot/client/keyPackageCoverage';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');

/** Wiped prefix constants, by name. Must cover DEVICE_WIPE_LOCAL_PREFIXES exactly. */
const PREFIX_CONSTANTS: Record<string, string> = {
  BACKUP_STATUS_PREFIX, INTERRUPTED_TEXT_PREFIX, DM_SEND_PREFIX, LEGACY_DISCOVERY_PREFIX, GROUP_TAB_PREFIX,
  FOREIGN_INBOX_RELAY_LIST_PREFIX, KEY_PACKAGE_COVERAGE_PREFIX,
};

/** Deliberate survivors, by constant name, each with its reason. */
const KEEP: Record<string, { value: string; reason: string }> = {
  DEVICE_WIPE_KEY: { value: DEVICE_WIPE_KEY, reason: 'the wipe checkpoint; removed by finishWipe only after every step succeeded' },
  RESET_GENERATION_KEY: { value: RESET_GENERATION_KEY, reason: 'fences stale tabs after the wipe; carries no user data' },
};

const DEVICE_LOCAL_EXPORTS = Object.fromEntries(
  Object.entries(deviceLocalKeys).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
);

/**
 * Reviewed non-registered first arguments, per file. `via` must match the file text: a builder whose body
 * prepends a wiped prefix, or a constant whose literal is a wiped key; `generic` marks a helper whose own
 * callers are scanned separately.
 */
type Allowed = { file: string; arg: RegExp; reason: string; via?: RegExp; generic?: true };
const ALLOWLIST: Allowed[] = [
  { file: 'lib/storage.ts', arg: /^testKey\b/, generic: true, reason: 'availability probe key __lp_test__, removed on the next line' },
  { file: 'lib/storage.ts', arg: /^key\b/, generic: true, reason: 'writeItem helper; its callers (writeItem( sites) are scanned' },
  { file: 'lib/deviceWipeLock.ts', arg: /^key\b/, generic: true, reason: 'fencedSetItem helper; its callers (fencedSetItem( sites) are scanned' },
  { file: 'lib/backup/localState.ts', arg: /^key\b/, generic: true, reason: 'writeBackupLocalState helper; its callers are scanned' },
  { file: 'lib/knownPeers.ts', arg: /^KNOWN_PEERS_KEY\b/, via: /const KNOWN_PEERS_KEY = 'lp_knownPeers_v1'/, reason: 'local alias of STORAGE_KEYS.knownPeers (value asserted below)' },
  { file: 'lib/knownPeers.ts', arg: /^KNOWN_PEERS_MIGRATED_KEY\b/, via: /const KNOWN_PEERS_MIGRATED_KEY = 'lp_knownPeersMigrated_v2'/, reason: 'local alias of STORAGE_KEYS.knownPeersMigrated (value asserted below)' },
  { file: 'lib/marmot/groupTabs.ts', arg: /^scope$/, via: /const scope = GROUP_TAB_PREFIX \+/, reason: 'account handoff ticket' },
  { file: 'lib/marmot/groupTabs.ts', arg: /^grantsKey$/, via: /const scope = GROUP_TAB_PREFIX \+[\s\S]*const grantsKey = scope \+/, reason: 'view approvals under the same account scope' },
  { file: 'lib/dmInterruptedSend.ts', arg: /^prefix\(/, via: /const prefix = .*\$\{DM_SEND_PREFIX\}/, reason: 'builder over the wiped DM_SEND_PREFIX' },
  { file: 'lib/marmot/send/interruptedText.ts', arg: /^prefix\(/, via: /const prefix = .*\$\{INTERRUPTED_TEXT_PREFIX\}/, reason: 'builder over the wiped INTERRUPTED_TEXT_PREFIX' },
  { file: 'lib/marmot/client/keyPackageCoverage.ts', arg: /^coverageStorageKey\(/, via: /return KEY_PACKAGE_COVERAGE_PREFIX \+/, reason: 'builder over the wiped KEY_PACKAGE_COVERAGE_PREFIX' },
  { file: 'lib/backup/acceptedFingerprint.ts', arg: /^key\(/, via: /const key = \(owner: string\) => `\$\{BACKUP_STATUS_PREFIX\}/, reason: 'builder over the wiped BACKUP_STATUS_PREFIX' },
  { file: 'lib/marmot/client/inboxRelayOwnership.ts', arg: /^key\b/, via: /const key = FOREIGN_INBOX_RELAY_LIST_PREFIX \+/, reason: 'foreign list key built from the wiped FOREIGN_INBOX_RELAY_LIST_PREFIX' },
  { file: 'lib/marmot/client/inboxRelayOwnership.ts', arg: /^key\b/, via: /const key = LEGACY_DISCOVERY_PREFIX \+/, reason: 'legacy key built from the wiped LEGACY_DISCOVERY_PREFIX' },
];

type Site = { file: string; line: number; arg: string };

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

/** Text of the first call argument starting just after `(`: up to the first top-level comma or closing paren. */
function firstArgument(text: string, from: number): string {
  let depth = 0;
  let end = from;
  for (; end < text.length; end += 1) {
    const ch = text[end];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { if (depth === 0) break; depth -= 1; }
    else if (ch === ',' && depth === 0) break;
  }
  return text.slice(from, end).replace(/\s+/g, ' ').trim();
}

const WRITE_CALL = /(?:\b(?:local|session)Storage\??|\bstorage\??)\.setItem\(|(?<!function )\bwriteItem(?:<[^>(]*>)?\(|(?<!function )\bwriteBackupLocalState\(|(?<!function )\bfencedSetItem\(/g;

function scan(root: string): Site[] {
  const sites: Site[] = [];
  for (const file of sourceFiles(root)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(WRITE_CALL)) {
      const before = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
      if (/^\s*(\*|\/\/)/.test(before)) continue; // comment
      sites.push({
        file: path.relative(root, file),
        line: text.slice(0, match.index).split('\n').length,
        arg: firstArgument(text, match.index + match[0].length),
      });
    }
  }
  return sites;
}

const registeredNames = [
  ...Object.keys(DEVICE_LOCAL_EXPORTS),
  ...Object.keys(PREFIX_CONSTANTS),
  ...Object.keys(KEEP),
];

function registeredName(arg: string): string | undefined {
  const storageKey = arg.match(/^STORAGE_KEYS\.(\w+)(?![\w$])/);
  if (storageKey) return storageKey[1] in STORAGE_KEYS ? `STORAGE_KEYS.${storageKey[1]}` : undefined;
  return registeredNames.find((name) => new RegExp(`^${name}(?![\\w$])`).test(arg));
}

function allowed(site: Site, text: string): Allowed | undefined {
  return ALLOWLIST.find((entry) => entry.file === site.file && entry.arg.test(site.arg) && (!entry.via || entry.via.test(text)));
}

function unregistered(root: string): string[] {
  return scan(root).filter((site) => {
    if (registeredName(site.arg)) return false;
    return !allowed(site, fs.readFileSync(path.join(root, site.file), 'utf8'));
  }).map((site) => `${site.file}:${site.line} setItem(${site.arg})`);
}

const wiped = (key: string): boolean =>
  (Object.values(STORAGE_KEYS) as string[]).includes(key)
  || (deviceLocalKeys.DEVICE_LOCAL_KEYS as readonly string[]).includes(key)
  || DEVICE_WIPE_LOCAL_PREFIXES.some((prefix) => key.startsWith(prefix));

describe('device wipe covers every localStorage key the app writes', () => {
  it('lists every string constant exported by deviceLocalKeys.ts in DEVICE_LOCAL_KEYS', () => {
    expect(Object.keys(DEVICE_LOCAL_EXPORTS).length).toBeGreaterThanOrEqual(5);
    const unlisted = Object.entries(DEVICE_LOCAL_EXPORTS)
      .filter(([, value]) => !(deviceLocalKeys.DEVICE_LOCAL_KEYS as readonly string[]).includes(value));
    expect(unlisted).toEqual([]);
  });

  it('names every wiped prefix constant, and each constant is actually wiped', () => {
    expect([...DEVICE_WIPE_LOCAL_PREFIXES].sort()).toEqual(Object.values(PREFIX_CONSTANTS).sort());
  });

  it('passes only registered or reviewed keys at every write call site', () => {
    expect(unregistered(SRC)).toEqual([]);
  });

  it('actually sees the known write sites (the scan is not vacuous)', () => {
    const names = new Set(scan(SRC).map((site) => registeredName(site.arg)));
    for (const known of ['STORAGE_KEYS.signerMode', 'STORAGE_KEYS.backupDirty', 'UNREAD_LAST_READ_KEY',
      'UNREAD_LAST_READ_DM_KEY', 'DM_HEALED_MARKER_KEY', 'TURN_CONFIG_KEY', 'BACKUP_STATUS_PREFIX',
      'DEVICE_WIPE_KEY', 'RESET_GENERATION_KEY']) {
      expect(names, known).toContain(known);
    }
  });

  it('keeps survivors live: written by the app and deliberately not wiped', () => {
    const names = new Set(scan(SRC).map((site) => registeredName(site.arg)));
    for (const [name, { value }] of Object.entries(KEEP)) {
      expect(names, name).toContain(name);
      expect(wiped(value), name).toBe(false);
    }
  });

  it('uses every allowlist entry, and each one still holds in its file', () => {
    const sites = scan(SRC);
    for (const entry of ALLOWLIST) {
      const text = fs.readFileSync(path.join(SRC, entry.file), 'utf8');
      expect(sites.some((site) => site.file === entry.file && entry.arg.test(site.arg)), entry.reason).toBe(true);
      if (entry.via) expect(entry.via.test(text), entry.reason).toBe(true);
      else expect(entry.generic, entry.reason).toBe(true);
    }
    expect(Object.values(STORAGE_KEYS)).toEqual(expect.arrayContaining(['lp_knownPeers_v1', 'lp_knownPeersMigrated_v2']));
  });

  describe('probes (the scan goes red on each unregistered write shape)', () => {
    const probe = (source: string): string[] => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-probe-'));
      try {
        fs.writeFileSync(path.join(dir, 'probe.ts'), source);
        return unregistered(dir);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    };
    it.each([
      ['inline literal', "localStorage.setItem('lp_x', '1');"],
      ['literal without prefix', "localStorage.setItem('theme', '1');"],
      ['unknown constant', "const K = 'lp_y'; localStorage.setItem(K, '1');"],
      ['indented const', "function f() {\n  const K = 'lp_y';\n  localStorage?.setItem(K, '1');\n}"],
      ['key builder', "const k = (a: string) => 'lp_z:' + a; globalThis.localStorage?.setItem(k('a'), '1');"],
      ['sessionStorage', "sessionStorage.setItem('lp_s', '1');"],
      ['writeItem helper', "writeItem('lp_w', 1);"],
      ['backup helper', "writeBackupLocalState('lp_b', '1');"],
      ['multi-line argument', "localStorage.setItem(\n  'lp_m',\n  '1');"],
    ])('flags %s', (_name, source) => {
      expect(probe(source)).toHaveLength(1);
    });
    it('accepts registered names', () => {
      expect(probe('localStorage.setItem(STORAGE_KEYS.settings, "1"); writeBackupLocalState(BACKUP_STATUS_PREFIX + o, "1");')).toEqual([]);
    });
    it('flags an unknown STORAGE_KEYS member', () => {
      expect(probe('localStorage.setItem(STORAGE_KEYS.notAKey, "1");')).toHaveLength(1);
    });
  });
});

/**
 * Wipe-write fence guard. A raw `localStorage.setItem(` bypasses the pending-wipe fence, so data written
 * after the wipe cleared its store survives it (bug: dm-arrival-during-wipe-persists). App writes go through
 * `fencedSetItem` (deviceWipeLock.ts) or `writeItem` (storage.ts). The files below are the reviewed exceptions.
 */
const RAW_SETITEM = /(?:\b(?:local|session)Storage\??|\bstorage\??)\.setItem\(/g;
const RAW_ALLOWLIST: Record<string, { count: number; reason: string }> = {
  'lib/storage.ts': { count: 7, reason: 'the wipe machinery itself (checkpoint, generation), the fence-aware writeItem and the availability probe' },
  'lib/deviceWipeLock.ts': { count: 1, reason: 'fencedSetItem, the fence helper' },
  'context/NostrIdentityContext.tsx': { count: 2, reason: 'credential/signer writes; the wipe detects a credential change itself (assertWipeCredentials)' },
  'lib/nip46Perms.ts': { count: 3, reason: 'NIP-46 session credentials via a storage handle; covered by the wipe credential binding (assertWipeCredentials)' },
  'lib/nostrKeys.ts': { count: 1, reason: 'identity key write; covered by the wipe credential binding' },
  'lib/backup/relayBackup.ts': { count: 4, reason: 'relay-backup restore; BackupContext refuses to start one while a wipe is pending' },
  'lib/marmot/client/inboxRelayOwnership.ts': { count: 2, reason: 'client/ may import nothing outside itself (importBoundary test), so it cannot use fencedSetItem; the key is per peer pubkey (relay-list ownership record), safe only because the group lifecycle is stopped before resetAllData' },
  'lib/marmot/client/keyPackageCoverage.ts': { count: 1, reason: 'client/ import boundary, as above; key-package coverage cache, rebuilt from the network' },
  'lib/backup/localState.ts': { count: 1, reason: 'writeBackupLocalState helper for backup bookkeeping; backups are suspended during a wipe' },
};

describe('raw localStorage.setItem stays behind the device-wipe fence', () => {
  const rawSites = (root: string): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const file of sourceFiles(root)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(RAW_SETITEM)) {
        const before = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
        if (/^\s*(\*|\/\/)/.test(before)) continue;
        const rel = path.relative(root, file);
        counts[rel] = (counts[rel] ?? 0) + 1;
      }
    }
    return counts;
  };

  it('has no raw setItem outside the reviewed allowlist, and the allowlist is exact', () => {
    const found = rawSites(SRC);
    const expected = Object.fromEntries(Object.entries(RAW_ALLOWLIST).map(([file, { count }]) => [file, count]));
    expect(found).toEqual(expected);
  });

  it('goes red on a new unfenced writer', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-fence-probe-'));
    try {
      fs.writeFileSync(path.join(dir, 'probe.ts'), "localStorage.setItem(STORAGE_KEYS.contacts, '{}');");
      expect(rawSites(dir)).toEqual({ 'probe.ts': 1 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
