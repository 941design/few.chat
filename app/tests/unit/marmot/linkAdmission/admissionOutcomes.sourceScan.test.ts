// @vitest-environment node
/** S4 boundary scan (architecture boundary rules, D-S1V): the outcome modules send only through the injected channel, log nothing, never name a link key. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = path.resolve(__dirname, '../../../../src/lib/marmot/linkAdmission');
const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('session wiring of the restorable-or-settled rule (AC-ADM-3, AC-ADM-11)', () => {
  const code = strip(readFileSync(path.join(dir, '../groupSessionMembership.ts'), 'utf8'));
  const context = strip(readFileSync(path.resolve(dir, '../../../context/MarmotContext.tsx'), 'utf8'));
  it('hands the acceptance core the restorable predicate, registers the prune hook, seeds the uncounted rows and holds the approver\'s row', () => {
    expect(code).toMatch(/isRestorable:\s*\(groupId, nonce, requester\)\s*=>\s*outcomes\.isRestorable\(/);
    expect(code).toMatch(/onPrune:\s*\(\)\s*=>\s*outcomes\.pruneSettled\(\)/);
    expect(code).toMatch(/outcomes\.seedUncounted\(\)/);
    expect(code).toMatch(/holdForAdd:\s*\(request\)\s*=>\s*outcomes\.holdForAdd\(request\)/);
  });
  it('re-arms the approver\'s confirmation on a lost own change and on a branch switch', () => {
    expect(code).toMatch(/notification\.type === 'own-change-lost'\)\s*outcomes\.onAddAtRisk\(id\)/);
    expect(code).toMatch(/onGroupBranchSwitched\(event: \{ groupId: string \}\)[\s\S]*?outcomes\.onAddAtRisk\(event\.groupId\)/);
    expect(context).toMatch(/groupBranchSwitched:[\s\S]*?membership\(\)\.onGroupBranchSwitched\(event\)/);
  });
});

describe('session wiring of the approver\'s outcome ports (AC-ADM-3)', () => {
  const code = strip(readFileSync(path.join(dir, '../groupSessionMembership.ts'), 'utf8'));
  // The three ports sit in ONE createJoinRequestApproval call, each forwarding to the production `outcomes.*` (not a no-op).
  const call = code.match(/createJoinRequestApproval\(\{[\s\S]*?onApproved:/)?.[0] ?? '';
  it('createJoinRequestApproval receives recordApproval, holdForAdd and announceApproved, each delegating to outcomes', () => {
    expect(call).not.toBe('');
    expect(call).toMatch(/recordApproval:\s*\(request\)\s*=>\s*outcomes\.recordApproval\(request\)/);
    expect(call).toMatch(/holdForAdd:\s*\(request\)\s*=>\s*outcomes\.holdForAdd\(request\)/);
    expect(call).toMatch(/announceApproved:\s*\(request\)\s*=>\s*outcomes\.announceApproved\(request\)/);
    expect(call).toMatch(/consumeRequest:[^\n]*outcomes\.consumeRequest\(request\)/);
  });
  it('the session\'s approveJoinRequest hands the request straight to the approval (no maker-only or other pre-filter)', () => {
    expect(code).toMatch(/async approveJoinRequest\(request: PendingJoinRequest\)\s*\{\s*await refuseDeprecated\(request\.groupId\);\s*return approval\.approve\(request\);\s*\}/);
  });
});

describe.each(['admissionOutcomes.ts', 'linkExpiry.ts'])('%s', (file) => {
  const code = strip(readFileSync(path.join(dir, file), 'utf8'));
  it('imports no gift-wrap / inbox send helper and calls no console', () => {
    expect(code).not.toMatch(/sendInboxRumor|giftWrap|wrapEvent|nip59/i);
    expect(code).not.toMatch(/console\./);
  });
  it('names no link private key and uses no idb-keyval update()', () => {
    expect(code).not.toMatch(/privateKey|nsec|secret/i);
    expect(code).not.toMatch(/idb-keyval|\bupdate\(/);
  });
});
