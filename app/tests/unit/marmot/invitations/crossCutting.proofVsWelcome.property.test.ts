// @vitest-environment node
/**
 * S13, AC-XINV-4 (proof vs Welcome): for every generated arrival order of one Welcome and zero or more admission proofs
 * (valid and invalid per AC-JOIN-4), the requester auto-accepts iff the set holds a proof valid per AC-JOIN-2, and the
 * outcome is the same for every arrival order.
 *
 * Producers, not mocks: the valid proof is produced by the REAL approver-side `createAdmissionProofIssuer` (so an expired
 * or keyless link yields no proof exactly as in production); every proof reaches the requester through the REAL
 * `createAdmissionProofInbound` handler (which decides what is stored; this test does not mirror its checks) into the REAL
 * outbound IndexedDB record, and the REAL `createAutoAccept` consent matcher decides. Only the library invitation list is a
 * double (shared harness `autoAcceptProofHarness.ts`, also used by the S7 tests, which owns the arrival-order property
 * over the matcher alone; this one is the same property over the producers and the handler).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Rumor } from '@941design/nostr-events/event';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { createAdmissionProofInbound } from '@/src/lib/marmot/linkAdmission/admissionProofInbound';
import { createAdmissionProofIssuer } from '@/src/lib/marmot/linkAdmission/admissionProofIssuer';
import { buildAdmissionProofContent, signAdmissionProof } from '@/src/lib/marmot/linkAdmission/admissionProof';
import { DAY_MS } from '@/src/lib/marmot/inviteLinkStorage';
import {
  addAdmissionProofToOutboundJoinRequest, clearAllOutboundJoinRequests, loadOutboundJoinRequest,
} from '@/src/lib/marmot/outboundJoinRequests';
import {
  ACCOUNT, CO_ADMIN, GROUP, LINK_PRIVATE, NONCE, OTHER_ACCOUNT, THIRD, WRONG_PRIVATE,
  disposeAutoAccepts, evaluate, inv, row, seed, setup,
} from './autoAcceptProofHarness';

const KINDS = [
  'valid', 'valid-again', 'issuer-expired-link', 'issuer-keyless-link', 'wrong-key', 'wrong-nonce', 'wrong-requester',
  'other-approver', 'wrong-group', 'forged-approver-field',
] as const;
type Kind = (typeof KINDS)[number];
const VALID: ReadonlySet<Kind> = new Set<Kind>(['valid', 'valid-again']);

beforeEach(async () => { await clearAllOutboundJoinRequests(); });
afterEach(() => disposeAutoAccepts());

/** One generated case: runs the arrival order against the real producers and returns what the requester did. */
async function runCase(kinds: readonly Kind[], welcomeAt: number, evaluateEach: boolean, sabotage = false): Promise<{ accepts: number; stored: number }> {
  await clearAllOutboundJoinRequests();
  const record = row();
  await seed(record);
  const t = setup({ list: [] });
  const handler = createAdmissionProofInbound({
    ownPubkey: ACCOUNT,
    isBlockedSponsor: () => false,
    // INJECTED BUG (sabotage): the persisted write silently drops the proof.
    outbound: { load: loadOutboundJoinRequest, add: sabotage ? async () => 'stored' : addAdmissionProofToOutboundJoinRequest },
    onStored: () => t.auto.evaluate(),
  });
  let id = 0;
  const receive = async (sender: string, content: string) => {
    const rumor = { id: `p-${id++}`, pubkey: sender, kind: APP_INBOX_KINDS.admissionProof, content, created_at: 1, tags: [] } as Rumor;
    await handler(rumor, {} as never);
    await t.runJobs();
  };
  const issue = async (link: { createdAt: number; expiresAt: number; privateKey?: string }, deliver: boolean) => {
    const issuer = createAdmissionProofIssuer({
      ownPubkey: CO_ADMIN,
      links: { get: async () => ({ groupId: GROUP, ...link }) },
      deliver: async (_to, content) => { if (deliver) await receive(CO_ADMIN, content); return { status: 'delivered' }; },
      now: Date.now,
      onError: () => undefined,
    });
    await issuer.issue({ nonce: NONCE, groupId: GROUP, pubkeyHex: ACCOUNT });
  };
  const liveLink = { createdAt: Date.now() - 1000, expiresAt: Date.now() + DAY_MS, privateKey: LINK_PRIVATE };
  const forge = (over: Partial<Parameters<typeof signAdmissionProof>[0]>) =>
    buildAdmissionProofContent(signAdmissionProof({ privateKey: LINK_PRIVATE, nonce: NONCE, requester: ACCOUNT, approver: CO_ADMIN, groupId: GROUP, ...over }));

  const step = async (kind: Kind): Promise<void> => {
    switch (kind) {
      case 'valid': case 'valid-again': return issue(liveLink, true);
      case 'issuer-expired-link': return issue({ createdAt: Date.now() - 3 * DAY_MS, expiresAt: Date.now() - DAY_MS, privateKey: LINK_PRIVATE }, true);
      case 'issuer-keyless-link': return issue({ createdAt: Date.now() - 1000, expiresAt: Date.now() + DAY_MS }, true);
      case 'wrong-key': return receive(CO_ADMIN, forge({ privateKey: WRONG_PRIVATE }));
      case 'wrong-nonce': return receive(CO_ADMIN, forge({ nonce: 'fedcba9876543210fedcba9876543210' }));
      case 'wrong-requester': return receive(CO_ADMIN, forge({ requester: OTHER_ACCOUNT }));
      case 'other-approver': return receive(THIRD, forge({ approver: THIRD })); // genuine signature, genuine sender, but not the Welcome sponsor
      case 'wrong-group': return receive(CO_ADMIN, forge({ groupId: 'ee'.repeat(32) }));
      case 'forged-approver-field': return receive(THIRD, forge({ approver: CO_ADMIN })); // names the sponsor, sent by someone else
    }
  };
  const steps: Array<() => Promise<void>> = kinds.map((k) => () => step(k));
  steps.splice(Math.min(welcomeAt, steps.length), 0, async () => { t.addInvitation(inv('i1', CO_ADMIN)); await evaluate(t); });
  for (const s of steps) { await s(); if (evaluateEach) await evaluate(t); }
  await evaluate(t);
  const stored = (await loadOutboundJoinRequest(ACCOUNT, NONCE))?.admissionProofs?.length ?? 0;
  expect(t.errors).toEqual([]);
  return { accepts: t.accepts.length, stored };
}

