// @vitest-environment node
/**
 * link-key-receive source scans (comment-stripped, so a comment can neither satisfy nor trip a scan):
 *  - AC-PRIV-1: the three modules publish nothing (no publish port, no gift-wrap or event-signing helper, no kind-0);
 *  - D-S1V: the link private key is read only from a link record, never logged, never put in an error or a URL;
 *  - composition: the receive path is registered with the service, built over the session's own ports, disposed with it;
 *  - the relay set comes from the record only (never the session's default relays).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

function callBody(source: string, opening: RegExp): string {
  const m = new RegExp(opening.source, 'g').exec(source);
  expect(m, String(opening)).not.toBeNull();
  let depth = 1;
  let i = (m as RegExpExecArray).index + (m as RegExpExecArray)[0].length;
  const start = i;
  while (i < source.length && depth > 0) { if (source[i] === '(') depth++; else if (source[i] === ')') depth--; i++; }
  return source.slice(start, i - 1);
}

const MODULES = ['receive', 'transport', 'seen'] as const;
const files = {
  receive: read('lib/marmot/linkAdmission/linkKeyReceive.ts'),
  transport: read('lib/marmot/linkAdmission/linkKeyTransport.ts'),
  seen: read('lib/marmot/linkAdmission/linkKeySeenIdbPort.ts'),
};
const membership = read('lib/marmot/groupSessionMembership.ts');

describe('AC-PRIV-1: the receive path publishes nothing', () => {
  it.each(MODULES)('%s: no publish, no gift-wrap / signing helper, no kind-0, no profile field, no console', (name) => {
    const source = files[name];
    expect(source).not.toMatch(/publish|sendInboxRumor|wrapEvent|createWrap|createSeal|finalizeEvent|giftWrap/i);
    expect(source).not.toMatch(/kind:\s*0\b|kinds:\s*\[\s*0\b|kind === 0\b|\bavatar\b|\babout\b|\bpicture\b/);
    expect(source).not.toMatch(/console\./);
  });

  it('the transport exposes only the read side to its caller', () => {
    expect(files.transport).toMatch(/transport: Pick<TransportContract, 'subscription' \| 'requestWithDeadline'>/);
  });

  it('the AUTH signer signs only a kind-22242 response for a relay of the link relay set', () => {
    // the guard itself is exercised behaviourally in linkKeyTransport.authGuard.test.ts; here: the signer cannot bypass it
    expect(files.transport).toMatch(/template\.kind !== AUTH_KIND/);
    expect(files.transport).toMatch(/approved\.has\(target\)/);
    expect(files.transport).toMatch(/if \(!isAuthTemplateAllowed\(template, approved, closed\)\) \{\s*throw/);
  });
});

describe('D-S1V: link private key confinement in link-key-receive', () => {
  it('the receive module reads a private key only off a link record (link / record / bound), per use', () => {
    const uses = [...files.receive.matchAll(/([A-Za-z_]\w*)[?!]*\.privateKey\b/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const holder of uses) expect(['link', 'record', 'bound'], holder).toContain(holder);
    // and the records come from the injected link store
    expect(files.receive).toMatch(/const record = await deps\.links\.get\(conn\.nonce\)/);
    expect(files.receive).toMatch(/const bound = await deps\.links\.get\(payload\.nonce\)/);
    expect(files.receive).toMatch(/const record = await deps\.links\.get\(nonce\)/);
  });

  it('neither the transport nor the seen-set module names a private key at all', () => {
    expect(files.transport).not.toMatch(/privateKey|nsec|secretKey/);
    expect(files.seen).not.toMatch(/privateKey|nsec|secretKey/);
  });

  it('the key is never in a template string, JSON.stringify, error message, report or decision', () => {
    expect(files.receive).not.toMatch(/`[^`]*\$\{[^}]*(privateKey|secret)[^}]*\}[^`]*`/);
    expect(files.receive).not.toMatch(/JSON\.stringify\([^)]*(privateKey|secret)/);
    expect(files.receive).not.toMatch(/(new Error|report|decide)\([^)]*(privateKey|secret)/);
    expect(files.receive).toMatch(/function sanitized\(context: string, error: unknown\): Error/);
  });

  it('the relay set is the record\'s: the module never reads the session defaults', () => {
    expect(files.receive).not.toMatch(/defaultRelays|linkRelaySet|wss?:\/\//);
    expect(files.receive).toMatch(/const relays = \[\.\.\.\(link\.relays as string\[\]\)\]/);
  });
});

describe('composition', () => {
  const body = () => callBody(membership, /createLinkKeyReceive\(\{/);

  it('is built over the session\'s own ports: the same acceptance core, the guarded link reads, the lease gate', () => {
    const b = body();
    expect(b).toMatch(/ownerPubkey: pubkey,/);
    expect(b).toMatch(/acceptance: joinRequestAcceptance,/);
    expect(b).toMatch(/links: \{ get: sessionLinks\.get, loadAll: listSessionLinks \},/);
    expect(membership).toMatch(/const listSessionLinks = \(\) => loadAllInviteLinks\(pubkey\)/);
    expect(b).toMatch(/seen: createLinkKeySeenStore\(pubkey, \{ allowed: sessionWritable \}\),/);
    expect(b).toMatch(/allowed: sessionWritable,/);
    expect(b).toMatch(/createTransport: deps\.createLinkKeyTransport \?\? createLinkKeyTransport,/);
    expect(b).not.toMatch(/defaultRelays|linkRelaySet/);
  });

  it('is registered with the link-admission service, stopped at dispose, and exposed for S5', () => {
    expect(membership).toMatch(/linkAdmission\.registerHooks\(linkKeyReceive\.hooks\);/);
    expect(membership).toMatch(/await linkKeyReceive\.dispose\(\);/);
    expect(membership).toMatch(/\n\s+linkKeyReceive,\n/);
  });

  it('the active-admin gate reads the live ACTIVE admin set, never the raw admin list', () => {
    expect(body()).toMatch(/isActiveAdmin: holdsActiveAdmin,/);
    const gate = callBody(membership, /const holdsActiveAdmin = \(id: string\) => \{/);
    expect(gate).toMatch(/live\.get\(id\)\?\.activeAdmins\(\)/);
    expect(gate).not.toMatch(/\.admins\b/);
  });
});
