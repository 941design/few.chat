// @vitest-environment node
/**
 * S5 privacy (D-S1V, VQ-S12-014, AC-PRIV-2): a console.* capture across handover send (with failing deliveries), sync request and
 * answer, forwarded-request send (refused, oversize, failing) and receipt, and the own-demotion drop finds no occurrence of a
 * link private key, its nsec, a link nonce, a requester pubkey or nickname, or a relay URL. Everything runs through the REAL
 * composition root and transport with the session's DEFAULT error reporting (console.error), so a leak in any reporting path
 * shows up here. A control assertion proves the capture sees a value that is deliberately logged. The only thing that may
 * travel is inside an addressed gift wrap (the doubled `sendInboxRumor`), which the console never sees.
 */
import 'fake-indexeddb/auto';
import type { MarmotGroup } from '@941design/marmot';
import type { NostrEvent, Rumor } from '@941design/nostr-events/event';
import { nip19 } from 'nostr-tools';
import { getEventHash } from 'nostr-tools/pure';
import { hexToBytes } from 'nostr-tools/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DAY_MS, clearAllInviteLinks, saveInviteLink, type InviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import { A, B, GROUP, setup } from './helpers/sessionHarness';

vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() }));

const C = 'c3'.repeat(32);
const REQUESTER = 'ee'.repeat(32);
const NICKNAME = 'Rae-the-requester';
const KEY = '5a'.repeat(32);
const RELAY = 'wss://private-link-relay.example';
const nonce = (n: number) => n.toString(16).padStart(32, '0');
const startedAt = Date.now();
const METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
let captured: string[];

