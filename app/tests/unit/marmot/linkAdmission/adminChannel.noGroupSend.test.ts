/**
 * NOTE: this file proves the transport's own send path never calls `group.send`. The real-flow evidence for AC-CHAN-3
 * (admission flows composed over the real group, inbox and receive path) is carried by S13.
 *
 * AC-CHAN-3: admin-channel messages are never MLS application messages. A spy on the group send path (`group.send`)
 * records zero calls across every admin-channel flow: create, delete, resolve, handover, sync, forward. The group is
 * the live source of the admin list, so the flows genuinely run against it; each flow is shown to have delivered.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Rumor } from '@941design/nostr-events/event';
import { ADMIN_MESSAGE_TYPES, type AdminMessageType } from '@/src/lib/marmot/linkAdmission/adminChannel';
import { createAdminChannelTransportV1 } from '@/src/lib/marmot/linkAdmission/adminChannelTransportV1';
import { createGroupSendSpy } from './helpers/groupSendSpy';
import { sampleMessages } from './helpers/adminMessages';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const C = 'cc'.repeat(32);
const G = 'group-1';

/** The flow each message type belongs to (the six AC-CHAN-3 names). */
const FLOW: Record<AdminMessageType, string> = {
  'link-created': 'create',
  'link-deleted': 'delete',
  'request-resolved': 'resolve',
  'link-handover': 'handover',
  'link-sync-request': 'sync',
  'request-forwarded': 'forward',
};

function rig() {
  const spy = createGroupSendSpy();
  const group = spy.group(G, [A, B, C]);
  const inbox = vi.fn(async (_input: { to: string; rumor: Rumor }) => ({ status: 'delivered' }) as never);
  const adminsRead = vi.fn();
  const channel = createAdminChannelTransportV1({
    ownPubkey: A,
    now: () => 1_700_000_000_000,
    adminsOf: async () => { adminsRead(); return group.admins; },
    inbox: { sendInboxRumor: inbox as never },
    onError: () => undefined,
  });
  return { spy, group, inbox, adminsRead, channel };
}

describe('AC-CHAN-3: no admin-channel flow sends an MLS application message', () => {
  it('the spy has teeth: a direct group send is recorded and expectNoSends then fails', async () => {
    const { spy, group } = rig();
    await group.send();
    expect(spy.calls).toEqual([G]);
    expect(() => spy.expectNoSends()).toThrow();
  });

  it('maps every message type to one of the six flows', () => {
    expect([...ADMIN_MESSAGE_TYPES].map((t) => FLOW[t]).sort()).toEqual(['create', 'delete', 'forward', 'handover', 'resolve', 'sync']);
  });

  it.each(ADMIN_MESSAGE_TYPES)('%s: delivered to each other admin through the inbox, zero group sends', async (type) => {
    const { spy, inbox, adminsRead, channel } = rig();
    const message = sampleMessages(G)[type];

    const sent = await channel.send(G, message);
    const direct = await channel.sendTo(G, B, message);

    expect(sent.outcomes.map((o) => o.status)).toEqual(['delivered', 'delivered']);
    expect(direct).toMatchObject({ status: 'sent', outcome: { status: 'delivered' } });
    expect(inbox).toHaveBeenCalledTimes(3); // B, C, then B again: the flow really ran
    expect(adminsRead).toHaveBeenCalledTimes(2); // against the group's own admin list
    spy.expectNoSends();
  });

  it('the whole sequence of flows together still records zero group sends, including a refused sendTo and an empty admin list', async () => {
    const { spy, group, channel } = rig();
    const msgs = sampleMessages(G);
    for (const type of ADMIN_MESSAGE_TYPES) await channel.send(G, msgs[type]);
    await channel.sendTo(G, 'ff'.repeat(32), msgs['link-handover']); // refused
    group.admins.length = 0; // every admin gone: nothing to send to
    await channel.send(G, msgs['link-deleted']);
    spy.expectNoSends();
  });
});
