// @vitest-environment node
/**
 * AC-PRIV-2: a console.* capture across link creation, handover and request receipt finds no occurrence of a link's hex
 * private key or its nsec, and no generated link URL contains it. Everything runs through the REAL composition root,
 * transport and inbound handler, with the session's DEFAULT error reporting (console.error), so a leak in any reporting
 * path shows up here. A control assertion proves the capture sees the key when it is deliberately logged.
 */
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import { hexToBytes } from 'nostr-tools/utils';
import type { MarmotGroup } from '@941design/marmot';
import { DAY_MS, clearAllInviteLinks, getInviteLink } from '@/src/lib/marmot/inviteLinkStorage';
import { clearAllPendingJoinRequests } from '@/src/lib/marmot/joinRequestStorage';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { deleteGroup } from '@/src/lib/marmot/groupStorage';
import { clearLinkAdmissionStateForGroup } from '@/src/lib/marmot/linkAdmission/admissionStateWipe';
import type { AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { A, B, GROUP, setup } from './helpers/sessionHarness';
import { buildWrap } from './helpers/linkKeyWraps';

const nonce = (n: number) => n.toString(16).padStart(32, '0');
const now = Date.now();
/** Keys that only ever appear inside admin-channel payloads sent by the other admin. */
const FOREIGN_KEY = '5a'.repeat(32);
const FOREIGN_KEY_2 = '6b'.repeat(32);
const FOREIGN_KEY_3 = '7c'.repeat(32);
const wire = (n: number, privateKey: string) => ({ nonce: nonce(n), createdAt: now - 1000, expiresAt: now - 1000 + DAY_MS, makerPubkey: B, privateKey, relays: ['wss://relay.example'] });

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
  for (const account of [A, B]) { await deleteGroup(GROUP, account); await clearLinkAdmissionStateForGroup(account, GROUP); }
  await clearAllInviteLinks();
  await clearAllPendingJoinRequests();
});
afterEach(() => { vi.restoreAllMocks(); });

const leaksOf = (...keys: string[]) => {
  const needles = keys.flatMap((hex) => [hex, hex.toUpperCase(), nip19.nsecEncode(hexToBytes(hex))]);
  return captured.filter((line) => needles.some((needle) => line.includes(needle)));
};

