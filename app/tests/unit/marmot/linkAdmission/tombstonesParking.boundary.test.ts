/**
 * Boundary rules of module `tombstones-parking` (architecture.md Module Map, D-S8, D-S1V). Source scans, by necessity:
 * these are import and logging rules that no behavioural test can observe. Comments are stripped before matching.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../src/lib/marmot/linkAdmission');
const FILES = ['tombstoneStore.ts', 'tombstoneIdbPort.ts', 'parkingStore.ts', 'parkingIdbPort.ts', 'admissionStateWipe.ts'] as const;

function source(file: string): string {
  return readFileSync(path.join(dir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const importsOf = (file: string) => [...source(file).matchAll(/import\s+(type\s+)?([^;]*?)\s+from\s+'([^']+)'/g)].map((m) => ({ typeOnly: Boolean(m[1]), what: m[2], from: m[3] }));

describe('tombstones-parking boundaries', () => {
  it('reaches the link store only through the exported stub functions (D-S8): no store handle, no generic read or write', () => {
    const fromLinks = importsOf('tombstoneStore.ts').filter((i) => /inviteLinkStorage$/.test(i.from));
    expect(fromLinks).toHaveLength(1);
    const names = fromLinks[0].what.replace(/[{}]/g, '').split(',').map((n) => n.trim().replace(/^type\s+/, '')).filter(Boolean).sort();
    expect(names).toEqual(['DAY_MS', 'EXPIRED_STUB_RETENTION_MS', 'ExpiredStubRef', 'listExpiredStubs', 'pruneExpiredStubs', 'removeExpiredStub']);
    for (const file of FILES) expect(source(file), file).not.toMatch(/few-invite-links|createInviteLinkStore/);
  });

  it('imports the admin channel for its types only', () => {
    for (const file of FILES) {
      for (const imp of importsOf(file).filter((i) => /adminChannel$/.test(i.from))) expect(imp.typeOnly, `${file}: ${imp.what}`).toBe(true);
    }
  });

  it('imports no other epic module (no inbound handler, receive path, join-request core or UI)', () => {
    for (const file of FILES) {
      for (const imp of importsOf(file)) {
        expect(imp.from, `${file}`).toMatch(/^(idb-keyval|\.\/(adminChannel|tombstoneIdbPort|tombstoneStore|parkingIdbPort|parkingStore|linkKeySeenIdbPort)|\.\.\/inviteLinkStorage|\.\.\/outboundJoinRequests)$/); // the wipe fan-out also drops the joined-via-request markers
      }
    }
  });

  it('never logs (parked payloads can hold a link private key, D-S1V)', () => {
    for (const file of FILES) expect(source(file), file).not.toMatch(/\bconsole\s*\./);
  });

  it('never uses idb-keyval update() (banned: it can hang)', () => {
    for (const file of FILES) expect(source(file), file).not.toMatch(/\bupdate\s*\(/);
  });
});
