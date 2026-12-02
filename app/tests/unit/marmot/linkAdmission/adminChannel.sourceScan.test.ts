/**
 * AC-CHAN-2 (first clause): admission code depends only on the `AdminChannel` interface. This scan fails when any
 * admission module other than the v1 transport touches `sendInboxRumor` or a gift-wrap helper, or when anything other
 * than a composition root imports the v1 transport itself. Comments are stripped before matching, so prose that names
 * a symbol never trips it, and the scanner is itself tested against violating sources so it cannot pass vacuously.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const MARMOT = join(__dirname, '../../../../src/lib/marmot');
const ADMISSION_DIR = join(MARMOT, 'linkAdmission');
const TRANSPORT = 'linkAdmission/adminChannelTransportV1.ts';
/** Admission modules that live outside `linkAdmission/` (architecture.md Module Map). The requester-side `joinRequestSender.ts` is a client of the library inbox by design and is not an admission module. */
const OUTSIDE_ADMISSION = ['inviteLinkStorage.ts', 'joinRequestHandler.ts', 'joinRequestApproval.ts', 'outboundJoinRequests.ts', 'invitations/autoAccept.ts'];
/** The only files that may construct the v1 transport (the per-account composition roots). */
const TRANSPORT_COMPOSITION_ROOTS = ['linkAdmission/linkAdmissionService.ts', 'groupSessionMembership.ts'];

const FORBIDDEN: Array<[string, RegExp]> = [
  ['sendInboxRumor', /\bsendInboxRumor\b/],
  // Send/construct side only. A receive-side module (subscribe to / unwrap kind 1059) may use `unwrapAndOpen`,
  // `unwrapEvent` and filter names freely, so those are deliberately NOT matched.
  ['gift-wrap helper', /\b(?:sealAndWrap|createWrap|wrapEvent|wrapManyEvents|create\w*GiftWrap\w*|createGiftWrap\w*)\b/],
  // An import of the gift-wrap module's wrap/create functions (the unwrap-only import stays allowed).
  ['nip59 module', /import\s*(?:type\s*)?\{[^}]*\b(?:wrap\w*|create\w*)\b[^}]*\}\s*from\s*['"][^'"]*nip59['"]/],
  // A specifier-level import of `wrap` or `seal` from any gift-wrap module (`unwrap`, `unseal`, `safeUnwrap` stay allowed:
  // the word boundary does not match inside them).
  ['gift-wrap module', /import\s*(?:type\s*)?\{[^}]*\b(?:wrap|seal)\b[^}]*\}\s*from\s*['"][^'"]*gift-wrap['"]/],
  // The app's own wrap-and-publish helpers: calling one is a send outside the admin channel.
  ['app wrap-and-publish helper', /\b(?:publishDirectMessage|publishPrebuiltRumor|publishDirectReaction)\b/],
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
}

function forbiddenSymbols(source: string): string[] {
  const code = stripComments(source);
  return FORBIDDEN.filter(([, re]) => re.test(code)).map(([name]) => name);
}

/** One import/export-from statement: its specifier and whether every binding is type-only. */
interface ImportStatement { specifier: string; typeOnly: boolean }

function importStatements(source: string): ImportStatement[] {
  const code = stripComments(source);
  const found: ImportStatement[] = [];
  for (const m of code.matchAll(/\b(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]/g)) {
    const clause = m[3];
    const inline = /^\{[\s\S]*\}$/.test(clause.trim()) && clause.replace(/[{}]/g, '').split(',').map((x) => x.trim()).filter(Boolean).every((x) => /^type\s/.test(x));
    found.push({ specifier: m[4], typeOnly: Boolean(m[2]) || inline });
  }
  for (const m of code.matchAll(/\bimport\s*['"]([^'"]+)['"]/g)) found.push({ specifier: m[1], typeOnly: false });
  for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) found.push({ specifier: m[1], typeOnly: false });
  return found;
}

const isAppModule = (specifier: string) => specifier.startsWith('@/') || specifier.startsWith('.');

/** Runtime (non-type) imports of another app module, plus ANY import (even type-only) of link storage. */
function adminChannelPurityViolations(source: string): string[] {
  return importStatements(source).flatMap(({ specifier, typeOnly }) => {
    const out: string[] = [];
    if (/inviteLinkStorage/.test(specifier)) out.push(`import of link storage: ${specifier}`);
    else if (isAppModule(specifier) && !typeOnly) out.push(`runtime import of app module: ${specifier}`);
    return out;
  });
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
}

const rel = (file: string) => relative(MARMOT, file).split('\\').join('/');
const admissionFiles = [...walk(ADMISSION_DIR), ...OUTSIDE_ADMISSION.map((f) => join(MARMOT, f))];
const nonTransport = admissionFiles.filter((f) => rel(f) !== TRANSPORT);

