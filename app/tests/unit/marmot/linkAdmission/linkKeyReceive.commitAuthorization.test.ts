// @vitest-environment node
/**
 * AC-SEC-8: a demoted or non-admin holder of a link key cannot admit a requester. Holding the link private key only lets
 * an account READ requests; admitting means authoring an Add commit.
 *
 * Two sides of the same rule, both over the library's exported APIs:
 *  - RECEIVE (the one that protects the group): every receiving client runs the engine's admin commit policy callback
 *    (`createAdminCommitPolicyCallback`, composed into the client's `adminPolicyCallback`) on an incoming commit and
 *    REJECTS a non-admin sender's commit that carries an Add. A forged Add never applies at an admin's ingest.
 *  - SEND (`decideCommitAuthorization`): the check a client runs on a commit it builds itself, so a non-admin never
 *    builds one in the first place.
 * (The same-account device-add exception is out of scope: these adds are of a DIFFERENT account.)
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createCredential, decideCommitAuthorization } from '@941design/marmot-engine/core';
import { createAdminCommitPolicyCallback } from '@941design/marmot-engine/engine';
import { defaultProposalTypes, nodeTypes, selfRemoveProposalType } from '@941design/marmot-engine/mls';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

type Args = Parameters<typeof decideCommitAuthorization>[0];
type Proposals = Args['proposals'];

const ADMIN = 'aa'.repeat(32);
const DEMOTED = 'bb'.repeat(32);
const MEMBER = 'cc'.repeat(32);

/** The slice of a proposal the decision reads (`proposalType`, `senderLeafIndex`); the body is irrelevant to it. */
const proposal = (kind: 'add' | 'update' | 'remove' | 'selfRemove', senderLeafIndex = 1): Proposals[number] => ({
  senderLeafIndex,
  proposal: { proposalType: kind === 'selfRemove' ? selfRemoveProposalType : defaultProposalTypes[kind] },
}) as unknown as Proposals[number];

const decide = (actor: string, admins: string[], proposals: Proposals, leaf = 1) =>
  decideCommitAuthorization({ actorPubkey: actor, actorLeafIndex: leaf, adminPubkeys: admins, proposals });

describe('SEND side: an Add commit by a non-admin is not authorized (AC-SEC-8)', () => {
  it('a demoted admin (no longer listed) cannot add a requester; the same actor while listed can (the guard is the admin list)', () => {
    const add = [proposal('add')];
    expect(decide(DEMOTED, [ADMIN, DEMOTED], add)).toEqual({ authorized: true });
    expect(decide(DEMOTED, [ADMIN], add)).toEqual({ authorized: false, reason: 'non-admin-proposal-union' });
  });

  it('a plain member holding the link key cannot add, alone or mixed with its own update', () => {
    expect(decide(MEMBER, [ADMIN], [proposal('add')])).toEqual({ authorized: false, reason: 'non-admin-proposal-union' });
    expect(decide(MEMBER, [ADMIN], [proposal('update'), proposal('add')])).toEqual({ authorized: false, reason: 'non-admin-proposal-union' });
    expect(decide(MEMBER, [ADMIN], [proposal('add'), proposal('add', 7)])).toEqual({ authorized: false, reason: 'non-admin-proposal-union' });
  });

  it('what a non-admin MAY author stays authorized (the rule rejects the Add, not every commit)', () => {
    expect(decide(MEMBER, [ADMIN], [])).toEqual({ authorized: true });
    expect(decide(MEMBER, [ADMIN], [proposal('update', 1)])).toEqual({ authorized: true });
    expect(decide(MEMBER, [ADMIN], [proposal('selfRemove')])).toEqual({ authorized: true });
    // an update sent by ANOTHER leaf is not the actor's own
    expect(decide(MEMBER, [ADMIN], [proposal('update', 9)])).toEqual({ authorized: false, reason: 'non-admin-proposal-union' });
  });

  it('property: for every non-admin actor and every proposal union that contains an Add, the commit is rejected', () => {
    const kind = fc.constantFrom<'add' | 'update' | 'remove' | 'selfRemove'>('add', 'update', 'remove', 'selfRemove');
    fc.assert(fc.property(
      fc.hexaString({ minLength: 64, maxLength: 64 }).filter((k) => k !== ADMIN),
      fc.array(fc.record({ kind, leaf: fc.nat(30) }), { maxLength: 6 }),
      fc.nat(30),
      (actor, others, leaf) => {
        const proposals = [...others.map((o) => proposal(o.kind, o.leaf)), proposal('add', leaf)];
        expect(decide(actor.toLowerCase(), [ADMIN], proposals, leaf)).toEqual({ authorized: false, reason: 'non-admin-proposal-union' });
      },
    ));
  });
});

