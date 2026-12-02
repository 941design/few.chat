// @vitest-environment node
/**
 * The requester-side receive path of the admission proof (S7; AC-JOIN-2 storage bound, AC-JOIN-3 persistence before
 * matching, hostile input). Real signatures; the outbound store is an injected port so each drop is observable.
 */
import { describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from 'nostr-tools/utils';
import { createAdmissionProofInbound, type AdmissionProofDropReason } from '@/src/lib/marmot/linkAdmission/admissionProofInbound';
import { buildAdmissionProofContent, signAdmissionProof, type AdmissionProof } from '@/src/lib/marmot/linkAdmission/admissionProof';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import type { AdmissionProofStoreOutcome, OutboundJoinRequestConsent } from '@/src/lib/marmot/outboundJoinRequests';

const R = 'b2'.repeat(32);
const APPROVER = 'a1'.repeat(32);
const STRANGER = 'c3'.repeat(32);
const GROUP = 'cd'.repeat(32);
const NONCE = '0123456789abcdef0123456789abcdef';
const sk = generateSecretKey();
const LINK_PRIVATE = bytesToHex(sk);
const LINK_PUBLIC = getPublicKey(sk);
const OTHER_PRIVATE = bytesToHex(generateSecretKey());

const record = (over: Partial<OutboundJoinRequestConsent> = {}): OutboundJoinRequestConsent => ({
  nonce: NONCE, accountPubkey: R, adminPubkeyHex: APPROVER, linkPubkey: LINK_PUBLIC, groupName: 'Club', sentAt: 1_000, ...over,
});
const proofOf = (over: Partial<Parameters<typeof signAdmissionProof>[0]> = {}) =>
  signAdmissionProof({ privateKey: LINK_PRIVATE, nonce: NONCE, requester: R, approver: APPROVER, groupId: GROUP, ...over });
const rumorOf = (content: string, over: Record<string, unknown> = {}) =>
  ({ id: 'r1', pubkey: APPROVER, kind: APP_INBOX_KINDS.admissionProof, created_at: 1, tags: [['p', R]], content, ...over }) as never;

function setup(opts: { record?: OutboundJoinRequestConsent | undefined; addOutcome?: AdmissionProofStoreOutcome; blocked?: string[]; addThrows?: Error; loadThrows?: Error } = {}) {
  const stored: AdmissionProof[] = [];
  const drops: AdmissionProofDropReason[] = [];
  const onStored = vi.fn();
  const rec = 'record' in opts ? opts.record : record();
  const load = vi.fn(async () => { if (opts.loadThrows) throw opts.loadThrows; return rec; });
  const add = vi.fn(async (_a: string, _r: unknown, proof: AdmissionProof) => {
    if (opts.addThrows) throw opts.addThrows;
    const outcome = opts.addOutcome ?? 'stored';
    if (outcome === 'stored') stored.push(proof);
    return outcome;
  });
  const handler = createAdmissionProofInbound({
    ownPubkey: R, isBlockedSponsor: (p) => (opts.blocked ?? []).includes(p), outbound: { load, add }, onStored, onDrop: (r) => void drops.push(r), onError: () => undefined,
  });
  return { handler, stored, drops, onStored, load, add };
}

describe('a genuine proof is persisted, then the correlation is triggered', () => {
  it('stores the proof into the outbound record and calls onStored AFTER the write', async () => {
    const t = setup();
    const order: string[] = [];
    t.add.mockImplementation(async () => { order.push('add'); return 'stored'; });
    t.onStored.mockImplementation(() => void order.push('stored'));
    await t.handler(rumorOf(buildAdmissionProofContent(proofOf())), {} as never);
    expect(order).toEqual(['add', 'stored']);
    expect(t.load).toHaveBeenCalledWith(R, NONCE);
    expect(t.drops).toEqual([]);
  });

  it('hands the normalised proof (exactly the five fields) to the store', async () => {
    const t = setup();
    const proof = proofOf();
    await t.handler(rumorOf(JSON.stringify({ ...proof, privateKey: LINK_PRIVATE })), {} as never);
    expect(Object.keys(t.stored[0]).sort()).toEqual(['approver', 'groupId', 'nonce', 'requester', 'sig']);
    expect(JSON.stringify(t.stored[0])).not.toContain(LINK_PRIVATE);
  });
});

describe('every hostile or foreign input is dropped silently and stores nothing', () => {
  const good = () => buildAdmissionProofContent(proofOf());
  it.each<[string, () => ReturnType<typeof setup>, string | (() => string), Record<string, unknown>, AdmissionProofDropReason]>([
    ['wrong kind', () => setup(), good, { kind: 21064 }, 'wrong-kind'],
    ['author is not a pubkey', () => setup(), good, { pubkey: 'zz' }, 'bad-author'],
    ['author is the own account', () => setup(), () => buildAdmissionProofContent(proofOf({ approver: R })), { pubkey: R }, 'bad-author'],
    ['blocked sender', () => setup({ blocked: [APPROVER] }), good, {}, 'blocked'],
    ['not JSON', () => setup(), '{"nonce":', {}, 'malformed'],
    ['content over the byte bound', () => setup(), () => JSON.stringify({ ...proofOf(), pad: 'x'.repeat(2000) }), {}, 'malformed'],
    ['proof names another requester', () => setup(), () => buildAdmissionProofContent(proofOf({ requester: STRANGER })), {}, 'wrong-requester'],
    ['seal author differs from the proof approver (a relayed proof)', () => setup(), good, { pubkey: STRANGER }, 'author-not-approver'],
    ['no outbound request of that nonce', () => setup({ record: undefined }), good, {}, 'no-request'],
    ['outbound record of another account', () => setup({ record: record({ accountPubkey: STRANGER }) }), good, {}, 'no-request'],
    ['an admin= send holds no link key', () => setup({ record: record({ linkPubkey: undefined }) }), good, {}, 'no-link-key'],
    ['signature by another key', () => setup(), () => buildAdmissionProofContent(proofOf({ privateKey: OTHER_PRIVATE })), {}, 'bad-signature'],
    ['the record carries a different link key', () => setup({ record: record({ linkPubkey: getPublicKey(generateSecretKey()) }) }), good, {}, 'bad-signature'],
    ['a fabricated signature', () => setup(), () => JSON.stringify({ ...proofOf(), sig: 'ab'.repeat(64) }), {}, 'bad-signature'],
  ])('%s', async (_name, build, content, over, reason) => {
    const t = build();
    await t.handler(rumorOf(typeof content === 'function' ? content() : content, over), {} as never);
    expect(t.drops).toEqual([reason]);
    expect(t.add).not.toHaveBeenCalled();
    expect(t.stored).toEqual([]);
    expect(t.onStored).not.toHaveBeenCalled();
  });

  it('a duplicate or unavailable outcome from the store does not trigger the correlation', async () => {
    for (const outcome of ['duplicate', 'unavailable'] as const) {
      const t = setup({ addOutcome: outcome });
      await t.handler(rumorOf(buildAdmissionProofContent(proofOf())), {} as never);
      expect(t.drops).toEqual([outcome]);
      expect(t.onStored).not.toHaveBeenCalled();
    }
  });

  it('never logs: the default drop path writes nothing to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const handler = createAdmissionProofInbound({ ownPubkey: R, isBlockedSponsor: () => false, outbound: { load: async () => undefined, add: async () => 'stored' }, onStored: () => undefined });
    await handler(rumorOf('garbage'), {} as never);
    await handler(rumorOf(buildAdmissionProofContent(proofOf())), {} as never);
    for (const spy of spies) { expect(spy).not.toHaveBeenCalled(); spy.mockRestore(); }
  });
});

