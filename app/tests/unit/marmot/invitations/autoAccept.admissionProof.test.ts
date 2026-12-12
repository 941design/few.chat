// @vitest-environment node
/**
 * S7: the proof-gated consent of auto-accept (AC-JOIN-2, AC-JOIN-3, AC-JOIN-4, seam AdmissionProof). The outbound store is
 * the REAL one (fake-indexeddb): the consent matcher runs inside the store's claim transaction, over proofs persisted in
 * the record, with real secp256k1 proofs. Only the library invitation list is a double.
 *
 * Each binding of AC-JOIN-2 is attacked on its own: with exactly one binding wrong, the Welcome must stay pending, with
 * zero accepts and the outbound record untouched. The same Welcome with every binding right must join exactly once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import type { InvitationOutcome, PendingInvitation } from '@941design/marmot';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import {
  addAdmissionProofToOutboundJoinRequest,
  claimOutboundJoinRequest,
  clearAllOutboundJoinRequests,
  loadBoundOutboundJoinRequests,
  loadOutboundJoinRequest,
  OUTBOUND_JOIN_REQUEST_TTL_MS,
  releaseOutboundJoinRequestClaim,
} from '@/src/lib/marmot/outboundJoinRequests';
import { createAutoAccept } from '@/src/lib/marmot/invitations/autoAccept';
import { noPurge } from './noPurge';
import { verifyAdmissionProof, type AdmissionProof } from '@/src/lib/marmot/linkAdmission/admissionProof';
import {
  ACCOUNT, ADMIN, CO_ADMIN, GROUP, LINK_PRIVATE, LINK_PUBLIC, NONCE, OTHER_ACCOUNT, THIRD, WRONG_PRIVATE,
  SENT_AT, disposeAutoAccepts, evaluate, inv, proof, row, seed, setup,
} from './autoAcceptProofHarness';

beforeEach(async () => {
  await clearAllOutboundJoinRequests();
});
afterEach(() => {
  disposeAutoAccepts();
  vi.useRealTimers();
});

describe('AC-JOIN-2: a Welcome from a sponsor other than admin= is accepted iff a valid proof binds it', () => {
  it('every binding right: accepted exactly once, the record claimed and consumed', async () => {
    await seed({ ...row(), admissionProofs: [proof()] });
    const t = setup({ list: [inv('i1', CO_ADMIN)] });
    await evaluate(t);
    expect(t.accepts).toEqual(['i1']);
    expect(await loadOutboundJoinRequest(ACCOUNT, NONCE)).toBeUndefined(); // consumed after the join
    expect(t.errors).toEqual([]);
  });

  it('upper-case sponsor and group id in the Welcome still match (comparison is case-insensitive)', async () => {
    await seed({ ...row(), admissionProofs: [proof()] });
    const t = setup({ list: [inv('i1', CO_ADMIN.toUpperCase(), { groupId: GROUP.toUpperCase() })], names: { [GROUP.toUpperCase()]: 'Club' } });
    await evaluate(t);
    expect(t.accepts).toEqual(['i1']);
  });

  it.each<[string, () => Promise<void>, Partial<PendingInvitation> & { sponsor?: string }]>([
    ['signature by a key other than the record\'s link key', () => seed({ ...row(), admissionProofs: [proof({ privateKey: WRONG_PRIVATE })] }), {}],
    ['the record\'s link key is not the signer\'s (record names another link)', () => seed({ ...row({ linkPubkey: getPublicKey(generateSecretKey()) }), admissionProofs: [proof()] }), {}],
    ['proof names another nonce (a proof for a different request)', () => seed({ ...row(), admissionProofs: [proof({ nonce: 'fedcba9876543210fedcba9876543210' })] }), {}],
    ['proof names another requester', () => seed({ ...row(), admissionProofs: [proof({ requester: OTHER_ACCOUNT })] }), {}],
    ['proof names another approver than the Welcome sponsor', () => seed({ ...row(), admissionProofs: [proof({ approver: THIRD })] }), {}],
    ['proof names another group than the Welcome', () => seed({ ...row(), admissionProofs: [proof({ groupId: 'ee'.repeat(32) })] }), {}],
    ['a tampered signature', () => seed({ ...row(), admissionProofs: [{ ...proof(), sig: 'ab'.repeat(64) }] }), {}],
    ['no proof at all', () => seed(row()), {}],
    ['an empty proof list', () => seed({ ...row(), admissionProofs: [] }), {}],
    ['stored garbage instead of proofs', () => seed({ ...row(), admissionProofs: ['x', 5, null, {}, [] ] }), {}],
    ['an admin= send (no link key) even with a proof-shaped value', () => seed({ ...row({ linkPubkey: undefined }), admissionProofs: [proof()] }), {}],
  ])('one binding wrong: %s -> stays pending, zero accepts, record untouched', async (_name, arrange) => {
    await arrange();
    const t = setup({ list: [inv('i1', CO_ADMIN)] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
    expect((await t.invitations.pending()).map((i) => i.id)).toEqual(['i1']);
    expect(await loadBoundOutboundJoinRequests(ACCOUNT)).toEqual([]);
    expect(await loadOutboundJoinRequest(ACCOUNT, NONCE)).toBeDefined();
    expect(t.errors).toEqual([]);
  });

  it('a Welcome from a third sponsor does not borrow the proof of the co-admin', async () => {
    await seed({ ...row(), admissionProofs: [proof()] });
    const t = setup({ list: [inv('i1', THIRD)] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });

  it('a Welcome for another group does not borrow the proof', async () => {
    await seed({ ...row(), admissionProofs: [proof()] });
    const other = 'ee'.repeat(32);
    const t = setup({ list: [inv('i1', CO_ADMIN, { groupId: other })], names: { [other]: 'Club' } });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });
});

describe('every other consent condition still holds with a valid proof', () => {
  const withProof = () => seed({ ...row(), admissionProofs: [proof()] });

  it('unknown group name (no invite context yet): stays pending', async () => {
    await withProof();
    const t = setup({ list: [inv('i1', CO_ADMIN)], names: { [GROUP]: '' } });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });

  it('group name differs from the one the request named: stays pending', async () => {
    await withProof();
    const t = setup({ list: [inv('i1', CO_ADMIN)], names: { [GROUP]: 'Other name' } });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });

  it('Welcome received before the request was sent: stays pending', async () => {
    await withProof();
    const t = setup({ list: [inv('i1', CO_ADMIN, { receivedAt: SENT_AT - 1 })] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });

  it('request past its lifetime: stays pending', async () => {
    await seed({ ...row({ sentAt: Date.now() - OUTBOUND_JOIN_REQUEST_TTL_MS - 1000 }), admissionProofs: [proof()] });
    const t = setup({ list: [inv('i1', CO_ADMIN, { receivedAt: Date.now() })] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });

  it('request of another account: stays pending', async () => {
    await seed({ ...row({ accountPubkey: OTHER_ACCOUNT }), admissionProofs: [proof({ requester: OTHER_ACCOUNT })] });
    const t = setup({ list: [inv('i1', CO_ADMIN)] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });

  it('blocked sponsor: never accepted', async () => {
    await withProof();
    const t = setup({ list: [inv('i1', CO_ADMIN)], blocked: [CO_ADMIN] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
  });
});

describe('AC-JOIN-4: a Welcome sponsored by admin= keeps today\'s behaviour with or without a proof', () => {
  it.each([
    ['no proof', undefined],
    ['a valid proof for someone else', [proof({ approver: THIRD })]],
    ['a garbage proof list', ['junk', null]],
  ])('%s: accepted (the proof plays no part)', async (_name, proofs) => {
    await seed({ ...row(), ...(proofs ? { admissionProofs: proofs } : {}) });
    const t = setup({ list: [inv('i1', ADMIN)] });
    await evaluate(t);
    expect(t.accepts).toEqual(['i1']);
  });

  it('a legacy admin= record with no link key is accepted exactly as before', async () => {
    await seed(row({ linkPubkey: undefined }));
    const t = setup({ list: [inv('i1', ADMIN)] });
    await evaluate(t);
    expect(t.accepts).toEqual(['i1']);
  });
});

describe('AC-JOIN-3: arrival order does not matter', () => {
  it('Welcome first: stays pending; when the proof is persisted and the correlation re-runs, it is accepted', async () => {
    const record = row();
    await seed(record);
    const t = setup({ list: [inv('i1', CO_ADMIN)] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);

    expect(await addAdmissionProofToOutboundJoinRequest(ACCOUNT, record, proof())).toBe('stored');
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual(['i1']);
  });

  it('proof first: the Welcome that arrives afterwards is accepted by the first correlation', async () => {
    const record = row();
    await seed(record);
    await addAdmissionProofToOutboundJoinRequest(ACCOUNT, record, proof());
    const t = setup({ list: [] });
    await evaluate(t);
    expect(t.accepts).toEqual([]);
    t.addInvitation(inv('i1', CO_ADMIN));
    await evaluate(t);
    expect(t.accepts).toEqual(['i1']);
  });

  it('property: for any arrival order of a Welcome and valid/invalid proofs, accepted iff a valid proof is among them', async () => {
    const proofKinds = ['valid', 'wrong-key', 'wrong-nonce', 'wrong-requester', 'wrong-approver', 'wrong-group'] as const;
    const make = (kind: (typeof proofKinds)[number]): AdmissionProof => {
      switch (kind) {
        case 'valid': return proof();
        case 'wrong-key': return proof({ privateKey: WRONG_PRIVATE });
        case 'wrong-nonce': return proof({ nonce: 'fedcba9876543210fedcba9876543210' });
        case 'wrong-requester': return proof({ requester: OTHER_ACCOUNT });
        case 'wrong-approver': return proof({ approver: THIRD });
        case 'wrong-group': return proof({ groupId: 'ee'.repeat(32) });
      }
    };
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom(...proofKinds), { maxLength: 4 }),
      fc.nat({ max: 4 }),
      async (kinds, welcomeAt) => {
        await clearAllOutboundJoinRequests();
        const record = row();
        await seed(record);
        const t = setup({ list: [] });
        const steps: Array<() => Promise<void>> = kinds.map((k) => async () => {
          // the handler's own path: only a signature-valid proof is persisted; the matcher re-verifies all bindings
          // mirrors the inbox handler: a proof whose signature does not verify against the record's link key is never stored
          const candidate = make(k);
          if (verifyAdmissionProof(candidate, LINK_PUBLIC)) await addAdmissionProofToOutboundJoinRequest(ACCOUNT, record, candidate);
          t.auto.evaluate();
          await t.runJobs();
        });
        steps.splice(Math.min(welcomeAt, steps.length), 0, async () => { t.addInvitation(inv('i1', CO_ADMIN)); await evaluate(t); });
        for (const step of steps) await step();
        expect(t.accepts.length).toBe(kinds.includes('valid') ? 1 : 0);
      },
    ), { numRuns: 15 });
  }, 60_000);
});

describe('a competing Welcome of a HELD group (AC-ADM-9: two admins approved one request at once)', () => {
  it('a pending Welcome for a group the account already holds, from an active admin of it, is accepted without any outbound record', async () => {
    const t = setup({ list: [inv('i2', CO_ADMIN)], heldAdmins: { [GROUP]: [CO_ADMIN.toUpperCase(), THIRD] }, joinedGroups: new Set([GROUP]) });
    await evaluate(t);
    expect(t.accepts).toEqual(['i2']);
    expect(t.errors).toEqual([]);
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['without the held-group port (the earlier behaviour)', { list: [inv('i2', CO_ADMIN)] }],
    ['held group + active-admin sponsor but NO joined-via-request marker (the group was joined another way, or the marker expired)', { list: [inv('i2', CO_ADMIN)], heldAdmins: { [GROUP]: [CO_ADMIN] }, joinedGroups: new Set() }],
    ['the marker port is absent (the gate cannot be skipped)', { list: [inv('i2', CO_ADMIN)], heldAdmins: { [GROUP]: [CO_ADMIN] } }],
    ['the marker is for another group', { list: [inv('i2', CO_ADMIN)], heldAdmins: { [GROUP]: [CO_ADMIN] }, joinedGroups: new Set(['ee'.repeat(32)]) }],
    ['the group is not held (a first Welcome is never auto-accepted without consent)', { list: [inv('i2', CO_ADMIN)], heldAdmins: {}, joinedGroups: new Set([GROUP]) }],
    ['the sponsor is a member but not an active admin of the held group', { list: [inv('i2', CO_ADMIN)], heldAdmins: { [GROUP]: [THIRD] }, joinedGroups: new Set([GROUP]) }],
    ['the sponsor is blocked', { list: [inv('i2', CO_ADMIN)], heldAdmins: { [GROUP]: [CO_ADMIN] }, joinedGroups: new Set([GROUP]), blocked: [CO_ADMIN] }],
    ['the Welcome is for another group', { list: [inv('i2', CO_ADMIN, { groupId: 'ee'.repeat(32) })], heldAdmins: { [GROUP]: [CO_ADMIN] }, joinedGroups: new Set([GROUP, 'ee'.repeat(32)]), names: { ['ee'.repeat(32)]: 'Club' } }],
  ])('is NOT accepted: %s', async (_name, opts) => {
    const t = setup(opts);
    await evaluate(t);
    expect(t.accepts).toEqual([]);
    expect((await t.invitations.pending()).map((i) => i.id)).toEqual(['i2']);
  });

  it('a Welcome with an outbound record still takes the consent path (record claimed and consumed), not this one', async () => {
    await seed({ ...row(), admissionProofs: [proof()] });
    const t = setup({ list: [inv('i1', CO_ADMIN)], heldAdmins: { [GROUP]: [CO_ADMIN] } });
    await evaluate(t);
    expect(t.accepts).toEqual(['i1']);
    expect(await loadOutboundJoinRequest(ACCOUNT, NONCE)).toBeUndefined();
  });
});

describe('the verify callback re-checks the competing-Welcome gate (state changes between the pre-check and the accept)', () => {
  /** Each port answers "yes" to the pre-check (call 1) and `after` from the verify (call 2 on). */
  function flipping(change: 'demoted' | 'group-left' | 'marker-wiped' | 'blocked') {
    const blocked = new Set<string>();
    let adminCalls = 0;
    let joinedCalls = 0;
    const t = setup({
      list: [inv('i2', CO_ADMIN)], blockedSet: blocked,
      heldAdminsFn: () => {
        adminCalls += 1;
        if (adminCalls === 1) return [CO_ADMIN];
        if (change === 'demoted') return [THIRD];
        if (change === 'group-left') return undefined;
        if (change === 'blocked') blocked.add(CO_ADMIN);
        return [CO_ADMIN];
      },
      joinedFn: () => { joinedCalls += 1; return joinedCalls === 1 || change !== 'marker-wiped'; },
    });
    return { t, blocked };
  }

  it.each(['demoted', 'group-left', 'marker-wiped', 'blocked'] as const)('%s between the pre-check and the accept: the Welcome stays pending, nothing is accepted', async (change) => {
    const { t } = flipping(change);
    await evaluate(t);
    expect(t.accepts).toEqual([]);
    expect((await t.invitations.pending()).map((i) => i.id)).toEqual(['i2']);
  });

  it('with no change between the two checks the same setup accepts (the flip is what blocks it)', async () => {
    let n = 0;
    const t = setup({ list: [inv('i2', CO_ADMIN)], heldAdminsFn: () => { n += 1; return [CO_ADMIN]; }, joinedFn: () => true });
    await evaluate(t);
    expect(t.accepts).toEqual(['i2']);
    expect(n).toBeGreaterThanOrEqual(2); // pre-check and verify both asked
  });
});

