// @vitest-environment node
/**
 * S7 (AC-JOIN-1): where the approval issues the admission proof. The inviter is the REAL `createKeyPackageInviter` over a
 * fake group, so "an Add was made" is observed on the group; the proof step is an injected port whose calls are recorded
 * against the approval's other steps.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NostrEvent } from '@941design/nostr-events/event';
import { createJoinRequestApproval } from '@/src/lib/marmot/joinRequestApproval';
import { PENDING_JOIN_REQUEST_TTL_MS } from '@/src/lib/marmot/joinRequestTtl';
import { createKeyPackageInviter, type InviteGroup } from '@/src/lib/marmot/invitations';
import { createGroupOpQueue } from '@/src/lib/marmot/send';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';

const REQUESTER = 'ab'.repeat(32);
const GROUP = 'cd'.repeat(32);
const NOW = 1_700_000_000_000;

const request = (over: Partial<PendingJoinRequest> = {}): PendingJoinRequest => ({
  pubkeyHex: REQUESTER, nonce: 'nonce-1', groupId: GROUP, receivedAt: NOW - 1000, nickname: 'Alice', eventId: 'rumor-1', ...over,
});
const keyPackage = (id: string): NostrEvent => ({ id, pubkey: REQUESTER, created_at: 10, kind: 443, tags: [], content: 'x', sig: 's' }) as NostrEvent;

function setup(opts: { landed?: boolean; memberFirst?: boolean; inviteThrows?: Error; noGroup?: boolean; lookup?: { ok: true; candidates: NostrEvent[] } | { ok: false; reason: 'none-found' }; issueProof?: ((r: PendingJoinRequest) => Promise<void> | void) | 'absent' } = {}) {
  const steps: string[] = [];
  let invited = false;
  const group = {
    id: GROUP,
    synced: async () => undefined,
    leaves: vi.fn((pubkey: string) => ((opts.memberFirst || (opts.landed && invited)) ? [REQUESTER] : []).filter((l) => l === pubkey)),
    invite: vi.fn(async (events: NostrEvent[]) => {
      invited = true;
      if (opts.inviteThrows) throw opts.inviteThrows;
      return events.map((e) => ({ inviteeRef: `ref-${e.id}`, pubkey: REQUESTER, status: 'delivered', relays: [] }));
    }),
  } as unknown as InviteGroup;
  const lookup = vi.fn(async () => opts.lookup ?? { ok: true as const, candidates: [keyPackage('kp1')] });
  const inviter = createKeyPackageInviter({ lookup: { lookup } as never, queue: createGroupOpQueue({ syncTimeoutMs: 1000 }) });
  const jobs: Array<() => Promise<void>> = [];
  const errors: unknown[] = [];
  const issued: PendingJoinRequest[] = [];
  const issueProof = opts.issueProof === 'absent' ? undefined : vi.fn(async (r: PendingJoinRequest) => {
    steps.push('issue');
    issued.push(r);
    if (typeof opts.issueProof === 'function') await opts.issueProof(r);
  });
  const approval = createJoinRequestApproval({
    inviter,
    getGroup: async () => (opts.noGroup ? undefined : group),
    enqueue: (job) => void jobs.push(job),
    consumeRequest: async () => void steps.push('consume'),
    recordApproval: async () => void steps.push('record'),
    holdForAdd: async () => (steps.push('hold'), false),
    announceApproved: async () => void steps.push('announce'),
    issueProof,
    onApproved: () => undefined,
    now: () => NOW,
    onError: (e) => void errors.push(e),
  });
  const run = async () => { while (jobs.length) await jobs.shift()!(); };
  return { approval, run, steps, issued, errors, group };
}

async function approve(t: ReturnType<typeof setup>, r = request()) {
  const pending = t.approval.approve(r);
  await t.run();
  return pending;
}

describe('AC-JOIN-1: the proof is issued once per approval that made an Add, from the approval job', () => {
  it('after record and consume, before the announce, with the approved request', async () => {
    const t = setup({ landed: true });
    expect(await approve(t)).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.steps).toEqual(['record', 'consume', 'issue', 'announce']);
    expect(t.issued).toEqual([request()]);
  });

  it('also when the Add has not landed in the approver\'s own state yet: the Welcome is already out, so the proof must be too', async () => {
    const t = setup({});
    expect(await approve(t)).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.steps).toEqual(['record', 'hold', 'consume', 'issue']);
    expect(t.issued).toHaveLength(1);
  });

  it('a failing or throwing proof step never fails the approval, and the announce still runs', async () => {
    const t = setup({ landed: true, issueProof: async () => { throw new Error('relay down'); } });
    expect(await approve(t)).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.steps).toEqual(['record', 'consume', 'issue', 'announce']);
    expect(t.errors).toHaveLength(1);
  });

  it('a concurrent double approval shares one run and issues one proof', async () => {
    const t = setup({ landed: true });
    const r = request();
    const [a, b] = await Promise.all([t.approval.approve(r), t.approval.approve(r), t.run()]);
    expect(a).toBe(b);
    expect(t.issued).toHaveLength(1);
  });

  it('the proof step is optional: an approval without it behaves exactly as before', async () => {
    const t = setup({ landed: true, issueProof: 'absent' });
    expect(await approve(t)).toMatchObject({ ok: true, kind: 'invited' });
    expect(t.steps).toEqual(['record', 'consume', 'announce']);
  });
});

describe('no proof when no Add of this approver exists', () => {
  it('already-member (another admin\'s Add won): that admin issues its own proof, not this one', async () => {
    const t = setup({ landed: true, inviteThrows: new Error('own commit lost the fork') });
    expect(await approve(t)).toEqual({ ok: true, kind: 'already-member' });
    expect(t.issued).toEqual([]);
  });

  it('no usable key package: nothing was committed', async () => {
    const t = setup({ lookup: { ok: false, reason: 'none-found' } });
    expect(await approve(t)).toMatchObject({ ok: false, error: 'no-usable-key-package' });
    expect(t.issued).toEqual([]);
  });

  it('the invite failed and the requester holds no leaf', async () => {
    const t = setup({ inviteThrows: new Error('publish failed') });
    expect(await approve(t)).toMatchObject({ ok: false, error: 'invite-failed' });
    expect(t.issued).toEqual([]);
  });

  it('group missing', async () => {
    const t = setup({ noGroup: true });
    expect(await approve(t)).toEqual({ ok: false, error: 'group-missing' });
    expect(t.issued).toEqual([]);
  });

  it('an expired request is consumed and refused: no Add, no proof', async () => {
    const t = setup({});
    expect(await approve(t, request({ receivedAt: NOW - PENDING_JOIN_REQUEST_TTL_MS - 1 }))).toEqual({ ok: false, error: 'request-expired' });
    expect(t.issued).toEqual([]);
  });
});
