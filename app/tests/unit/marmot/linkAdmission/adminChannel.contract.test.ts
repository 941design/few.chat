/**
 * AC-CHAN-1, AC-CHAN-2 (second clause), AC-CHAN-5 (message set), AC-HAND-6 (isolation): ONE contract suite run against
 * both implementations of `AdminChannel`: the v1 transport over a scripted `sendInboxRumor` (the mocked relay) and the
 * permanent in-memory double. Passing against both is what lets admission tests use the double.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Rumor } from '@941design/nostr-events/event';
import { ADMIN_MESSAGE_TYPES, MAX_ADMIN_MESSAGE_BYTES, adminMessageByteLength, type AdminChannel, type AdminMessage } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { createAdminChannelTransportV1 } from '@/src/lib/marmot/linkAdmission/adminChannelTransportV1';
import { createFakeAdminNetwork } from './helpers/fakeAdminChannel';
import { sampleMessages } from './helpers/adminMessages';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const C = 'cc'.repeat(32);
const D = 'dd'.repeat(32);
const OUTSIDER = 'ee'.repeat(32);
const G = 'group-1';

interface Delivered { from: string; to: string; groupId: string; message: AdminMessage }

interface Rig {
  admins: Record<string, string[]>;
  channelFor(own: string): AdminChannel;
  /** Successful deliveries, in order. */
  delivered(): Delivered[];
  /** Every delivery attempt, successful or not. */
  attempts(): string[];
  failFor(pubkey: string): void;
  /** Simulates being called from inside a library frame: the inbox send rejects `reentrant`. */
  setInLibraryFrame(on: boolean): void;
  /** While on, the group's admin list cannot be read (the injected lookup rejects / throws). */
  setAdminListUnreadable(on: boolean): void;
}

function v1Rig(): Rig {
  const admins: Record<string, string[]> = {};
  const delivered: Delivered[] = [];
  const attempts: string[] = [];
  const failing = new Set<string>();
  let inFrame = false;
  let unreadable = false;
  const channelFor = (own: string) => createAdminChannelTransportV1({
    ownPubkey: own,
    now: () => 1_700_000_000_000,
    adminsOf: async (groupId) => { if (unreadable) throw new Error('group not held'); return admins[groupId] ?? []; },
    inbox: {
      sendInboxRumor: async ({ to, rumor }: { to: string; rumor: Rumor }) => {
        attempts.push(to);
        if (inFrame) throw Object.assign(new Error('reentrant'), { code: 'reentrant' });
        if (failing.has(to)) return { status: 'failed', reason: 'publish-refused' } as never;
        delivered.push({ from: rumor.pubkey, to, groupId: (JSON.parse(rumor.content) as AdminMessage).groupId, message: JSON.parse(rumor.content) as AdminMessage });
        return { status: 'delivered' } as never;
      },
    },
    onError: () => undefined,
  });
  return { admins, channelFor, delivered: () => delivered, attempts: () => attempts, failFor: (p) => void failing.add(p), setInLibraryFrame: (on) => { inFrame = on; }, setAdminListUnreadable: (on) => { unreadable = on; } };
}

function doubleRig(): Rig {
  const admins: Record<string, string[]> = {};
  let inFrame = false;
  let unreadable = false;
  const net = createFakeAdminNetwork({ adminsOf: (groupId) => { if (unreadable) throw new Error('group not held'); return admins[groupId] ?? []; }, inLibraryFrame: () => inFrame });
  return {
    admins,
    channelFor: (own) => net.channelFor(own),
    delivered: () => net.sent.filter((s) => s.status === 'delivered'),
    attempts: () => net.sent.map((s) => s.to),
    failFor: (p) => net.failFor(p),
    setInLibraryFrame: (on) => { inFrame = on; },
    setAdminListUnreadable: (on) => { unreadable = on; },
  };
}

/** A `link-deleted` message whose JSON is exactly `bytes` UTF-8 bytes long (pad the nonce with ASCII). */
function messageOfBytes(bytes: number): AdminMessage {
  const base = { type: 'link-deleted', groupId: G, nonce: '' } as const;
  const message: AdminMessage = { ...base, nonce: 'x'.repeat(bytes - adminMessageByteLength(base)) };
  expect(adminMessageByteLength(message)).toBe(bytes);
  return message;
}

