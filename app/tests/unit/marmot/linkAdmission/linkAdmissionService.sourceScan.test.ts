// @vitest-environment node
/**
 * S12 source scans (comment-stripped, so a comment can neither satisfy nor trip a scan):
 *  - the creation path takes its relay set and publish port from the session (`linkRelaySet()` / `publishLinkKeyEvent`),
 *    mirroring the delete-side scan (N-S1);
 *  - both production stores carry the session-bound `allowed()`, the v1 channel is built with a rejecting `adminsOf`;
 *  - AC-PRIV-2 / D-S1V: the repo-wide confinement of the link private key.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '../../../../src');

/** Removes block and line comments, keeping string literals (a `//` inside a URL string survives). */
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '/' && n === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c; i++;
      while (i < text.length && text[i] !== quote) { if (text[i] === '\\') { out += text[i++]; } out += text[i++] ?? ''; }
      out += text[i++] ?? '';
      continue;
    }
    out += c; i++;
  }
  return out;
}

const read = (path: string) => stripComments(readFileSync(resolve(SRC, path), 'utf8'));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts') ? [full] : [];
  });
}

/** The text of every call `<opening>...)` with balanced parentheses, starting at each match of `opening` (which ends in `(`). */
function callBodies(source: string, opening: RegExp): string[] {
  const bodies: string[] = [];
  const re = new RegExp(opening.source, 'g');
  for (let m = re.exec(source); m; m = re.exec(source)) {
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    while (i < source.length && depth > 0) { if (source[i] === '(') depth++; else if (source[i] === ')') depth--; i++; }
    bodies.push(source.slice(start, i - 1));
  }
  return bodies;
}

const membership = read('lib/marmot/groupSessionMembership.ts');
const service = read('lib/marmot/linkAdmission/linkAdmissionService.ts');

