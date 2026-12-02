// @vitest-environment node
/**
 * S7 structural guarantees (D-S1V, VQ-S7-001/002/003/006): where the link private key may appear, that the proof path is
 * wired for real (no placeholder, no vacuous branch), and that the proof is never logged. Comments are stripped before
 * matching, so prose naming a symbol never trips a scan. Each scan also proves it can see its target (non-vacuous).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../../../../src');
const MARMOT = join(SRC, 'lib/marmot');
const read = (rel: string) => readFileSync(join(MARMOT, rel), 'utf8');
const stripComments = (source: string) => source
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
const code = (rel: string) => stripComments(read(rel));

const PROOF = 'linkAdmission/admissionProof.ts';
const ISSUER = 'linkAdmission/admissionProofIssuer.ts';
const INBOUND = 'linkAdmission/admissionProofInbound.ts';
const SENDER = 'admissionProofSender.ts';
const AUTO = 'invitations/autoAccept.ts';
const OUTBOUND = 'outboundJoinRequests.ts';
const SESSION = 'groupSessionMembership.ts';

describe('D-S1V: the requester side holds only the link PUBLIC key', () => {
  it.each([INBOUND, AUTO, OUTBOUND, SENDER])('%s never names a private key', (rel) => {
    expect(code(rel)).not.toMatch(/\bprivateKey\b|\bnsec\b|nsecEncode|secretKey|\bsecret\b/i);
  });

  it('the proof value and the outbound record have no private-key field', () => {
    const proof = /export interface AdmissionProof \{([\s\S]*?)\n\}/.exec(stripComments(read(PROOF)));
    expect(proof?.[1].match(/^ {2}(\w+)\??:/gm)?.map((l) => l.trim().replace(/\??:$/, ''))).toEqual(['nonce', 'requester', 'approver', 'groupId', 'sig']);
    const record = /export interface OutboundJoinRequestRecord \{([\s\S]*?)\n\}/.exec(stripComments(read(OUTBOUND)));
    expect(record).not.toBeNull();
    expect(record![1]).not.toMatch(/privateKey|secret/i);
    expect(record![1]).toMatch(/linkPubkey\?: string/);
  });

  it('the private key is an argument of the signing call only: admissionProof.ts reads it nowhere but signAdmissionProof', () => {
    const src = code(PROOF);
    const uses = [...src.matchAll(/\bprivateKey\b/g)].length;
    expect(uses).toBeGreaterThan(0); // the scan sees the signer
    const [signer] = /export function signAdmissionProof\([\s\S]*?\n\}\n/.exec(src) ?? [''];
    expect([...signer.matchAll(/\bprivateKey\b/g)].length).toBe(uses);
  });

  it('the issuer reads the key off the link record and passes it to nothing but signAdmissionProof', () => {
    const src = code(ISSUER);
    const uses = src.match(/\bprivateKey\b/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const line of src.split('\n').filter((l) => /\bprivateKey\b/.test(l))) {
      expect(line).toMatch(/link\.privateKey|'privateKey'/);
    }
    expect(src).not.toMatch(/console\.\w+\([^)]*(link|privateKey|content|proof)/);
  });
});

describe('the proof carriage', () => {
  it('only the sender calls sendInboxRumor for the proof kind, and it addresses the kind registry entry', () => {
    const src = code(SENDER);
    expect(src).toMatch(/inbox\.sendInboxRumor\(\{ to: recipient, rumor \}\)/);
    expect(src).toMatch(/APP_INBOX_KINDS\.admissionProof/);
    for (const rel of [PROOF, ISSUER, INBOUND, AUTO, OUTBOUND]) expect(code(rel), rel).not.toMatch(/sendInboxRumor|giftWrap|wrapEvent|sealAndWrap/);
  });

  it('the proof module is pure: it imports only nostr-tools and the kind registry inputs', () => {
    const imports = [...stripComments(read(PROOF)).matchAll(/from\s*'([^']+)'/g)].map((m) => m[1]).sort();
    expect(imports).toEqual(['../kindRegistryInputs', 'nostr-tools/pure', 'nostr-tools/utils']);
  });

  it('nothing in the proof modules logs a proof, its content, a signature or a rumor', () => {
    for (const rel of [PROOF, ISSUER, INBOUND, SENDER]) {
      for (const m of code(rel).matchAll(/console\.\w+\(([^)]*)\)/g)) {
        // string literals are labels, not data
        expect(m[1].replace(/'[^']*'|"[^"]*"|`[^`]*`/g, ''), `${rel}: ${m[0]}`).not.toMatch(/proof|content|sig\b|rumor|privateKey|record/i);
      }
    }
  });
});

describe('the consent matcher is real: no vacuous path', () => {
  it('auto-accept consents to a non-admin= sponsor only through hasValidAdmissionProof, and keeps the admin= equality', () => {
    const [matcher] = /function consentMatcher\([\s\S]*?\n  \}\n/.exec(code(AUTO)) ?? [''];
    expect(matcher).toMatch(/hasValidAdmissionProof\(record, welcome, accountPubkey\)/);
    expect(matcher).toMatch(/lower\(record\.adminPubkeyHex\) === sponsor/);
    // sync: the matcher runs inside an IDB transaction, so it must not await
    expect(matcher).not.toMatch(/\bawait\b|\basync\b|\.then\(/);
    // every other consent condition is still there
    for (const condition of [/name\.length > 0/, /record\.accountPubkey === accountPubkey/, /invitation\.receivedAt >= record\.sentAt/, /!isOutboundJoinRequestExpired\(record, checkedAt\)/, /sanitizeContextName\(record\.groupName\) === name/]) {
      expect(matcher).toMatch(condition);
    }
  });

  it('createAutoAccept requires the linked-records loader (the proof path cannot be injected away)', () => {
    expect(code(AUTO)).toMatch(/requireFn\(deps\.outbound\?\.loadUnexpiredLinked, 'outbound\.loadUnexpiredLinked'\)/);
  });

  it('a sponsor that is not admin= and has no proof cannot reach the claim: the candidate list is a superset the matcher filters', () => {
    const src = code(AUTO);
    expect(src).toMatch(/loadUnexpiredLinked\(accountPubkey\)/);
    expect(src).toMatch(/const eligible = candidates\.filter\(\(record\) => match\(record, checkedAt\)\)/);
  });
});

describe('persist before match, and the session composition is the real one', () => {
  it('the inbound handler awaits the persisted write before it triggers the correlation', () => {
    const src = code(INBOUND);
    const add = src.indexOf('await deps.outbound.add(');
    const stored = src.indexOf('deps.onStored()');
    expect(add).toBeGreaterThan(-1);
    expect(stored).toBeGreaterThan(add);
  });

  it('the inbound handler verifies against the record\'s link public key before it writes', () => {
    const src = code(INBOUND);
    expect(src.indexOf('verifyAdmissionProof(proof, record.linkPubkey)')).toBeGreaterThan(-1);
    expect(src.indexOf('verifyAdmissionProof(proof, record.linkPubkey)')).toBeLessThan(src.indexOf('await deps.outbound.add('));
  });

  it('the session registers the real handler, re-runs auto-accept on a stored proof, writes through the lease guard, and issues from the approval', () => {
    const src = code(SESSION);
    expect(src).toMatch(/admissionProof: admissionProofInbound,/);
    const [inbound] = /createAdmissionProofInbound\(\{[\s\S]*?\n  \}\);/.exec(src) ?? [''];
    expect(inbound).toMatch(/onStored: \(\) => autoAccept\.evaluate\(\)/);
    expect(inbound).toMatch(/add: guarded\(addAdmissionProofToOutboundJoinRequest\)/);
    expect(inbound).toMatch(/isBlockedSponsor: \(sponsor\) => denyLayer\.isBlocked\(sponsor\)/);
    expect(src).toMatch(/issueProof: async \(request\) => \{ await proofIssuer\.issue\(request\); \}/);
    expect(src).toMatch(/loadUnexpiredLinked: loadUnexpiredLinkedOutboundJoinRequests/);
    const [issuer] = /createAdmissionProofIssuer\(\{[\s\S]*?\n  \}\);/.exec(src) ?? [''];
    expect(issuer).toMatch(/links: \{ get: sessionLinks\.get \}/);
  });
});
