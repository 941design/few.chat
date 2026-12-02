/**
 * The v1 transport's own behaviour beyond the shared contract: the rumor it hands the library, fail-closed admin-list
 * handling, rejection mapping, concurrency isolation, dependency validation, and that nothing it logs carries a message.
 */
import { describe, expect, it, vi } from 'vitest';
import { getEventHash } from 'nostr-tools/pure';
import type { Rumor } from '@941design/nostr-events/event';
import { APP_INBOX_KINDS } from '@/src/lib/marmot/kinds';
import { MAX_ADMIN_MESSAGE_BYTES, adminMessageByteLength, type AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { ADMIN_CHANNEL_RUMOR_KIND, createAdminChannelTransportV1, type AdminChannelTransportV1Deps } from '@/src/lib/marmot/linkAdmission/adminChannelTransportV1';
import { createAdminsOf } from '@/src/lib/marmot/linkAdmission/linkAdmissionService';
import { SAMPLE_LINK_PRIVATE_KEY, sampleMessages } from './helpers/adminMessages';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const C = 'cc'.repeat(32);
const G = 'group-1';
const NOW = 1_700_000_123_456;

type SendInput = { to: string; rumor: Rumor };
const delivered = { status: 'delivered' } as never;

function setup(over: { adminsOf?: (g: string) => Promise<readonly string[]>; sendInboxRumor?: (i: SendInput) => Promise<never>; onError?: (i: { reason: string; status: string }) => void } = {}) {
  const calls: SendInput[] = [];
  const sendInboxRumor = vi.fn(async (input: SendInput) => { calls.push(input); return over.sendInboxRumor ? over.sendInboxRumor(input) : delivered; });
  const channel = createAdminChannelTransportV1({
    ownPubkey: A,
    now: () => NOW,
    adminsOf: over.adminsOf ?? (async () => [A, B, C]),
    inbox: { sendInboxRumor: sendInboxRumor as never },
    onError: over.onError ?? (() => undefined),
  });
  return { channel, calls, sendInboxRumor };
}

describe('the rumor handed to the library inbox', () => {
  it('is an addressed app-inbox rumor: kind 21065, author = sender, one p tag = recipient, canonical id, content = the message JSON', async () => {
    const { channel, calls } = setup();
    const message = sampleMessages(G)['link-created'];
    await channel.sendTo(G, B, message);

    expect(calls).toHaveLength(1);
    const { to, rumor } = calls[0];
    expect(to).toBe(B);
    expect(rumor.kind).toBe(APP_INBOX_KINDS.adminChannel);
    expect(ADMIN_CHANNEL_RUMOR_KIND).toBe(21065);
    expect(rumor.pubkey).toBe(A);
    expect(rumor.tags).toEqual([['p', B]]);
    expect(rumor.created_at).toBe(Math.floor(NOW / 1000));
    expect(rumor.id).toBe(getEventHash({ pubkey: rumor.pubkey, created_at: rumor.created_at, kind: rumor.kind, tags: rumor.tags, content: rumor.content }));
    expect(JSON.parse(rumor.content)).toEqual(message);
  });

  it('send produces one distinct rumor per recipient, each addressed only to its recipient', async () => {
    const { channel, calls } = setup();
    await channel.send(G, sampleMessages(G)['link-deleted']);
    expect(calls.map((c) => c.to).sort()).toEqual([B, C]);
    expect(calls.map((c) => c.rumor.tags)).toEqual(expect.arrayContaining([[['p', B]], [['p', C]]]));
    expect(new Set(calls.map((c) => c.rumor.id)).size).toBe(2);
  });
});

describe('fail closed on the admin list', () => {
  it('send sends nothing and reports admin-list-unavailable when the list cannot be read', async () => {
    const onError = vi.fn();
    const { channel, sendInboxRumor } = setup({ adminsOf: async () => { throw new Error('group state corrupt'); }, onError });
    expect(await channel.send(G, sampleMessages(G)['link-sync-request'])).toEqual({ outcomes: [], refused: 'admin-list-unavailable' });
    expect(sendInboxRumor).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith({ reason: 'admin-list-unavailable', status: 'refused' });
  });

  it('sendTo refuses with admin-list-unavailable and sends nothing', async () => {
    const { channel, sendInboxRumor } = setup({ adminsOf: async () => { throw new Error('boom'); } });
    expect(await channel.sendTo(G, B, sampleMessages(G)['link-sync-request'])).toEqual({ status: 'refused', reason: 'admin-list-unavailable' });
    expect(sendInboxRumor).not.toHaveBeenCalled();
  });

  it('ignores malformed entries in the admin list instead of addressing them', async () => {
    const { channel, calls } = setup({ adminsOf: async () => [A, B, 'not-a-pubkey', '', undefined as never] });
    await channel.send(G, sampleMessages(G)['link-sync-request']);
    expect(calls.map((c) => c.to)).toEqual([B]);
  });
});

describe('delivery outcomes (AC-HAND-6)', () => {
  it('maps a library rejection to a failed outcome with its error code as reason, and a retryable one to retryable', async () => {
    const { channel } = setup({
      sendInboxRumor: async ({ to }) => {
        if (to === B) throw Object.assign(new Error('x'), { code: 'reentrant' });
        return { status: 'retryable', reason: 'no-inbox-relays' } as never;
      },
    });
    const result = await channel.send(G, sampleMessages(G)['link-sync-request']);
    expect(Object.fromEntries(result.outcomes.map((o) => [o.recipient, o]))).toEqual({
      [B]: { recipient: B, status: 'failed', reason: 'reentrant' },
      [C]: { recipient: C, status: 'retryable', reason: 'no-inbox-relays' },
    });
  });

  it('a recipient that never settles does not delay the others: every recipient is attempted before any settles', async () => {
    let release!: () => void;
    const hang = new Promise<never>((resolve) => { release = () => resolve(delivered); });
    const { channel, calls } = setup({ sendInboxRumor: ({ to }) => (to === B ? hang : Promise.resolve(delivered)) });
    const pending = channel.send(G, sampleMessages(G)['link-deleted']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.map((c) => c.to).sort()).toEqual([B, C]); // C was attempted while B is still hanging
    release();
    expect((await pending).outcomes.map((o) => o.status)).toEqual(['delivered', 'delivered']);
  });

  it('never passes message content, the link private key or a recipient to onError', async () => {
    const seen: unknown[] = [];
    const { channel } = setup({
      sendInboxRumor: async () => ({ status: 'failed', reason: 'publish-refused' }) as never,
      onError: (info) => void seen.push(info),
    });
    await channel.send(G, sampleMessages(G)['link-created']);
    expect(seen.length).toBeGreaterThan(0);
    const logged = JSON.stringify(seen);
    expect(logged).not.toContain(SAMPLE_LINK_PRIVATE_KEY);
    expect(logged).not.toContain(B);
    expect(logged).not.toContain(G);
  });

  it('the default logger writes only a reason code: no key, no recipient, no group', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const channel = createAdminChannelTransportV1({
        ownPubkey: A, now: () => NOW, adminsOf: async () => [A, B],
        inbox: { sendInboxRumor: (async () => ({ status: 'failed', reason: 'publish-refused' })) as never },
      });
      await channel.send(G, sampleMessages(G)['link-created']);
      expect(spy).toHaveBeenCalled();
      const printed = JSON.stringify(spy.mock.calls);
      expect(printed).toContain('publish-refused');
      for (const secret of [SAMPLE_LINK_PRIVATE_KEY, B, G]) expect(printed).not.toContain(secret);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('message size bound', () => {
  const ofBytes = (bytes: number): AdminMessage => {
    const base = { type: 'link-deleted', groupId: G, nonce: '' } as const;
    return { ...base, nonce: 'x'.repeat(bytes - adminMessageByteLength(base)) };
  };

  it('counts UTF-8 bytes of the serialised message, not characters', () => {
    const ascii = { type: 'link-deleted', groupId: G, nonce: 'ab' } as const;
    const wide = { type: 'link-deleted', groupId: G, nonce: '\u00e9\u20ac' } as const; // 2 + 3 bytes for 2 chars
    expect(adminMessageByteLength(wide) - adminMessageByteLength(ascii)).toBe(3);
  });

  it('send refuses an oversize message for every recipient with message-too-large, before any send, without throwing', async () => {
    const onError = vi.fn();
    const { channel, sendInboxRumor } = setup({ onError });
    const result = await channel.send(G, ofBytes(MAX_ADMIN_MESSAGE_BYTES + 1));
    expect(result.outcomes.map((o) => [o.recipient, o.status, o.reason]).sort()).toEqual([[B, 'failed', 'message-too-large'], [C, 'failed', 'message-too-large']]);
    expect(sendInboxRumor).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith({ reason: 'message-too-large', status: 'failed' });
  });

  it('sendTo refuses an oversize message with a failed outcome, and still refuses a non-admin first', async () => {
    const { channel, sendInboxRumor } = setup();
    const big = ofBytes(MAX_ADMIN_MESSAGE_BYTES + 1);
    expect(await channel.sendTo(G, B, big)).toEqual({ status: 'sent', outcome: { recipient: B, status: 'failed', reason: 'message-too-large' } });
    expect(await channel.sendTo(G, 'dd'.repeat(32), big)).toEqual({ status: 'refused', reason: 'not-admin' });
    expect(sendInboxRumor).not.toHaveBeenCalled();
  });

  it('sends a message of exactly MAX_ADMIN_MESSAGE_BYTES', async () => {
    const { channel, calls } = setup();
    const result = await channel.send(G, ofBytes(MAX_ADMIN_MESSAGE_BYTES));
    expect(result.outcomes.map((o) => o.status)).toEqual(['delivered', 'delivered']);
    expect(calls).toHaveLength(2);
  });

  it('the worst-case escaped rumor of a maximal message stays within the 28672-byte rumor budget the constant is derived from', async () => {
    // Every character a quote: the message JSON escapes it once, the rumor content again (2 -> 4 bytes per character).
    const base = { type: 'link-deleted', groupId: G, nonce: '' } as const;
    const room = MAX_ADMIN_MESSAGE_BYTES - adminMessageByteLength(base);
    const message: AdminMessage = { ...base, nonce: '"'.repeat(Math.floor(room / 2)) };
    expect(adminMessageByteLength(message)).toBeLessThanOrEqual(MAX_ADMIN_MESSAGE_BYTES);
    const { channel, calls } = setup();
    await channel.sendTo(G, B, message);
    expect(new TextEncoder().encode(JSON.stringify(calls[0].rumor)).length).toBeLessThanOrEqual(28_672);
  });
});

describe('input validation', () => {
  it('rejects an unknown message type and an empty groupId before any lookup or send', async () => {
    const adminsOf = vi.fn(async () => [A, B]);
    const { channel, sendInboxRumor } = setup({ adminsOf });
    await expect(channel.send(G, { type: 'link-teleported', groupId: G } as never)).rejects.toThrow(TypeError);
    await expect(channel.send('', { type: 'link-deleted', groupId: '', nonce: 'n' })).rejects.toThrow(TypeError);
    await expect(channel.sendTo(G, 'not-hex', sampleMessages(G)['link-deleted'])).rejects.toThrow(TypeError);
    expect(adminsOf).not.toHaveBeenCalled();
    expect(sendInboxRumor).not.toHaveBeenCalled();
  });

  it.each([
    ['inbox.sendInboxRumor', { inbox: {} }],
    ['adminsOf', { adminsOf: undefined }],
    ['now', { now: undefined }],
    ['ownPubkey', { ownPubkey: 'short' }],
  ])('construction fails loudly without %s', (name, over) => {
    const base: AdminChannelTransportV1Deps = { ownPubkey: A, now: () => NOW, adminsOf: async () => [] as string[], inbox: { sendInboxRumor: (async () => delivered) as never } };
    expect(() => createAdminChannelTransportV1({ ...base, ...over } as never)).toThrow(new RegExp(name.replace('.', '\\.')));
  });
});

describe('the production adminsOf over a group that LISTS an admin who holds no leaf (privacy: link private keys)', () => {
  // `admins` is the raw listed list; `activeAdmins()` only the listed admins that still hold a leaf. C is listed, leafless.
  const group = { admins: [A, B, C], activeAdmins: () => [A, B] };
  const listedWithoutLeaf = () => setup({ adminsOf: createAdminsOf(() => group) });

  it('send addresses the active admins only: nothing is gift-wrapped to the leafless listed admin', async () => {
    const { channel, calls } = listedWithoutLeaf();
    const result = await channel.send(G, sampleMessages(G)['link-created']);
    expect(calls.map((c) => c.to)).toEqual([B]);
    expect(result.outcomes.map((o) => o.recipient)).toEqual([B]);
  });

  it('sendTo refuses the leafless listed admin as not-admin and sends nothing', async () => {
    const { channel, sendInboxRumor } = listedWithoutLeaf();
    await expect(channel.sendTo(G, C, sampleMessages(G)['link-created'])).resolves.toEqual({ status: 'refused', reason: 'not-admin' });
    expect(sendInboxRumor).not.toHaveBeenCalled();
  });

  it('sendTo still reaches an active admin', async () => {
    const { channel, calls } = listedWithoutLeaf();
    await expect(channel.sendTo(G, B, sampleMessages(G)['link-created'])).resolves.toMatchObject({ status: 'sent' });
    expect(calls.map((c) => c.to)).toEqual([B]);
  });
});
