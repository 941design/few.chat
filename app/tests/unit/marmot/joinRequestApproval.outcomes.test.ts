// @vitest-environment node
/**
 * S4 ordering and loser handling of the join-request approval (AC-ADM-1, AC-ADM-3, AC-ADM-9 end state):
 *   - the approval tombstone step runs BEFORE the row is consumed (N-S11);
 *   - `request-resolved approved` is announced only after the approver's OWN group state holds the requester's leaf;
 *   - the loser of a concurrent approval (requester already a member, or an own commit that lost the fork) resolves as
 *     a plain success, announces nothing and leaves no row;
 *   - a failed announce or record step never fails the approval.
 * The inviter is the REAL `createKeyPackageInviter` over a fake group + lookup.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@941design/nostr-events/event';
import { createJoinRequestApproval } from '@/src/lib/marmot/joinRequestApproval';
import { createKeyPackageInviter, type InviteGroup } from '@/src/lib/marmot/invitations';
import { createGroupOpQueue } from '@/src/lib/marmot/send';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';

const REQUESTER = 'ab'.repeat(32);
const GROUP = 'cd'.repeat(32);
const NOW = 1_700_000_000_000;
const request: PendingJoinRequest = { pubkeyHex: REQUESTER, nonce: 'nonce-1', groupId: GROUP, receivedAt: NOW - 1000, nickname: 'Alice', eventId: 'rumor-1' };
const keyPackage = { id: 'kp1', pubkey: REQUESTER, created_at: 10, kind: 443, tags: [], content: 'x', sig: 's' } as NostrEvent;

function setup(opts: { leavesAfterInvite?: boolean; preExisting?: boolean; invite?: (held: { has: boolean }) => Promise<unknown>; announceFails?: boolean; recordFails?: boolean; hold?: boolean | 'throws' } = {}) {
  const held = { has: opts.preExisting === true };
  const invite = vi.fn(opts.invite
    ? () => opts.invite!(held)
    : async (events: NostrEvent[]) => { if (opts.leavesAfterInvite !== false) held.has = true; return events.map((e) => ({ inviteeRef: `ref-${e.id}`, pubkey: REQUESTER, status: 'delivered', relays: [] })); });
  const group = { id: GROUP, synced: async () => undefined, leaves: (pk: string) => (held.has && pk === REQUESTER ? ['leaf'] : []), invite } as unknown as InviteGroup;
  const inviter = createKeyPackageInviter({ lookup: { lookup: async () => ({ ok: true, candidates: [keyPackage] }) } as never, queue: createGroupOpQueue({ syncTimeoutMs: 1000 }) });
  const steps: string[] = [];
  const errors: unknown[] = [];
  const jobs: Array<() => Promise<void>> = [];
  const approval = createJoinRequestApproval({
    inviter, getGroup: async () => group, enqueue: (job) => void jobs.push(job),
    recordApproval: async () => { steps.push('record'); if (opts.recordFails) throw new Error('tombstone store down'); },
    holdForAdd: opts.hold === undefined ? undefined : async () => { steps.push('hold'); if (opts.hold === 'throws') throw new Error('port down'); return opts.hold === true; },
    consumeRequest: async () => void steps.push('consume'),
    announceApproved: async () => { steps.push('announce'); if (opts.announceFails) throw new Error('send failed'); },
    onApproved: () => void steps.push('followup'),
    now: () => NOW, onError: (e) => void errors.push(e),
  });
  const run = async () => { const p = approval.approve(request); while (jobs.length) await jobs.shift()!(); return p; };
  return { run, steps, errors, invite, held };
}

describe('approval ordering (AC-ADM-3, N-S11)', () => {
  it('tombstone step, then consume, then follow-up, then the announce: only after the own Add is in the own group state', async () => {
    const t = setup();
    expect(await t.run()).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.steps).toEqual(['record', 'consume', 'followup', 'announce']);
  });

  it('a commit that did NOT survive in the approver\'s own state is never announced (no contradictory request-resolved)', async () => {
    const t = setup({ leavesAfterInvite: false });
    expect(await t.run()).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.steps).toEqual(['record', 'consume', 'followup']);
  });

  it('a failing announce or record step never fails the approval', async () => {
    const a = setup({ announceFails: true });
    expect(await a.run()).toMatchObject({ ok: true, kind: 'invited' });
    expect(a.errors).toHaveLength(1);
    const r = setup({ recordFails: true });
    expect(await r.run()).toMatchObject({ ok: true, kind: 'invited' });
    expect(r.steps).toContain('consume');
  });
});

describe('approver recovery (AC-ADM-3): an Add the approver\'s own state does not hold yet', () => {
  it('invited, no leaf, held: the row is NOT consumed, the follow-up still runs, nothing is announced', async () => {
    const t = setup({ leavesAfterInvite: false, hold: true });
    expect(await t.run()).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.steps).toEqual(['record', 'hold', 'followup']);
  });

  it('invited, no leaf, not held (the port declines or throws): consumed as before', async () => {
    const declined = setup({ leavesAfterInvite: false, hold: false });
    await declined.run();
    expect(declined.steps).toEqual(['record', 'hold', 'consume', 'followup']);
    const broken = setup({ leavesAfterInvite: false, hold: 'throws' });
    expect(await broken.run()).toMatchObject({ ok: true, kind: 'invited' });
    expect(broken.steps).toEqual(['record', 'hold', 'consume', 'followup']);
    expect(broken.errors).toHaveLength(1);
  });

  it('the Add landed locally, or the requester already was a member: the hold port is never asked', async () => {
    const landed = setup({ hold: true });
    await landed.run();
    expect(landed.steps).toEqual(['record', 'consume', 'followup', 'announce']);
    const member = setup({ preExisting: true, hold: true });
    await member.run();
    expect(member.steps).toEqual(['record', 'consume', 'followup']);
  });
});

describe('the loser of a concurrent approval (AC-ADM-9 end state)', () => {
  it('a requester another admin already added: already-member, recorded and consumed, no commit, nothing announced', async () => {
    const t = setup({ preExisting: true });
    expect(await t.run()).toEqual({ ok: true, kind: 'already-member' });
    expect(t.invite).not.toHaveBeenCalled();
    expect(t.steps).toEqual(['record', 'consume', 'followup']);
    expect(t.errors).toEqual([]);
  });

  it('an own commit that throws while the requester holds a leaf (it lost the fork): a plain success, no error surfaced, no lingering row', async () => {
    const t = setup({ invite: async (held) => { held.has = true; throw Object.assign(new Error('own-change-lost'), { code: 'own-change-lost' }); } });
    expect(await t.run()).toEqual({ ok: true, kind: 'already-member' });
    expect(t.steps).toEqual(['record', 'consume', 'followup']);
    expect(t.errors).toEqual([]);
  });

  it('an own commit that throws with NO leaf of the requester is a real failure: the row stays pending, nothing recorded', async () => {
    const t = setup({ invite: async () => { throw new Error('boom'); } });
    expect(await t.run()).toMatchObject({ ok: false, error: 'invite-failed' });
    expect(t.steps).toEqual([]);
  });
});