describe('scanner (teeth)', () => {
  it.each([
    ["import { sendInboxRumor } from '../x';", ['sendInboxRumor']],
    ['await client.extensions.sendInboxRumor({ to, rumor });', ['sendInboxRumor']],
    ["import type { Pick } from 'y'; type T = Pick<E, 'sendInboxRumor'>;", ['sendInboxRumor']],
    ["import { sealAndWrap } from '@/src/lib/directMessages';", ['gift-wrap helper']],
    ['const wrap = createGiftWrapEvent(rumor);', ['gift-wrap helper']],
    ["import { wrapEvent } from 'nostr-tools/nip59';", ['gift-wrap helper', 'nip59 module']],
    ["import { createWrap as mk } from 'nostr-tools/nip59';", ['gift-wrap helper', 'nip59 module']],
    ["import { wrap } from '@941design/nostr-events/gift-wrap';", ['gift-wrap module']],
    ["import { unwrap, seal as s } from '@941design/marmot/gift-wrap';", ['gift-wrap module']],
    ["import {\n  unwrap,\n  wrap,\n} from '../gift-wrap';", ['gift-wrap module']],
    ["await publishDirectMessage(ndk, to, text);", ['app wrap-and-publish helper']],
    ["import { publishPrebuiltRumor } from '@/src/lib/directMessages';", ['app wrap-and-publish helper']],
    ["publishDirectReaction(ndk, to, emoji);", ['app wrap-and-publish helper']],
  ])('flags %s', (source, expected) => {
    expect(forbiddenSymbols(source)).toEqual(expected);
  });

  it('lets a receive-only module pass: unwrap helpers, kind-1059 filters and unwrap-only nip59 imports are not flagged', () => {
    const source = [
      "import { unwrapAndOpen } from '@/src/lib/directMessages';",
      "import { unwrapEvent } from 'nostr-tools/nip59';",
      "import { unwrap, unseal, safeUnwrap } from '@941design/nostr-events/gift-wrap';",
      'const filter = { kinds: [1059], "#p": [linkPubkey] };',
      'const giftWrapFilter = filter;',
      'const opened = await unwrapAndOpen(wrap, linkPrivateKey);',
    ].join('\n');
    expect(forbiddenSymbols(source)).toEqual([]);
  });

  it('ignores the symbols in line and block comments and in wss:// URLs', () => {
    const source = [
      '// sendInboxRumor is only mentioned here',
      '/* sealAndWrap too,',
      '   and createGiftWrap */',
      "const relay = 'wss://relay.example'; // trailing sendInboxRumor",
    ].join('\n');
    expect(forbiddenSymbols(source)).toEqual([]);
  });
});

describe('scanner (teeth): admin-channel purity', () => {
  it.each([
    ["import { isExpired } from '@/src/lib/marmot/inviteLinkStorage';", ['import of link storage: @/src/lib/marmot/inviteLinkStorage']],
    ["import type { InviteLink } from '../inviteLinkStorage';", ['import of link storage: ../inviteLinkStorage']],
    ["import { type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';", ['import of link storage: @/src/lib/marmot/inviteLinkStorage']],
    ["import { helper } from './other';", ['runtime import of app module: ./other']],
    ["import { a, type B } from '@/src/lib/x';", ['runtime import of app module: @/src/lib/x']],
    ["import './sideEffect';", ['runtime import of app module: ./sideEffect']],
    ["export { thing } from '../thing';", ['runtime import of app module: ../thing']],
    ["const m = await import('@/src/lib/x');", ['runtime import of app module: @/src/lib/x']],
    ["import {\n  a,\n  b,\n} from '@/src/lib/y';", ['runtime import of app module: @/src/lib/y']],
  ])('purity check flags %s', (source, expected) => {
    expect(adminChannelPurityViolations(source)).toEqual(expected);
  });

  it('purity check allows type-only app imports, package imports and symbols named only in comments', () => {
    const source = [
      "import type { Rumor } from '@941design/nostr-events/event';",
      "import type { X } from '@/src/lib/x';",
      "import { type Y, type Z } from '@/src/lib/y';",
      "import { getEventHash } from 'nostr-tools/pure';",
      "// import { isExpired } from '@/src/lib/marmot/inviteLinkStorage';",
      "/* import { q } from './q'; */",
    ].join('\n');
    expect(adminChannelPurityViolations(source)).toEqual([]);
  });
});

describe('AC-CHAN-2: admission code depends only on the AdminChannel interface', () => {
  it('scans a non-empty set that includes the interface and excludes the transport', () => {
    const names = nonTransport.map(rel);
    expect(names).toContain('linkAdmission/adminChannel.ts');
    expect(names).not.toContain(TRANSPORT);
  });

  it('every declared outside-admission module exists, so none is silently skipped by the scan', () => {
    expect(OUTSIDE_ADMISSION.filter((f) => !existsSync(join(MARMOT, f)))).toEqual([]);
    expect(nonTransport.map(rel)).toEqual(expect.arrayContaining(OUTSIDE_ADMISSION));
  });

  it('the v1 transport is the one module that uses sendInboxRumor (the scan matches real code)', () => {
    expect(forbiddenSymbols(readFileSync(join(MARMOT, TRANSPORT), 'utf8'))).toContain('sendInboxRumor');
  });

  it('no admission module other than the v1 transport references sendInboxRumor or a gift-wrap helper', () => {
    const violations = nonTransport.flatMap((f) => forbiddenSymbols(readFileSync(f, 'utf8')).map((s) => `${rel(f)}: ${s}`));
    expect(violations).toEqual([]);
  });

  it('only a composition root imports the v1 transport', () => {
    const importers = admissionFiles
      .filter((f) => rel(f) !== TRANSPORT && /adminChannelTransportV1/.test(stripComments(readFileSync(f, 'utf8'))))
      .map(rel);
    expect(importers.filter((f) => !TRANSPORT_COMPOSITION_ROOTS.includes(f))).toEqual([]);
  });

  it('adminChannel.ts has no runtime import of another app module and no import at all from link storage', () => {
    expect(adminChannelPurityViolations(readFileSync(join(MARMOT, 'linkAdmission/adminChannel.ts'), 'utf8'))).toEqual([]);
  });
});