const caseArb = fc.tuple(fc.array(fc.constantFrom(...KINDS), { maxLength: 5 }), fc.nat({ max: 5 }), fc.boolean());
const verdict = (kinds: readonly Kind[]) => (kinds.some((k) => VALID.has(k)) ? 1 : 0);

describe('AC-XINV-4: the Welcome is auto-accepted iff a valid proof is in the set, in every arrival order', () => {
  it('property over the real issuer, inbound handler and consent matcher', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, async ([kinds, welcomeAt, each]) => {
        const got = await runCase(kinds, welcomeAt, each);
        expect(got.accepts).toBe(verdict(kinds));
      }),
      { numRuns: 80, seed: 0x5131, endOnFailure: true },
    );
  }, 60_000);

  it('the outcome does not depend on the order: every permutation of a fixed mixed set agrees', async () => {
    const set: Kind[] = ['wrong-key', 'valid', 'other-approver', 'wrong-group'];
    const perms = (xs: Kind[]): Kind[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
    for (const p of perms(set)) for (const at of [0, 2, 4]) expect((await runCase(p, at, false)).accepts).toBe(1);
    for (const p of perms(['wrong-key', 'other-approver', 'wrong-group', 'issuer-expired-link'])) for (const at of [0, 2, 4]) expect((await runCase(p, at, true)).accepts).toBe(0);
  }, 60_000);

  it('fails on a deliberate violation: a handler whose write silently drops the proof is caught by the property', async () => {
    const result = await fc.check(
      fc.asyncProperty(caseArb, async ([kinds, welcomeAt, each]) => {
        const got = await runCase(kinds, welcomeAt, each, true);
        expect(got.accepts).toBe(verdict(kinds));
      }),
      { numRuns: 40, seed: 0x5131 },
    );
    expect(result.failed).toBe(true);
  }, 60_000);
});