// ---- RECEIVE side: the engine's admin commit policy callback -------------------------------------------------------

type Incoming = Parameters<ReturnType<typeof createAdminCommitPolicyCallback>>[0];
type Ratchet = Parameters<typeof createAdminCommitPolicyCallback>[0]['ratchetTree'];

const keyOf = () => getPublicKey(generateSecretKey());

/** A ratchet tree holding one leaf per pubkey (leaf i at node 2i); the policy reads only each leaf's credential. */
const treeOf = (pubkeys: string[]): Ratchet => {
  const nodes: unknown[] = [];
  pubkeys.forEach((pk, i) => {
    nodes[i * 2] = { nodeType: nodeTypes.leaf, leaf: { credential: createCredential(pk) } };
    if (i > 0) nodes[i * 2 - 1] = { nodeType: nodeTypes.parent };
  });
  return nodes as Ratchet;
};

/** What the callback is handed for a commit: the committer's leaf and its proposals. An Add carries no key package body here. */
const commit = (senderLeafIndex: number, kinds: Array<'add' | 'update' | 'remove' | 'selfRemove'>, proposalSender = senderLeafIndex): Incoming =>
  ({
    kind: 'commit',
    senderLeafIndex,
    proposals: kinds.map((k) => ({
      senderLeafIndex: proposalSender,
      proposal: { proposalType: k === 'selfRemove' ? selfRemoveProposalType : defaultProposalTypes[k] },
    })),
  }) as unknown as Incoming;

const policy = (admins: string[], members: string[]) =>
  createAdminCommitPolicyCallback({ ratchetTree: treeOf(members), adminPubkeys: admins, ciphersuiteId: 1 as never });

describe('RECEIVE side: a receiving client rejects a non-admin commit that carries an Add (AC-SEC-8)', () => {
  const admin = keyOf();
  const nonAdmin = keyOf();
  const members = [admin, nonAdmin];

  it('the same Add commit is accepted from the admin and rejected from the non-admin holder of a link key', () => {
    const decide = policy([admin], members);
    expect(decide(commit(0, ['add']))).toBe('accept');
    expect(decide(commit(1, ['add']))).toBe('reject');
  });

  it('a demoted admin is rejected once it is no longer listed, accepted while it is', () => {
    expect(policy([admin, nonAdmin], members)(commit(1, ['add']))).toBe('accept');
    expect(policy([admin], members)(commit(1, ['add']))).toBe('reject');
  });

  it('an Add mixed into an otherwise allowed non-admin commit still rejects it', () => {
    const decide = policy([admin], members);
    expect(decide(commit(1, ['update', 'add']))).toBe('reject');
    expect(decide(commit(1, ['selfRemove', 'add']))).toBe('reject');
    expect(decide(commit(1, ['add', 'add']))).toBe('reject');
  });

  it('what a non-admin may commit stays accepted (the rule rejects the Add, not every commit)', () => {
    const decide = policy([admin], members);
    expect(decide(commit(1, []))).toBe('accept');
    expect(decide(commit(1, ['update']))).toBe('accept');
    expect(decide(commit(1, ['selfRemove']))).toBe('accept');
  });

  it('property: for every non-admin committer and every proposal union containing an Add, the commit is rejected', () => {
    const kind = fc.constantFrom<'add' | 'update' | 'remove' | 'selfRemove'>('add', 'update', 'remove', 'selfRemove');
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 5 }),
      fc.array(kind.filter((k) => k !== 'selfRemove'), { maxLength: 5 }),
      fc.nat(5),
      (nonAdminCount, others, insertAt) => {
        const nonAdmins = Array.from({ length: nonAdminCount }, keyOf);
        const tree = [admin, ...nonAdmins];
        const kinds = [...others];
        kinds.splice(Math.min(insertAt, kinds.length), 0, 'add');
        // every non-admin leaf (1..n) as committer
        for (let leaf = 1; leaf <= nonAdminCount; leaf += 1) {
          expect(policy([admin], tree)(commit(leaf, kinds))).toBe('reject');
        }
      },
    ), { numRuns: 40 });
  });
});
