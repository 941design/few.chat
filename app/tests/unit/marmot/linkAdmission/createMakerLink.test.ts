/**
 * S1 maker creation path (AC-KEY-1, AC-KEY-2, AC-KEY-4). Runs the REAL link-records store over fake-indexeddb
 * and the real link-key signing; only the relay publish port is scripted (it is the module's injected seam).
 * AC-KEY-4's assertions are state-discriminating: a creation path that forgot to pass privateKey or relays into
 * `buildNewInviteLink` leaves them undefined on the persisted record and these tests fail.
 */
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyEvent } from 'nostr-tools/pure';
import type { NostrEvent } from '@941design/nostr-events/event';
import { createMakerLink, LinkPersistError } from '@/src/lib/marmot/linkAdmission/createMakerLink';
import { generateLinkKeyPair, LinkKeyPublishError, parseLinkKeyParam, type LinkKeyPublish } from '@/src/lib/marmot/linkAdmission/linkKey';
import type { InviteLink, LinkInsertOutcome } from '@/src/lib/marmot/inviteLinkStorage';

type Store = typeof import('@/src/lib/marmot/inviteLinkStorage');
let store: Store;

const MAKER = 'AB'.repeat(32); // mixed case on purpose: the record must lowercase it
const MAKER_NPUB = 'npub1maker';
const RELAYS = ['wss://r1.example', 'wss://r2.example'];
const NONCE = 'a'.repeat(32);

async function loadStore(): Promise<Store> {
  vi.resetModules(); // a page reload: fresh module state, same IndexedDB
  return import('@/src/lib/marmot/inviteLinkStorage');
}

beforeEach(async () => {
  store = await loadStore();
  await store.clearAllInviteLinks();
});

function relay(ackOn: number[] = [1]) {
  const published: NostrEvent[] = [];
  const order: string[] = [];
  const publish: LinkKeyPublish = async (relays, event) => {
    published.push(event);
    order.push('publish');
    const ok = ackOn.includes(published.length);
    return Object.fromEntries(relays.map((r) => [r, { ok }]));
  };
  return { publish, published, order };
}

const noSleep = { sleep: async () => undefined };

function params(over: Partial<Parameters<typeof createMakerLink>[0]> = {}) {
  const r = relay();
  const keyPair = generateLinkKeyPair();
  return {
    r,
    keyPair,
    args: {
      nonce: NONCE, groupId: 'g1', groupName: 'Club', ownerPubkey: MAKER, adminNpub: MAKER_NPUB, keyPair, relays: RELAYS,
      createdAt: 1_700_000_000_000, publish: r.publish, persist: (link: InviteLink) => store.insertLinkRecordIfAbsent(link), publishOptions: noSleep,
      ...over,
    },
  };
}

describe('AC-KEY-4: the persisted maker record carries the key, relay set and maker pubkey, and survives reload', () => {
  it('stores groupId, nonce, createdAt, expiresAt, privateKey, relays and makerPubkey', async () => {
    const { args, keyPair } = params();
    await createMakerLink(args);

    const reloaded = await loadStore();
    const record = await reloaded.getInviteLink(NONCE);
    expect(record).toMatchObject({
      groupId: 'g1', nonce: NONCE, createdAt: 1_700_000_000_000, expiresAt: 1_700_000_000_000 + reloaded.DAY_MS,
      privateKey: keyPair.privateKey, relays: RELAYS, makerPubkey: MAKER.toLowerCase(), ownerPubkey: MAKER,
    });
  });

  it('the persisted private key belongs to the public key in the URL (the record and the link agree)', async () => {
    const { args, keyPair } = params();
    const { url } = await createMakerLink(args);
    const record = await (await loadStore()).getInviteLink(NONCE);
    expect(record?.privateKey).toBe(keyPair.privateKey);
    expect(parseLinkKeyParam(new URL(url).searchParams.get('key'))).toBe(keyPair.publicKey);
  });
});