/**
 * AC-ADM-9 at the requester, in every arrival order: two approving admins (CO_ADMIN, THIRD) each issue a proof (real issuer ->
 * real inbound handler) and each sends a Welcome; the group is "held" (and the REAL joined-via-request marker exists) only once
 * the first Welcome joined. All 24 orders of {proof1, proof2, Welcome1, Welcome2} x every subset of delivered proofs: with at
 * least one valid proof the requester ends with BOTH Welcomes decided (the second through the competing-Welcome path), with none
 * it accepts nothing. The shape of the cross-admin race, without MLS: Welcome order at R and proof-before/after are the dimensions.
 */
describe('AC-ADM-9 requester side: Welcome order x proof timing x which proofs arrive', () => {
  const perms = <T,>(xs: T[]): T[][] => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  type Step = 'proof1' | 'proof2' | 'welcome1' | 'welcome2';

  async function runRace(order: Step[], delivered: ReadonlySet<'proof1' | 'proof2'>, sabotage = false): Promise<number> {
    await clearAllOutboundJoinRequests();
    await seed(row());
    let tRef: ReturnType<typeof setup> | undefined;
    const heldAdmins = { get [GROUP]() { return tRef && tRef.accepts.length > 0 ? [CO_ADMIN, THIRD] : undefined; } } as Record<string, string[]>;
    const t = (tRef = setup({ list: [], heldAdmins, ...(sabotage ? {} : { realMarkers: true }) }));
    const handler = createAdmissionProofInbound({ ownPubkey: ACCOUNT, isBlockedSponsor: () => false, outbound: { load: loadOutboundJoinRequest, add: addAdmissionProofToOutboundJoinRequest }, onStored: () => t.auto.evaluate() });
    let id = 0;
    const issue = async (approver: string) => {
      const issuer = createAdmissionProofIssuer({
        ownPubkey: approver, links: { get: async () => ({ groupId: GROUP, createdAt: Date.now() - 1000, expiresAt: Date.now() + DAY_MS, privateKey: LINK_PRIVATE }) },
        deliver: async (_to, content) => { await handler({ id: `p-${id++}`, pubkey: approver, kind: APP_INBOX_KINDS.admissionProof, content, created_at: 1, tags: [] } as Rumor, {} as never); await t.runJobs(); return { status: 'delivered' }; },
        now: Date.now, onError: () => undefined,
      });
      await issuer.issue({ nonce: NONCE, groupId: GROUP, pubkeyHex: ACCOUNT });
    };
    for (const step of order) {
      if (step === 'proof1' && delivered.has('proof1')) await issue(CO_ADMIN);
      else if (step === 'proof2' && delivered.has('proof2')) await issue(THIRD);
      else if (step === 'welcome1') { t.addInvitation(inv('w1', CO_ADMIN, { receivedAt: Date.now() })); await evaluate(t); }
      else if (step === 'welcome2') { t.addInvitation(inv('w2', THIRD, { receivedAt: Date.now() })); await evaluate(t); }
    }
    await evaluate(t);
    await evaluate(t);
    expect(t.errors).toEqual([]);
    return t.accepts.length;
  }

  const subsets: Array<ReadonlySet<'proof1' | 'proof2'>> = [new Set(['proof1', 'proof2']), new Set(['proof1']), new Set(['proof2']), new Set()];

  it('every order and proof subset: both Welcomes decided when any valid proof exists, none otherwise', async () => {
    for (const order of perms<Step>(['proof1', 'proof2', 'welcome1', 'welcome2'])) {
      for (const delivered of subsets) expect(await runRace(order, delivered), `${order.join(',')} / ${[...delivered].join('+') || 'no proof'}`).toBe(delivered.size > 0 ? 2 : 0);
    }
  }, 60_000);

  it('fails on a deliberate violation: without the persisted marker the second Welcome of the race is never decided', async () => {
    let failed = false;
    for (const order of perms<Step>(['proof1', 'proof2', 'welcome1', 'welcome2'])) {
      if ((await runRace(order, subsets[1], true)) !== 2) failed = true;
    }
    expect(failed).toBe(true);
  }, 60_000);
});
