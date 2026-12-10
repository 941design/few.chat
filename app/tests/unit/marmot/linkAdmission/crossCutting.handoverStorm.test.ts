// @vitest-environment node
/**
 * S13, handover storm cost (obligation from S5). With N admins and a group at the tombstone cap (500), a session start makes
 * every admin ask every other admin (one `link-sync-request` fan-out per asker, at most one per SYNC_MIN_INTERVAL_MS), and each
 * asked admin answers with its WHOLE state (several `link-handover` messages under MAX_ADMIN_MESSAGE_BYTES). Measured through
 * the REAL session (real handover builder, real packer, real v1 transport sink), asserting the bound instead of trusting it:
 *
 *   - one answer to one asker = M wraps, M = ceil(state / message bound) (a full 500-tombstone state is a handful of messages);
 *   - K askers = K * M wraps, and a repeated ask by the same asker inside SYNC_ANSWER_MIN_INTERVAL_MS adds none (a flooding
 *     co-admin cannot multiply the cost);
 *   - answering writes NOTHING (store snapshot byte-identical), so the storm costs sends only, never store mutations;
 *   - one session start of an asker costs exactly N-1 request wraps, and a second start inside SYNC_MIN_INTERVAL_MS costs none.
 * If every one of N admins restarts at once the network cost is N*(N-1) answers * M wraps (and N*(N-1) request wraps): the
 * measured M is printed and bounded below. A "skip the answer when nothing changed since the last answer" optimisation was
 * considered and REJECTED: the sync exists for an asker that lost its state (fresh install, cleared storage), and for that
 * asker "unchanged since the last answer" is the wrong test; the per-(group, asker) answer limiter is the safe bound.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import { beforeEach, describe, expect, it } from 'vitest';
import { DAY_MS, clearAllInviteLinks, loadInviteLinks } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { MAX_ADMIN_MESSAGE_BYTES, adminMessageByteLength, type AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { MAX_TOMBSTONES_PER_GROUP } from '@/src/lib/marmot/linkAdmission/tombstoneStore';
import { A, GROUP, setup } from './helpers/sessionHarness';

const hex = (prefix: number, i: number) => `${prefix.toString(16).padStart(2, '0')}${i.toString(16).padStart(62, '0')}`;
const co = (i: number) => hex(0xc0 + i, 7);
const nonce = (i: number) => i.toString(16).padStart(32, '0');
const now = Date.now();

beforeEach(async () => {
  await deleteGroup(GROUP, A);
  await clearLinkAdmissionStateForGroup(A, GROUP);
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});

const adminWraps = (t: ReturnType<typeof setup>) => t.wraps.filter((w) => w.rumor.kind === APP_INBOX_KINDS.adminChannel).map((w) => ({ to: w.to, message: JSON.parse(w.rumor.content) as AdminMessage }));

async function filledAnswerer(admins: number) {
  const coAdmins = Array.from({ length: admins - 1 }, (_, i) => co(i));
  const t = setup({ own: A, roster: { admins: [A, ...coAdmins], members: [A, ...coAdmins] } });
  await t.session.syncOverlay(t.group as unknown as MarmotGroup);
  await t.jobs.idle();
  const expiresAt = now + DAY_MS - 5_000;
  for (let i = 0; i < MAX_TOMBSTONES_PER_GROUP; i++) {
    const kind = i % 2 === 0 ? ({ kind: 'deleted' } as const) : ({ kind: 'denied', requester: hex(0xe0, i) } as const);
    expect(await t.session.tombstoneStore.add({ groupId: GROUP, nonce: nonce(i + 1), expiresAt, ...kind } as never)).toMatchObject({ outcome: 'added' });
  }
  return { t, coAdmins };
}

describe('handover storm: a full group, N admins', () => {
  it('answers cost sends only: K askers get K x M wraps, a repeated ask adds none, the store is untouched', async () => {
    const { t, coAdmins } = await filledAnswerer(6);
    const before = JSON.stringify({ links: await loadInviteLinks(GROUP, A), tombstones: await t.session.tombstoneStore.listForHandover(GROUP) });
    expect(JSON.parse(before).tombstones).toHaveLength(MAX_TOMBSTONES_PER_GROUP);

    let id = 0;
    const askAll = async () => { for (const asker of coAdmins) await t.deliver(asker, { type: 'link-sync-request', groupId: GROUP }, `s-${id++}`); await t.jobs.idle(); await t.session.handoverSync.idle(); };
    await askAll();
    const first = adminWraps(t);
    const perAsker = coAdmins.map((asker) => first.filter((w) => w.to === asker));
    const M = perAsker[0].length;
    console.info(`[handover storm] 500 tombstones: ${M} link-handover wraps per answer; N=6 -> ${coAdmins.length} answers = ${first.length} wraps; N admins all restarting = N*(N-1)*${M} wraps`);
    expect(M).toBeGreaterThan(1);
    expect(M).toBeLessThanOrEqual(8); // measured: 5
    for (const msgs of perAsker) {
      expect(msgs).toHaveLength(M);
      for (const { message } of msgs) { expect(message.type).toBe('link-handover'); expect(adminMessageByteLength(message)).toBeLessThanOrEqual(MAX_ADMIN_MESSAGE_BYTES); }
      expect(msgs.flatMap((x) => (x.message as { tombstones: unknown[] }).tombstones)).toHaveLength(MAX_TOMBSTONES_PER_GROUP);
    }
    expect(first).toHaveLength(coAdmins.length * M);

    await askAll(); // the same askers again, inside the answer interval
    expect(adminWraps(t)).toHaveLength(coAdmins.length * M);
    expect(JSON.stringify({ links: await loadInviteLinks(GROUP, A), tombstones: await t.session.tombstoneStore.listForHandover(GROUP) })).toBe(before);
    await t.session.dispose();
    t.jobs.dispose();
  }, 120_000);

  it('a session start costs exactly N-1 request wraps for the asker, and a second start inside the interval costs none', async () => {
    const t = setup({ own: A, roster: { admins: [A, co(0), co(1), co(2), co(3)], members: [A, co(0), co(1), co(2), co(3)] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await t.session.linkAdmission.onSessionStart();
    await t.jobs.idle();
    await t.session.handoverSync.idle();
    const asks = () => adminWraps(t).filter((w) => w.message.type === 'link-sync-request');
    await import('vitest').then(({ vi }) => vi.waitFor(() => expect(asks()).toHaveLength(4)));
    await t.session.linkAdmission.onSessionStart();
    await t.jobs.idle();
    await t.session.handoverSync.idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asks()).toHaveLength(4);
    await t.session.dispose();
    t.jobs.dispose();
  }, 60_000);
});