describe('the creation path takes relays and publish from the session (N-S1)', () => {
  it('the session defines the link relay set from its configured relays and the publish port over its own transport', () => {
    expect(membership).toMatch(/const linkRelaySet = \(\): string\[\] => \[\.\.\.deps\.defaultRelays\];/);
    expect(membership).toMatch(/const publishLinkKeyEvent = \(relays: string\[\], event: NostrEvent\) => \{ assertLease\(\); return deps\.transport\.publish\(relays, event\); \};/);
  });

  it('createLinkAdmissionService is handed exactly those two (fails if the wiring is dropped or replaced)', () => {
    const [body] = callBodies(membership, /createLinkAdmissionService\(\{/);
    expect(body).toBeDefined();
    expect(body).toMatch(/^\s*ownPubkey: pubkey,/);
    expect(body).toMatch(/\n\s*linkRelaySet,\n/);
    expect(body).toMatch(/\n\s*publish: publishLinkKeyEvent,\n/);
  });

  it('the service reads the relay set through deps.linkRelaySet() and publishes through deps.publish inside createMakerLink', () => {
    expect(service).toMatch(/const relays = \[\.\.\.deps\.linkRelaySet\(\)\];/);
    const [call] = callBodies(service, /createMakerLink\(\{/);
    expect(call).toMatch(/\brelays,/);
    expect(call).toMatch(/publish: \(to, event\) => deps\.publish\(to, event\)/);
    // No other relay source: not the account's inbox list, not a constant, not caller input.
    expect(service).not.toMatch(/defaultRelays|inboxRelay|wss?:\/\//);
  });

  it('the creation input offers no relay, publish or key field (a caller cannot substitute them)', () => {
    const [, input] = /export interface CreateLinkInput \{([\s\S]*?)\n\}/.exec(service) ?? [];
    expect(input).toBeDefined();
    expect(input).not.toMatch(/\brelays\b|\bpublish\b|keyPair|privateKey/);
  });

  it('link creation and deletion are reachable only through the session actions (the UI imports no link plumbing)', () => {
    for (const component of ['components/groups/GenerateInviteLinkModal.tsx', 'components/groups/ManageInviteLinksModal.tsx']) {
      const source = read(component);
      expect(source, component).not.toMatch(/createMakerLink|deleteMakerLink|insertLinkRecordIfAbsent|deleteInviteLink|publishLinkKeyEvent|linkRelaySet|generateLinkKeyPair/);
    }
  });
});

describe('deletion and sends (S12 composition rules)', () => {
  it('deleteLink calls deleteMakerLink exactly once, removing through the inbound serial chain', () => {
    expect(service.match(/deleteMakerLink\(/g)).toHaveLength(1);
    expect(service).toMatch(/remove: \(nonce\) => deps\.inbound\.runExclusive\(\(\) => removeWithTombstone\(nonce\)\)/);
  });

  it('the tombstone is added before the record is removed, inside the same job', () => {
    const [, body] = /const removeWithTombstone = async \(nonce: string\): Promise<void> => \{([\s\S]*?)\n  \};/.exec(service) ?? [];
    expect(body).toBeDefined();
    expect(body.indexOf('deps.tombstones.add(')).toBeGreaterThan(-1);
    expect(body.indexOf('deps.tombstones.add(')).toBeLessThan(body.indexOf('deps.links.remove('));
  });

  it('the admin channel is the v1 transport over a rejecting adminsOf (never the []-returning group gate)', () => {
    const [body] = callBodies(membership, /createAdminChannelTransportV1\(\{/);
    expect(body).toMatch(/adminsOf: createAdminsOf\(\(id\) => live\.get\(id\)\)/);
    expect(body).not.toMatch(/gates\.adminsOf|createGroupGates|adminsOf: async/);
  });

  it('only the transport module touches sendInboxRumor: the service and the composition call it through the channel / a delegate', () => {
    expect(service).not.toMatch(/sendInboxRumor|giftWrap|wrapEvent/);
  });
});

describe('both production stores are built with the session-bound allowed()', () => {
  it('sessionWritable is "not disposed and lease held", and BOTH stores receive it', () => {
    expect(membership).toMatch(/const sessionWritable = \(\) => !disposed && handle\.leaseHeld\(\);/);
    expect(membership).toMatch(/const tombstoneStore = createAccountTombstoneStore\(pubkey, \{ allowed: sessionWritable \}\);/);
    expect(membership).toMatch(/const parkingStore = createAccountParkingStore\(pubkey, \{ allowed: sessionWritable \}\);/);
  });

  it('the service and the inbound handler get those store instances and the same predicate', () => {
    const [inbound] = callBodies(membership, /createAdminChannelInbound\(\{/);
    expect(inbound).toMatch(/tombstones: tombstoneStore,/);
    expect(inbound).toMatch(/parking: parkingStore,/);
    expect(inbound).toMatch(/allowed: sessionWritable,/);
    const [svc] = callBodies(membership, /createLinkAdmissionService\(\{/);
    expect(svc).toMatch(/tombstones: tombstoneStore,/);
    expect(svc).toMatch(/parking: parkingStore,/);
    expect(svc).toMatch(/allowed: sessionWritable,/);
  });

  it('the link inserts of the creation path are lease-guarded', () => {
    expect(membership).toMatch(/insert: guarded\(sessionLinks\.insertLive\)/);
  });
});

describe('AC-PRIV-2 / D-S1V: the link private key is confined (repo-wide)', () => {
  const files = walk(SRC).map((file) => ({ path: relative(SRC, file), source: stripComments(readFileSync(file, 'utf8')) }));
  /** The only modules that may name a link's `privateKey`: they read it from the link record or the wire record they validate. */
  const READERS = new Set([
    'lib/marmot/inviteLinkStorage.ts',
    'lib/marmot/linkAdmission/linkKey.ts',
    'lib/marmot/linkAdmission/createMakerLink.ts',
    'lib/marmot/linkAdmission/deleteMakerLink.ts',
    'lib/marmot/linkAdmission/adminChannel.ts',
    'lib/marmot/linkAdmission/adminChannelInbound.ts',
    // S3: reads the key off the link record to unwrap requests (linkKeyReceive.sourceScan.test.ts pins how).
    'lib/marmot/linkAdmission/linkKeyReceive.ts',
    // S7: the approver signs the admission proof with the key read from the link record (admissionProof.ts: `signAdmissionProof`
    // takes it as an argument; admissionProofIssuer.ts reads it off the record). admissionProof.sourceScan.test.ts pins how, and
    // that the requester-side modules (inbound handler, auto-accept, outbound store) never name it.
    'lib/marmot/linkAdmission/admissionProof.ts',
    'lib/marmot/linkAdmission/admissionProofIssuer.ts',
  ]);
  const touchesLinks = (source: string) => /inviteLinkStorage|marmot\/linkAdmission\/|from '\.\/linkAdmission\/|from '\.\.?\/linkKey'|from '\.\/linkKey'|InviteLink\b|LinkKeyPair/.test(source);
  const linkFiles = files.filter((f) => touchesLinks(f.source) || f.path.startsWith('lib/marmot/linkAdmission/'));

  it('finds the link modules at all (the scan is not vacuous)', () => {
    expect(linkFiles.length).toBeGreaterThan(10);
    for (const reader of READERS) expect(files.some((f) => f.path === reader), reader).toBe(true);
  });

  it('no module outside the reader set names a link `privateKey` (UI, contexts, the service and the composition never touch it)', () => {
    const offenders = linkFiles.filter((f) => !READERS.has(f.path) && /\bprivateKey\b|\bnsec\b|nsecEncode/.test(f.source)).map((f) => f.path);
    // Account-level key code (signer adapters, identity) is not link code and does not import link modules.
    expect(offenders).toEqual([]);
  });

  it('the key is never an argument of console.*, in any module that handles links', () => {
    const offenders: string[] = [];
    for (const f of linkFiles) {
      for (const body of callBodies(f.source, /console\.(?:log|info|warn|error|debug|trace)\(/)) {
        if (/\bprivateKey\b|\bnsec\b|\bsecret|\bkeyPair\b|(?:^|,)\s*(?:link|record|payload|wire|keyPair)\s*(?:,|$)/.test(body)) offenders.push(`${f.path}: ${body.trim().slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the key is never passed to a URL builder, URL or query parameter', () => {
    const offenders: string[] = [];
    for (const f of linkFiles) {
      const spans = [/buildInviteUrl\(/, /new URL\(/, /\.searchParams\.(?:set|append)\(/, /new URLSearchParams\(/, /encodeURIComponent\(/].flatMap((re) => callBodies(f.source, re));
      for (const body of spans) if (/\bprivateKey\b|\bnsec\b/.test(body)) offenders.push(`${f.path}: ${body.trim().slice(0, 80)}`);
    }
    expect(offenders).toEqual([]);
    // The one URL builder takes the PUBLIC key by name.
    expect(read('lib/marmot/inviteLinkGeneration.ts')).toMatch(/linkKeyNpub\?: string/);
    expect(read('lib/marmot/inviteLinkGeneration.ts')).not.toMatch(/privateKey/);
  });

  it('the createMakerLink URL call passes the PUBLIC key only', () => {
    const [call] = callBodies(read('lib/marmot/linkAdmission/createMakerLink.ts'), /buildInviteUrl\(\{/);
    expect(call).toMatch(/linkKeyNpub: keyPair\.npub/);
    expect(call).not.toMatch(/privateKey/);
  });

  it('BackupPayload cannot carry link material: the backup module imports no link module and names none', () => {
    const backup = read('lib/backup/relayBackup.ts');
    expect(backup).not.toMatch(/inviteLinkStorage|linkAdmission|InviteLink|linkKey|relayListEventId/);
    const payload = /interface BackupPayload \{([\s\S]*?)\n\}/.exec(backup);
    expect(payload?.[1].match(/^ {2}(\w+)\??:/gm)?.map((l) => l.trim().replace(/\??:$/, ''))).toEqual(['version', 'createdAt', 'settings', 'userProfile']);
  });

  it('the service reports failures as sanitized name/code errors and logs nothing itself', () => {
    expect(service).not.toMatch(/console\./);
    expect(service).toMatch(/function sanitized\(context: string, error: unknown\): Error/);
  });
});