describe('a local storage failure rejects so the library redelivers; it is never swallowed', () => {
  it('a failing add rejects and does not trigger the correlation', async () => {
    const t = setup({ addThrows: new Error('idb write failed') });
    await expect(t.handler(rumorOf(buildAdmissionProofContent(proofOf())), {} as never)).rejects.toThrow('idb write failed');
    expect(t.onStored).not.toHaveBeenCalled();
  });

  it('a failing load rejects', async () => {
    const t = setup({ loadThrows: new Error('idb read failed') });
    await expect(t.handler(rumorOf(buildAdmissionProofContent(proofOf())), {} as never)).rejects.toThrow('idb read failed');
  });
});

describe('construction', () => {
  const ports = { isBlockedSponsor: () => false, outbound: { load: async () => undefined, add: async () => 'stored' as const }, onStored: () => undefined };
  it.each(['isBlockedSponsor', 'onStored'])('requires %s', (name) => {
    expect(() => createAdmissionProofInbound({ ownPubkey: R, ...ports, [name]: undefined } as never)).toThrow(TypeError);
  });
  it('requires outbound.load / outbound.add and a hex own pubkey', () => {
    expect(() => createAdmissionProofInbound({ ownPubkey: R, ...ports, outbound: { load: async () => undefined } } as never)).toThrow(TypeError);
    expect(() => createAdmissionProofInbound({ ownPubkey: R, ...ports, outbound: { add: async () => 'stored' } } as never)).toThrow(TypeError);
    expect(() => createAdmissionProofInbound({ ownPubkey: 'nope', ...ports } as never)).toThrow(TypeError);
  });
});