describe('AC-PRIV-2: nothing the flows print or link contains a private key', () => {
  it('control: the capture does see a key that is logged on purpose', () => {
    console.error('oops', FOREIGN_KEY);
    expect(leaksOf(FOREIGN_KEY)).toHaveLength(1);
    captured = [];
    console.warn(nip19.nsecEncode(hexToBytes(FOREIGN_KEY)));
    expect(leaksOf(FOREIGN_KEY)).toHaveLength(1);
  });

  it('link creation: the capture holds no key, and the URL (and the 10050 relays/tags) carry only the public key', async () => {
    const t = setup({ own: A, defaultOnError: true });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    // Make the send fail too, so the failure-reporting path is exercised with a record in flight.
    t.deps.handle.client.extensions.sendInboxRumor = async () => { throw Object.assign(new Error('relay refused'), { code: 'publish-failed' }); };
    const { link, url, replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(1), adminNpub: 'npub1maker' });
    await replication;
    const key = link.privateKey as string;

    expect(captured.length).toBeGreaterThan(0); // the failed delivery IS reported (reason code only)
    expect(leaksOf(key)).toEqual([]);
    expect(url).not.toContain(key);
    expect(url).not.toContain(nip19.nsecEncode(hexToBytes(key)));
    expect(new URL(url).searchParams.get('key')).toMatch(/^npub1/);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('link deletion: the capture holds no key (record removed, NIP-09 deletion signed from memory, failure reported)', async () => {
    const t = setup({ own: A, defaultOnError: true });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    const { link, replication } = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(2), adminNpub: 'npub1maker' });
    await replication;
    const key = link.privateKey as string;
    t.deps.transport.publish = async () => { throw Object.assign(new Error('relay down'), { code: 'publish-failed' }); };
    t.deps.handle.client.extensions.sendInboxRumor = async () => { throw new Error('relay down'); };
    const removed = await t.session.deleteLink({ nonce: nonce(2) });
    await removed.replication;
    expect(await getInviteLink(nonce(2), A)).toBeUndefined();
    expect(leaksOf(key)).toEqual([]);
    await t.session.dispose();
    t.jobs.dispose();
  });

  it('handover and request receipt: accepted, conflicting, parked, dropped and rejected deliveries print no key', async () => {
    const t = setup({ own: A, defaultOnError: true, roster: { admins: [A, B], members: [A, B, 'c3'.repeat(32)] } });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);

    // accepted handover and link-created
    await t.deliver(B, { type: 'link-handover', groupId: GROUP, links: [wire(3, FOREIGN_KEY)], stubs: [], tombstones: [] }, 'h1');
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wire(4, FOREIGN_KEY_2) }, 'c1');
    expect(await getInviteLink(nonce(3), A)).toBeDefined();
    // conflict: same nonce, another key (AC-SEC-2)
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: wire(3, FOREIGN_KEY_3) }, 'c2');
    // invalid record carrying a key (bad relays), dropped
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: { ...wire(5, FOREIGN_KEY_3), relays: [] } }, 'c3');
    // not an admin of this group: dropped
    await t.deliver('d4'.repeat(32), { type: 'link-created', groupId: GROUP, link: wire(6, FOREIGN_KEY_3) }, 'c4');
    // a member who is not an admin: parked (kept with its key in the parking store, never printed)
    await t.deliver('c3'.repeat(32), { type: 'link-handover', groupId: GROUP, links: [wire(7, FOREIGN_KEY_3)], stubs: [], tombstones: [] }, 'c5');
    // forwarded request with link context (AC-SEC-10 / request receipt): dispatched, never printed
    await t.deliver(B, { type: 'request-forwarded', groupId: GROUP, nonce: nonce(3), seal: { id: '01'.repeat(32), pubkey: B, created_at: 1, kind: 13, tags: [], content: '{}' }, rumor: { id: '02'.repeat(32), pubkey: B, created_at: 1, kind: 14, tags: [], content: '{}' }, link: wire(3, FOREIGN_KEY) } as unknown as AdminMessage, 'f1');
    // garbage and an oversize payload
    await t.deliver(B, { type: 'link-created', groupId: GROUP, link: 'not-an-object' }, 'g1');
    await t.session.inboxHandlers.adminChannel({ id: 'big', pubkey: B, kind: APP_INBOX_KINDS.adminChannel, content: JSON.stringify({ type: 'link-created', groupId: GROUP, link: { ...wire(8, FOREIGN_KEY), pad: 'x'.repeat(20_000) } }), created_at: 1, tags: [] } as never, {} as never);

    // an admin-list change re-evaluates the parked message (still not an admin: stays parked)
    t.roster.members = [A, B, 'c3'.repeat(32), 'e5'.repeat(32)];
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(leaksOf(FOREIGN_KEY, FOREIGN_KEY_2, FOREIGN_KEY_3)).toEqual([]);
    await t.session.dispose();
    t.jobs.dispose();
  });
  it('link-key request receipt: accepted, tampered, cross-key, malformed and failing deliveries print no key', async () => {
    const t = setup({ own: A, defaultOnError: true });
    await t.session.syncOverlay(t.group as unknown as MarmotGroup);
    const first = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(40), adminNpub: 'npub1maker' });
    const second = await t.session.createLink({ groupId: GROUP, groupName: 'Club', nonce: nonce(41), adminNpub: 'npub1maker' });
    await Promise.all([first.replication, second.replication]);
    await vi.waitFor(() => expect(t.linkKeyNets.nets).toHaveLength(2));
    const keys = [first.link.privateKey as string, second.link.privateKey as string];
    const [netA, netB] = t.linkKeyNets.nets;
    const pubA = await netA.authSigner.getPublicKey();
    const pubB = await netB.authSigner.getPublicKey();
    netA.emit(buildWrap({ linkPubkey: pubA, nonce: nonce(40), requesterName: 'Rae' }).wrap);
    for (const tamper of ['seal-signature', 'seal-pubkey', 'rumor-id'] as const) netA.emit(buildWrap({ linkPubkey: pubA, nonce: nonce(40), tamper }).wrap);
    netB.emit(buildWrap({ linkPubkey: pubB, nonce: nonce(40) }).wrap);
    netB.emit(buildWrap({ linkPubkey: pubB, nonce: nonce(41), kind: 14 }).wrap);
    // a transport failure whose message carries the key must be reported without it
    netA.fail(Object.assign(new Error(`relay said ${keys[0]}`), { code: 'auth-failed' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(captured.length).toBeGreaterThan(0);
    expect(leaksOf(...keys)).toEqual([]);
    await t.session.dispose();
    t.jobs.dispose();
  });
});