describe.each([['v1 transport (mocked relay)', v1Rig], ['in-memory double', doubleRig]] as const)('AdminChannel contract: %s', (_name, makeRig) => {
  const sample = sampleMessages(G);

  it('send delivers exactly one message to each current admin except the sender, and none to non-admins (AC-CHAN-1)', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B, C];
    const result = await rig.channelFor(A).send(G, sample['link-sync-request']);

    expect(rig.delivered().map((d) => d.to).sort()).toEqual([B, C]);
    expect(result.outcomes.map((o) => o.recipient).sort()).toEqual([B, C]);
    expect(result.outcomes.every((o) => o.status === 'delivered')).toBe(true);
    expect(rig.delivered().some((d) => d.to === OUTSIDER || d.to === A)).toBe(false);
  });

  it.each(ADMIN_MESSAGE_TYPES)('delivers a %s message intact with its groupId (AC-CHAN-5)', async (type) => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    await rig.channelFor(A).send(G, sample[type]);
    expect(rig.delivered()).toHaveLength(1);
    expect(rig.delivered()[0].message).toEqual(sample[type]);
    expect(rig.delivered()[0].message.type).toBe(type);
    expect(rig.delivered()[0].message.groupId).toBe(G);
  });

  it('sendTo delivers exactly one message to that admin and none to the other admins', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B, C];
    const result = await rig.channelFor(A).sendTo(G, C, sample['link-handover']);
    expect(result).toEqual({ status: 'sent', outcome: { recipient: C, status: 'delivered' } });
    expect(rig.delivered().map((d) => d.to)).toEqual([C]);
  });

  it('sendTo refuses a non-admin recipient: nothing is sent, not even an attempt (AC-CHAN-1)', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    const result = await rig.channelFor(A).sendTo(G, OUTSIDER, sample['link-handover']);
    expect(result).toEqual({ status: 'refused', reason: 'not-admin' });
    expect(rig.attempts()).toEqual([]);
  });

  it('sendTo refuses a recipient who is an admin of another group only', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    rig.admins['other'] = [A, C];
    expect(await rig.channelFor(A).sendTo(G, C, sample['link-handover'])).toEqual({ status: 'refused', reason: 'not-admin' });
    expect(rig.attempts()).toEqual([]);
  });

  it('sendTo refuses the sender itself', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    expect(await rig.channelFor(A).sendTo(G, A, sample['link-sync-request'])).toEqual({ status: 'refused', reason: 'self' });
    expect(rig.attempts()).toEqual([]);
  });

  it('computes recipients from the admin list at each call: a demoted admin stops receiving, a promoted one starts (no stored list)', async () => {
    const rig = makeRig();
    const channel = rig.channelFor(A);
    rig.admins[G] = [A, B, C];
    await channel.send(G, sample['link-deleted']);
    rig.admins[G] = [A, C, D]; // B demoted, D promoted
    await channel.send(G, sample['link-deleted']);
    expect(rig.delivered().map((d) => d.to)).toEqual(expect.arrayContaining([B, C, C, D]));
    expect(rig.delivered().map((d) => d.to).sort()).toEqual([B, C, C, D].sort());
    expect(await channel.sendTo(G, B, sample['link-sync-request'])).toEqual({ status: 'refused', reason: 'not-admin' });
  });

  it('sends to nobody when the sender is the only admin, and reports no outcomes', async () => {
    const rig = makeRig();
    rig.admins[G] = [A];
    expect(await rig.channelFor(A).send(G, sample['link-created'])).toEqual({ outcomes: [] });
    expect(rig.attempts()).toEqual([]);
  });

  it('lowercases pubkeys at the boundary: an upper-case admin list and sender address the lower-case recipients once each', async () => {
    const rig = makeRig();
    rig.admins[G] = [A.toUpperCase(), B.toUpperCase(), B];
    const result = await rig.channelFor(A.toUpperCase()).send(G, sample['link-created']);
    expect(result.outcomes.map((o) => o.recipient)).toEqual([B]);
    expect(rig.delivered().map((d) => d.to)).toEqual([B]);
  });

  it('isolates a failing recipient: the others are still delivered and the call resolves (AC-HAND-6)', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B, C, D];
    rig.failFor(C);
    const result = await rig.channelFor(A).send(G, sample['link-created']);
    expect(rig.delivered().map((d) => d.to).sort()).toEqual([B, D]);
    const byRecipient = Object.fromEntries(result.outcomes.map((o) => [o.recipient, o.status]));
    expect(byRecipient).toEqual({ [B]: 'delivered', [C]: 'failed', [D]: 'delivered' });
  });

  it('reports a failed sendTo as an outcome, not a rejection', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    rig.failFor(B);
    const result = await rig.channelFor(A).sendTo(G, B, sample['link-handover']);
    expect(result).toMatchObject({ status: 'sent', outcome: { recipient: B, status: 'failed' } });
  });

  it('inside a library frame the inbox rejects `reentrant`: send and sendTo resolve with failed outcomes, reason reentrant, nothing delivered', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B, C];
    rig.setInLibraryFrame(true);
    const result = await rig.channelFor(A).send(G, sample['link-created']);
    expect(result.outcomes.map((o) => [o.recipient, o.status, o.reason]).sort()).toEqual([[B, 'failed', 'reentrant'], [C, 'failed', 'reentrant']]);
    const single = await rig.channelFor(A).sendTo(G, B, sample['link-handover']);
    expect(single).toEqual({ status: 'sent', outcome: { recipient: B, status: 'failed', reason: 'reentrant' } });
    expect(rig.delivered()).toEqual([]);
    rig.setInLibraryFrame(false);
    expect((await rig.channelFor(A).sendTo(G, B, sample['link-handover'])).status).toBe('sent');
    expect(rig.delivered().map((d) => d.to)).toEqual([B]);
  });

  it('refuses with admin-list-unavailable and sends nothing when the admin list cannot be read (send and sendTo)', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    rig.setAdminListUnreadable(true);
    expect(await rig.channelFor(A).send(G, sample['link-sync-request'])).toEqual({ outcomes: [], refused: 'admin-list-unavailable' });
    expect(await rig.channelFor(A).sendTo(G, B, sample['link-sync-request'])).toEqual({ status: 'refused', reason: 'admin-list-unavailable' });
    expect(rig.attempts()).toEqual([]);
  });

  it('sendTo rejects a recipient that is not a 64-char hex pubkey, sending nothing', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    await expect(rig.channelFor(A).sendTo(G, 'not-hex', sample['link-sync-request'])).rejects.toThrow(TypeError);
    expect(rig.attempts()).toEqual([]);
  });

  it('refuses a message over MAX_ADMIN_MESSAGE_BYTES for every recipient before any send, and sends one at the bound (AC-CHAN-1)', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B, C];
    const channel = rig.channelFor(A);
    const tooBig = messageOfBytes(MAX_ADMIN_MESSAGE_BYTES + 1);
    const result = await channel.send(G, tooBig);
    expect(result.outcomes.map((o) => [o.recipient, o.status, o.reason]).sort()).toEqual([[B, 'failed', 'message-too-large'], [C, 'failed', 'message-too-large']]);
    expect(await channel.sendTo(G, B, tooBig)).toEqual({ status: 'sent', outcome: { recipient: B, status: 'failed', reason: 'message-too-large' } });
    expect(rig.attempts()).toEqual([]);

    expect((await channel.send(G, messageOfBytes(MAX_ADMIN_MESSAGE_BYTES))).outcomes.map((o) => o.status)).toEqual(['delivered', 'delivered']);
    expect(rig.delivered().map((d) => d.to).sort()).toEqual([B, C]);
  });

  it('rejects a message whose groupId differs from the groupId argument, sending nothing', async () => {
    const rig = makeRig();
    rig.admins[G] = [A, B];
    await expect(rig.channelFor(A).send(G, sampleMessages('other-group')['link-deleted'])).rejects.toThrow(TypeError);
    await expect(rig.channelFor(A).sendTo(G, B, sampleMessages('other-group')['link-deleted'])).rejects.toThrow(TypeError);
    expect(rig.attempts()).toEqual([]);
  });

  it('property: send reaches exactly (admins minus sender) once each; sendTo delivers iff the target is another current admin', async () => {
    const pool = [A, B, C, D, OUTSIDER];
    await fc.assert(fc.asyncProperty(
      fc.subarray(pool), fc.constantFrom(...pool), fc.constantFrom(...pool),
      async (admins, sender, target) => {
        const rig = makeRig();
        rig.admins[G] = admins;
        await rig.channelFor(sender).send(G, sample['link-sync-request']);
        const expected = admins.filter((a) => a !== sender).sort();
        expect(rig.delivered().map((d) => d.to).sort()).toEqual(expected);

        const before = rig.delivered().length;
        const result = await rig.channelFor(sender).sendTo(G, target, sample['link-sync-request']);
        const allowed = admins.includes(target) && target !== sender;
        expect(rig.delivered().length - before).toBe(allowed ? 1 : 0);
        expect(result.status).toBe(allowed ? 'sent' : 'refused');
      },
    ), { numRuns: 60 });
  });
});