describe('AC-KEY-1: fresh key per link, URL carries key= beside join, name and admin', () => {
  it('two links created back to back have different public keys, and each URL carries its own', async () => {
    const a = params({ nonce: 'a'.repeat(32) });
    const b = params({ nonce: 'b'.repeat(32) });
    const [ua, ub] = [await createMakerLink(a.args), await createMakerLink(b.args)];
    const [ka, kb] = [ua, ub].map(({ url }) => new URL(url).searchParams.get('key'));
    expect(ka).toBe(a.keyPair.npub);
    expect(kb).toBe(b.keyPair.npub);
    expect(ka).not.toBe(kb);
    const q = new URL(ua.url).searchParams;
    expect([...q.keys()].sort()).toEqual(['admin', 'join', 'key', 'name', 'relay']);
    expect(q.get('join')).toBe('a'.repeat(32));
    expect(q.get('admin')).toBe(MAKER_NPUB);
    expect(q.get('name')).toBe('Club');
  });

  it('the URL never contains the private key', async () => {
    const { args, keyPair } = params();
    const { url } = await createMakerLink(args);
    expect(url).not.toContain(keyPair.privateKey);
    expect(url).not.toMatch(/nsec1/);
  });
});

describe('AC-KEY-2: reachable before shown; fail visibly with no record and no URL otherwise', () => {
  it('publishes a link-key-signed 10050 whose tags are exactly the stored relay set, BEFORE the record is persisted', async () => {
    const r = relay();
    const persisted: InviteLink[] = [];
    const { args, keyPair } = params({
      publish: r.publish,
      persist: async (link) => { r.order.push('persist'); persisted.push(link); return 'inserted' as const; },
    });
    await createMakerLink(args);
    expect(r.order).toEqual(['publish', 'persist']);
    const [event] = r.published;
    expect(event.kind).toBe(10050);
    expect(event.pubkey).toBe(keyPair.publicKey);
    expect(event.content).toBe('');
    expect(event.tags).toEqual(RELAYS.map((u) => ['relay', u]));
    expect(verifyEvent(event)).toBe(true);
    expect(persisted[0].relays).toEqual(event.tags.map(([, u]) => u));
  });

  it('no relay ever acks: rejects with LinkKeyPublishError, persists nothing, returns no URL', async () => {
    const r = relay([]);
    const persist = vi.fn(async () => 'inserted' as const);
    const { args } = params({ publish: r.publish, persist });
    await expect(createMakerLink(args)).rejects.toBeInstanceOf(LinkKeyPublishError);
    expect(persist).not.toHaveBeenCalled();
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
    expect(r.published.length).toBeGreaterThan(1); // it retried
  });

  it('the first ack may arrive on a retry: the URL is returned only after it, and the same event was re-sent', async () => {
    const r = relay([3]);
    const { args } = params({ publish: r.publish });
    const { url } = await createMakerLink(args);
    expect(r.published).toHaveLength(3);
    expect(new Set(r.published.map((e) => e.id)).size).toBe(1);
    expect(url).toContain('key=');
    expect(await store.getInviteLink(NONCE)).toBeDefined();
  });

  it('uses a relay that acknowledged the link as the URL bootstrap hint', async () => {
    const { args } = params({
      publish: async ([first, second]) => ({ [first]: { ok: false }, [second]: { ok: true } }),
    });
    const { url } = await createMakerLink(args);
    expect(new URL(url).searchParams.getAll('relay')).toEqual([RELAYS[1]]);
  });

  it('prefers an acknowledged public relay to an acknowledged private relay', async () => {
    const publicRelay = 'wss://relay.example.com';
    const { args } = params({ relays: ['ws://localhost:7777', publicRelay] });
    const { url } = await createMakerLink(args);
    expect(new URL(url).searchParams.get('relay')).toBe(publicRelay);
  });

  it('a persist failure after the ack yields no URL either', async () => {
    const { args } = params({ persist: async () => { throw new Error('idb down'); } });
    await expect(createMakerLink(args)).rejects.toThrow('idb down');
  });

  it('no URL exists before the ack: while the publish is unresolved the call stays pending and nothing is persisted', async () => {
    let release: (() => void) | undefined;
    const persist = vi.fn(async () => 'inserted' as const);
    const publish: LinkKeyPublish = (relays) => new Promise((resolveAck) => {
      release = () => resolveAck(Object.fromEntries(relays.map((r) => [r, { ok: true }])));
    });
    const { args } = params({ publish, persist });
    let settled = false;
    const done = createMakerLink(args).then((v) => { settled = true; return v; });
    await vi.waitFor(() => expect(release).toBeDefined());
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    release!();
    expect((await done).url).toContain('key=');
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('stores the published 10050 id on the record', async () => {
    const { args, r } = params();
    const { link } = await createMakerLink(args);
    expect(link.relayListEventId).toBe(r.published[0].id);
    expect((await store.getInviteLink(NONCE))?.relayListEventId).toBe(r.published[0].id);
  });

  it('an empty relay set is refused before anything is published', async () => {
    const r = relay();
    const { args } = params({ publish: r.publish, relays: [] });
    await expect(createMakerLink(args)).rejects.toThrow(TypeError);
    expect(r.published).toEqual([]);
  });
});

describe('persist is insert-only: a non-inserted outcome yields no URL', () => {
  it('a nonce collision with an existing record rejects, returns no URL and leaves the existing record untouched', async () => {
    const first = params();
    await createMakerLink(first.args);
    const before = await store.getInviteLink(NONCE);

    const second = params(); // same nonce, a different key
    const error = await createMakerLink(second.args).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(LinkPersistError);
    expect((error as LinkPersistError).outcome).toBe('exists-conflict');
    expect(await store.getInviteLink(NONCE)).toEqual(before);
    expect((await store.getInviteLink(NONCE))?.privateKey).toBe(first.keyPair.privateKey);
  });

  it('a session-bound allowed() that refuses (session gone) rejects with not-allowed and stores nothing', async () => {
    const { args } = params({ persist: (link: InviteLink) => store.insertLinkRecordIfAbsent(link, () => false) });
    const error = await createMakerLink(args).then(() => undefined, (e: unknown) => e);
    expect((error as LinkPersistError).outcome).toBe('not-allowed');
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
  });
});

describe('an orphaned 10050 is cleaned up when the record is not stored', () => {
  async function failing(persist: (link: InviteLink) => Promise<LinkInsertOutcome>) {
    const r = relay([1, 2]); // the 10050, then its cleanup deletion
    const { args, keyPair } = params({ persist, publish: r.publish });
    const error = await createMakerLink(args).then(() => undefined, (e: unknown) => e);
    return { error, r, keyPair };
  }
  const expectCleanup = (r: ReturnType<typeof relay>, keyPair: { publicKey: string }) => {
    expect(r.published).toHaveLength(2);
    const [list, deletion] = r.published;
    expect(deletion.kind).toBe(5);
    expect(deletion.pubkey).toBe(keyPair.publicKey);
    expect(deletion.tags).toContainEqual(['a', `10050:${keyPair.publicKey}:`]);
    expect(deletion.tags).toContainEqual(['e', list.id]);
    expect(verifyEvent(deletion)).toBe(true);
  };

  it('persist throws: a deletion is published from the in-memory key and the original error is rethrown', async () => {
    const { error, r, keyPair } = await failing(async () => { throw new Error('idb down'); });
    expect((error as Error).message).toBe('idb down');
    expectCleanup(r, keyPair);
  });

  it.each(['not-allowed', 'exists-conflict'] as const)('outcome %s: deletion published, LinkPersistError rethrown', async (outcome) => {
    const { error, r, keyPair } = await failing(async () => outcome);
    expect((error as LinkPersistError).outcome).toBe(outcome);
    expectCleanup(r, keyPair);
  });

  it('outcome exists-same publishes NO deletion: the same key is already stored, deleting would kill the live link (N-S1a)', async () => {
    const first = params();
    await createMakerLink(first.args);
    expect(first.r.published).toHaveLength(1);
    const stored = await store.getInviteLink(NONCE);

    // The same call again (same nonce, same key): the record exists, so the link is live and its 10050 must stay.
    const second = params({ keyPair: first.keyPair });
    const error = await createMakerLink(second.args).then(() => undefined, (e: unknown) => e);
    expect((error as LinkPersistError).outcome).toBe('exists-same');
    expect(second.r.published.map((event) => event.kind)).toEqual([10050]);
    expect(await store.getInviteLink(NONCE)).toEqual(stored);
  });

  it('a failing cleanup publish never masks the original error', async () => {
    const r = relay([1]); // only the first publish (the 10050) acks
    const { args } = params({ publish: r.publish, persist: async () => 'not-allowed' as const });
    const error = await createMakerLink(args).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(LinkPersistError);
  });

  it('a stored link triggers no deletion', async () => {
    const { args, r } = params();
    await createMakerLink(args);
    expect(r.published).toHaveLength(1);
  });
});

describe('the maker never creates a relay set the co-admin receive path would reject', () => {
  it('a relay URL over the shared 512-character limit is refused before anything is published', async () => {
    const tooLong = `wss://${'a'.repeat(store.MAX_REPLICATED_RELAY_URL_LENGTH)}.example`;
    expect(tooLong.length).toBeGreaterThan(store.MAX_REPLICATED_RELAY_URL_LENGTH);
    const r = relay();
    const { args } = params({ publish: r.publish, relays: [...RELAYS, tooLong] });
    await expect(createMakerLink(args)).rejects.toThrow(TypeError);
    expect(r.published).toEqual([]);
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
  });

  it('whatever the maker stores is accepted by buildReplicatedLinkRecord (one shared rule)', async () => {
    const { args, keyPair } = params({ relays: ['  wss://r1.example/  ', 'wss://r1.example', 'ws://r2.example:7777'] });
    const { link } = await createMakerLink(args);
    expect(link.relays).toEqual(['wss://r1.example', 'ws://r2.example:7777']);
    const replicated = store.buildReplicatedLinkRecord({
      nonce: link.nonce, groupId: link.groupId, createdAt: link.createdAt, expiresAt: link.expiresAt,
      privateKey: keyPair.privateKey, relays: link.relays, makerPubkey: MAKER.toLowerCase(),
      receiverPubkey: 'cd'.repeat(32), receivedAt: link.createdAt,
    } as Parameters<Store['buildReplicatedLinkRecord']>[0]);
    expect(replicated).not.toBeNull();
  });
});

describe('the real maker UI uses the session action (no direct bypass)', () => {
  const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const source = strip(readFileSync(resolve(__dirname, '../../../../src/components/groups/GenerateInviteLinkModal.tsx'), 'utf8'));
  const at = (re: RegExp) => {
    const m = re.exec(source);
    expect(m, `missing ${re}`).not.toBeNull();
    return m!.index;
  };

  it('GenerateInviteLinkModal creates links only through the session action; it holds no key, relay or publish port', () => {
    expect(source).toMatch(/createInviteLink\(\{/);
    expect(source).not.toMatch(/createMakerLink|insertLinkRecordIfAbsent|createInviteLinkIfAbsent|buildNewInviteLink|buildInviteUrl|generateLinkKeyPair|linkRelaySet|publishLinkKeyEvent|privateKey/);
  });

  it('asks decideLinkCreation with the current guard, marks startedNonce only after a non-skip, before the action', () => {
    const decide = at(/decideLinkCreation\(\{[^}]*startedNonce:\s*startedNonce\.current\b[^}]*\}\)/s);
    const skipReturn = at(/decision\.action === 'skip'[^;\n]*return;/);
    const mark = at(/startedNonce\.current\s*=\s*nonce;/);
    const create = at(/createInviteLink\(\{/);
    expect(decide).toBeLessThan(skipReturn);
    expect(skipReturn).toBeLessThan(mark);
    expect(mark).toBeLessThan(create);
    expect(source).toMatch(/const startedNonce = useRef\(''\);/);
    expect(source.match(/startedNonce\.current\s*=/g)).toHaveLength(1);
  });

  it('the creation guard is cleared on unmount (N-S1b): a mounted ref feeds the persist gate and is lowered by the effect cleanup', () => {
    expect(source).toMatch(/mounted\.current\s*=\s*true;\s*return \(\) => \{ mounted\.current = false; \};/);
    expect(source).toMatch(/isLinkCreationStillAllowed\(\s*\{[^}]*mounted:\s*mounted\.current[^}]*\}/s);
  });

  it('surfaces a publish failure: LinkKeyPublishError (incl. an empty relay set) sets publishError, and the alert renders it', () => {
    expect(source).toMatch(/error instanceof LinkKeyPublishError\)\s*setPublishError\(true\);\s*else setSaveError\(true\)/);
    expect(source).toMatch(/\{publishError && \(\s*<Alert[^>]*data-testid="invite-link-publish-error"[^>]*>[\s\S]*?copy\.groups\.inviteLinkPublishError[\s\S]*?<\/Alert>/);
  });
});