const render = (value: unknown): string => {
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}\n${JSON.stringify(Object.getOwnPropertyNames(value).map((k) => (value as unknown as Record<string, unknown>)[k]))}`;
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, (_k, v) => (v instanceof Error ? render(v) : v)); } catch { return String(value); }
};

beforeEach(async () => {
  captured = [];
  for (const method of METHODS) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { captured.push(args.map(render).join(' ')); });
  for (const account of [A, B, C]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});
afterEach(() => { vi.restoreAllMocks(); });

const secrets = [KEY, KEY.toUpperCase(), nip19.nsecEncode(hexToBytes(KEY)), nonce(1), nonce(2), REQUESTER, NICKNAME, RELAY];
const leaks = () => captured.filter((line) => secrets.some((needle) => line.includes(needle)));

const ownLink = (n: number, over: Partial<InviteLink> = {}): InviteLink => ({
  nonce: nonce(n), groupId: GROUP, ownerPubkey: A, createdAt: startedAt - 1000, expiresAt: startedAt - 1000 + DAY_MS, usageCount: 0, expiryNotified: false, expiryAcknowledged: false,
  muted: false, privateKey: KEY, relays: [RELAY], makerPubkey: A, ...over,
});
let counter = 0;
function legacyRequest(n: number, requesterName = NICKNAME): { rumor: Rumor; wrap: NostrEvent } {
  counter += 1;
  const fields = { pubkey: REQUESTER, kind: APP_INBOX_KINDS.joinRequest, created_at: 1, tags: [['t', String(counter)]] as string[][], content: JSON.stringify({ type: 'join_request', nonce: nonce(n), name: 'Club', requesterName }) };
  const rumor = Object.freeze({ id: getEventHash(fields), ...fields }) as Rumor;
  const wrap = Object.freeze({ id: (counter + 5000).toString(16).padStart(64, '0'), pubkey: 'ab'.repeat(32), kind: 1059, created_at: 1, tags: [], content: 'sealed', sig: 'cd'.repeat(64) }) as unknown as NostrEvent;
  return { rumor, wrap };
}

type Harness = ReturnType<typeof setup>;
const settle = async (t: Harness) => { await t.jobs.idle(); await t.session.handoverSync.idle(); await t.jobs.idle(); };
const finish = async (t: Harness) => { await t.session.dispose(); t.jobs.dispose(); };

describe('S5 flows print no key, nonce, requester, nickname or relay (default error reporting)', () => {
  it('control: the capture does see a value that is logged on purpose', () => {
    console.error('oops', KEY, REQUESTER);
    expect(leaks()).toHaveLength(1);
  });

  it('handover send with a failing recipient, a sync request and its answer, over a failing and a working transport', async () => {
    const t = setup({ own: A, defaultOnError: true, roster: { admins: [A, B], members: [A, B, C, 'd4'.repeat(32)] }, failTo: new Set([C]) });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await saveInviteLink(ownLink(1));
    await t.session.tombstoneStore.add({ kind: 'denied', groupId: GROUP, nonce: nonce(1), requester: REQUESTER, expiresAt: startedAt + DAY_MS - 5000 });
    t.roster.admins = [A, B, C, 'd4'.repeat(32)];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await settle(t);
    await t.session.start();
    await settle(t);
    await t.deliver(B, { type: 'link-sync-request', groupId: GROUP }, 'ask-1');
    await settle(t);
    // the failures WERE reported (so the scan is not vacuous), and the handover DID go to the admin whose delivery worked
    expect(captured.length).toBeGreaterThan(0);
    expect(t.wraps.some((w) => w.to === 'd4'.repeat(32) && w.rumor.content.includes(KEY))).toBe(true);
    expect(leaks()).toEqual([]);
    await finish(t);
  });

  it('request forwarding: delivered, refused, oversize and failing sends, and a forwarded request received and rejected', async () => {
    const maker = setup({ own: A, defaultOnError: true, roster: { admins: [A, B], members: [A, B] }, failTo: new Set([B]) });
    await maker.session.syncOverlay(maker.group as unknown as MarmotGroup);
    await maker.jobs.idle();
    await saveInviteLink(ownLink(1));
    const first = legacyRequest(1);
    await maker.session.inboxHandlers.joinRequest(first.rumor, first.wrap);
    const huge = legacyRequest(1, 'x'.repeat(30_000));
    await maker.session.inboxHandlers.joinRequest(huge.rumor, huge.wrap);
    await settle(maker);
    expect(captured.length).toBeGreaterThan(0);
    expect(leaks()).toEqual([]);
    await finish(maker);

    // the co-admin: a forward for a muted link is applied through the core and rejected, silently
    await clearAllInviteLinks();
    await clearAllPendingJoinRequests();
    const co = setup({ own: B, defaultOnError: true, roster: { admins: [A, B], members: [A, B] } });
    await co.session.syncOverlay(co.group as unknown as MarmotGroup);
    await co.jobs.idle();
    await saveInviteLink(ownLink(1, { ownerPubkey: B, makerPubkey: A, muted: true }));
    const { rumor, wrap } = legacyRequest(1);
    await co.deliver(A, { type: 'request-forwarded', groupId: GROUP, nonce: nonce(1), seal: { id: wrap.id, pubkey: wrap.pubkey, created_at: 1, kind: 1059, tags: [], content: 'sealed' }, rumor: { id: rumor.id, pubkey: rumor.pubkey, created_at: 1, kind: rumor.kind, tags: rumor.tags.map((tag) => [...tag]), content: rumor.content } }, 'fwd-muted');
    await co.deliver(C, { type: 'request-forwarded', groupId: GROUP, nonce: nonce(1), seal: { id: wrap.id, pubkey: wrap.pubkey, created_at: 1, kind: 1059, tags: [], content: 'sealed' }, rumor: { id: rumor.id, pubkey: rumor.pubkey, created_at: 1, kind: rumor.kind, tags: rumor.tags.map((tag) => [...tag]), content: rumor.content } }, 'fwd-stranger');
    await settle(co);
    expect(leaks()).toEqual([]);
    await finish(co);
  });

  it('own-demotion drop, also when the removal fails', async () => {
    const t = setup({ own: A, defaultOnError: true, roster: { admins: [A, B], members: [A, B] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await t.jobs.idle();
    await saveInviteLink(ownLink(1));
    await saveInviteLink(ownLink(2, { privateKey: KEY }));
    t.roster.admins = [B];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await settle(t);
    expect(leaks()).toEqual([]);
    await finish(t);
  });
});
