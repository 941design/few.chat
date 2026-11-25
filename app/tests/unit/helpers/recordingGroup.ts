/**
 * The recording transport for action-layer guard tests (AC-VIEW-2): a group handle whose every
 * network-capable method (send, invite, remove, set admins, rename, leave, abandon) records its name into
 * one shared list, plus an inbox sender and a relay transport that record too. A guarded action on a
 * deprecated group must leave `published` empty.
 */
import { vi } from 'vitest';
import type { MarmotGroup } from '@941design/marmot';

export function createRecordingGroup(id: string, own: string) {
  const published: string[] = [];
  const record = (name: string) => vi.fn(async (..._args: unknown[]) => { published.push(name); return undefined; });
  const group = {
    id, name: 'Group', epoch: 1n, relays: ['wss://relay.example'],
    members: () => [own], activeAdmins: () => [own], admins: [own], leaves: () => [],
    synced: async () => undefined,
    pendingIntents: async () => [],
    publicationOutcomes: async () => [],
    acknowledgePublicationOutcomes: async () => undefined,
    send: record('group.send'),
    invite: record('group.invite'),
    removeMember: record('group.removeMember'),
    setAdmins: record('group.setAdmins'),
    rename: record('group.rename'),
    leave: record('group.leave'),
    abandon: record('group.abandon'),
  };
  const inbox = { sendInboxRumor: record('inbox.sendInboxRumor') };
  const transport = { requestWithDeadline: record('transport.requestWithDeadline'), publish: record('transport.publish') };
  return { group: group as unknown as MarmotGroup, raw: group, inbox, transport, published };
}