describe('a competing Welcome listed BEFORE the consented one (pass order)', () => {
  it('Y (older, so visited first; no proof, no record of its own) is skipped while the group is not yet joined, then accepted by the pass the consume schedules', async () => {
    await seed({ ...row(), admissionProofs: [proof()] });
    const t = setup({ list: [inv('y', THIRD, { receivedAt: SENT_AT + 1 }), inv('x', CO_ADMIN)], heldAdmins: { [GROUP]: [CO_ADMIN, THIRD] }, realMarkers: true });
    await evaluate(t);
    expect(t.accepts).toEqual(['x', 'y']);
    expect(t.errors).toEqual([]);
  });
});

describe('a resumed claim uses the sponsor of the Welcome that acquired it (claimedSponsor)', () => {
  /** A claim acquired for a co-admin's Welcome whose SDK join was interrupted: the outcome is `joining`, no pending invitation. */
  async function interrupted(sponsor: string | undefined) {
    await seed({ ...row(), admissionProofs: [proof()] });
    const current = (await loadOutboundJoinRequest(ACCOUNT, NONCE))!;
    expect(await claimOutboundJoinRequest(ACCOUNT, current, 'inv-r', undefined, GROUP, sponsor)).toMatchObject({ kind: 'acquired' });
    return new Map<string, InvitationOutcome>([['inv-r', { status: 'joining', groupId: GROUP }]]);
  }

  it('the claim persists the sponsor, lowercased, and a release clears it', async () => {
    await seed({ ...row() });
    const current = (await loadOutboundJoinRequest(ACCOUNT, NONCE))!;
    const claim = await claimOutboundJoinRequest(ACCOUNT, current, 'inv-r', undefined, GROUP, CO_ADMIN.toUpperCase());
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.claimedSponsor).toBe(CO_ADMIN);
    if (claim.kind !== 'acquired') throw new Error('expected acquired');
    expect(await releaseOutboundJoinRequestClaim(ACCOUNT, current, 'inv-r', claim.token)).toBe(true);
    expect((await loadOutboundJoinRequest(ACCOUNT, NONCE))?.claimedSponsor).toBeUndefined();
  });

  it('rejects a pending Welcome whose persisted co-admin sponsor changed to the otherwise authorized maker', async () => {
    await interrupted(CO_ADMIN);
    const changed = setup({ list: [inv('inv-r', ADMIN)] });
    await evaluate(changed);
    expect(changed.accepts).toEqual([]);
    expect(await loadOutboundJoinRequest(ACCOUNT, NONCE)).toMatchObject({ claimedInvitationId: 'inv-r', claimedSponsor: CO_ADMIN });
    const exact = setup({ list: [inv('inv-r', CO_ADMIN)] });
    await evaluate(exact);
    expect(exact.accepts).toEqual(['inv-r']);
  });

  it('co-admin Y blocked before the resume: vetoed', async () => {
    const outcomes = await interrupted(CO_ADMIN);
    const t = setup({ list: [], outcomes, blocked: [CO_ADMIN] });
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual([]);
  });

  it('maker X (admin=) blocked, the claim is Y-sponsored: NOT vetoed, the resume proceeds', async () => {
    const outcomes = await interrupted(CO_ADMIN);
    const t = setup({ list: [], outcomes, blocked: [ADMIN] });
    t.auto.evaluate();
    await t.runJobs();
    expect(t.accepts).toEqual(['inv-r']);
  });

  it('a legacy claim without a sponsor falls back to admin=: blocking the maker vetoes, blocking the co-admin does not', async () => {
    const blockedMaker = setup({ list: [], outcomes: await interrupted(undefined), blocked: [ADMIN] });
    blockedMaker.auto.evaluate();
    await blockedMaker.runJobs();
    expect(blockedMaker.accepts).toEqual([]);
    await clearAllOutboundJoinRequests();
    const blockedCoAdmin = setup({ list: [], outcomes: await interrupted(undefined), blocked: [CO_ADMIN] });
    blockedCoAdmin.auto.evaluate();
    await blockedCoAdmin.runJobs();
    expect(blockedCoAdmin.accepts).toEqual(['inv-r']);
  });
});

describe('construction: the proof path cannot be silently absent', () => {
  it('createAutoAccept requires outbound.loadUnexpiredLinked', () => {
    const base = setup();
    expect(base).toBeDefined();
    expect(() => createAutoAccept({
      accountPubkey: ACCOUNT, assertLease: () => undefined, view: { refresh: async () => [], scheduleRefresh: () => undefined },
      actions: { accept: async () => ({}) as never, resume: async () => undefined, attachJoined: async () => undefined },
      invitations: { outcome: async () => ({ status: 'unknown' }) as never }, isBlockedSponsor: () => false, enqueue: () => undefined,
      outbound: { loadBound: async () => [], loadUnexpiredForAdmin: async () => [], claim: async () => ({ kind: 'unavailable' }), releaseClaim: async () => false, consume: async () => undefined } as never,
      purge: noPurge, groupNameOf: () => undefined,
    })).toThrow(/loadUnexpiredLinked/);
  });
});