describe('in-memory double: the library frame is enforced automatically around every receiver', () => {
  const sample = sampleMessages(G);
  const setup = () => {
    const net = createFakeAdminNetwork({ adminsOf: () => [A, B, C] });
    return net;
  };

  it('a send or sendTo made from inside a receiver reports failed/reentrant and reaches nobody, with no opt-in', async () => {
    const net = setup();
    const results: unknown[] = [];
    net.onReceive(B, async (_from, _message) => {
      results.push(await net.channelFor(B).send(G, sample['link-sync-request']));
      results.push(await net.channelFor(B).sendTo(G, C, sample['link-handover']));
    });
    await net.channelFor(A).sendTo(G, B, sample['link-created']);
    expect(results).toEqual([
      { outcomes: [{ recipient: A, status: 'failed', reason: 'reentrant' }, { recipient: C, status: 'failed', reason: 'reentrant' }] },
      { status: 'sent', outcome: { recipient: C, status: 'failed', reason: 'reentrant' } },
    ]);
    expect(net.sent.filter((s) => s.status === 'delivered').map((s) => s.to)).toEqual([B]);
  });

  it('keeps the frame across an await inside the receiver (the macrotask trap), and does not leak to outside callers', async () => {
    const net = setup();
    let inside: unknown;
    net.onReceive(B, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      inside = await net.channelFor(B).sendTo(G, C, sample['link-deleted']);
    });
    const outer = net.channelFor(A).sendTo(G, B, sample['link-created']);
    // an unrelated caller sending while the receiver is still suspended is NOT in the frame
    expect(await net.channelFor(A).sendTo(G, C, sample['link-deleted'])).toEqual({ status: 'sent', outcome: { recipient: C, status: 'delivered' } });
    await outer;
    expect(inside).toEqual({ status: 'sent', outcome: { recipient: C, status: 'failed', reason: 'reentrant' } });
    expect((await net.channelFor(B).sendTo(G, C, sample['link-deleted'])).status).toBe('sent');
    expect(net.sent.at(-1)).toMatchObject({ from: B, to: C, status: 'delivered' });
  });

  it('the frame ends when the receiver settles: a send detached from it (an unawaited timer) is delivered, not reentrant', async () => {
    // Double only: the v1 rig models the frame as a manual flag, so it cannot express a frame that ends on its own.
    const net = setup();
    let detached: Promise<unknown> = Promise.resolve();
    net.onReceive(B, () => {
      detached = new Promise((resolve) => {
        setTimeout(() => { void net.channelFor(B).sendTo(G, C, sample['link-deleted']).then(resolve); }, 0);
      });
    });
    await net.channelFor(A).sendTo(G, B, sample['link-created']);
    expect(await detached).toEqual({ status: 'sent', outcome: { recipient: C, status: 'delivered' } });
  });
});
