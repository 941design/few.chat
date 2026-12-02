// @vitest-environment node
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { buildInvitationCardViewModels, CONTEXT_TTL_MS, createDenyLayer, createInviteContextHandler, createInviteContextStore, HELD_PER_SENDER_CAP, HELD_TOTAL_CAP, createInvitationActions, createPendingInvitationView, withInviteContextCleanup } from '@/src/lib/marmot/invitations';
import { hex, inv, memoryPort, rumor } from '../invitations/inviteContext.fixtures';
import { noPurge } from '../invitations/noPurge';
import {
  associateOutboundJoinRequestGroup, claimOutboundJoinRequest, clearAllOutboundJoinRequests,
  consumeOutboundJoinRequestClaim, loadBoundOutboundJoinRequests, loadUnexpiredOutboundJoinRequestsForAdmin, loadUnexpiredLinkedOutboundJoinRequests,
  releaseOutboundJoinRequestClaim, saveOutboundJoinRequest,
} from '@/src/lib/marmot/outboundJoinRequests';

it('AC-OBS-3: invitation context follows an independent event history', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('pending', 'sponsor', 'replacement', 'other', 'redelivery', 'accept', 'decline', 'expiry', 'restart'), { minLength: 1, maxLength: 30 }), async (ops) => {
    let now = 1_000;
    let inbox: ReturnType<typeof inv>[] = [];
    const invitation = inv('1', 1, 'ab');
    const mem = memoryPort();
    const invitations = {
      pending: async () => [...inbox],
      accept: async () => { inbox = []; return {} as never; },
      decline: async () => { inbox = []; },
    };
    const view = createPendingInvitationView({ invitations, denyLayer: createDenyLayer({ loadBlockedPeers: () => new Set() }), enqueue: () => {}, isTrustedSponsor: () => true, now: () => now });
    const make = () => createInviteContextStore({ port: mem.port, now: () => now, getPending: () => view.pending() });
    let store = make();
    let handler = createInviteContextHandler({ store, denyLayer: createDenyLayer({ loadBlockedPeers: () => new Set() }) });
    const actions = () => withInviteContextCleanup({ actions: createInvitationActions({ invitations, view, attachGroup: () => {}, purge: noPurge }), view, store });
    const events = {
      sponsor: rumor({ id: 'sponsor', pubkey: hex(1), groupId: 'ab', name: 'Club' }),
      replacement: rumor({ id: 'replacement', pubkey: hex(1), groupId: 'ab', name: 'Renamed Club' }),
      other: rumor({ id: 'other', pubkey: hex(2), groupId: 'ab', name: 'Phish' }),
    };
    // This oracle tracks accepted arrivals and departures, without reading the store.
    let pending = false;
    const held = new Map<string, boolean>();
    const deleted = new Set<string>();
    for (const op of ops) {
      if (op === 'pending') {
        inbox = [invitation]; pending = true;
        await view.refresh(); await store.reconcile(view.pending());
        if (held.delete('other')) deleted.add('other');
        for (const id of held.keys()) held.set(id, true);
      } else if (op === 'sponsor' || op === 'replacement' || op === 'other' || op === 'redelivery') {
        const id = op === 'redelivery' ? 'sponsor' : op;
        await handler(events[id], {} as never);
        if (!held.has(id) && !deleted.has(id)) {
          if (pending && id === 'other') {
            deleted.add(id);
          } else {
            const previous = id === 'sponsor' ? 'replacement' : 'sponsor';
            if (id !== 'other' && held.delete(previous)) deleted.add(previous);
            held.set(id, pending);
          }
        }
      } else if ((op === 'accept' || op === 'decline') && pending) {
        await actions()[op]('1'); pending = false;
        for (const id of held.keys()) deleted.add(id);
        held.clear();
      } else if (op === 'expiry') {
        now += CONTEXT_TTL_MS + 1;
        await store.reconcile(view.pending());
        deleted.clear();
        for (const id of held.keys()) deleted.add(id);
        held.clear();
      } else if (op === 'restart') {
        store = make(); await store.load();
        handler = createInviteContextHandler({ store, denyLayer: createDenyLayer({ loadBlockedPeers: () => new Set() }) });
      }
      expect(store.snapshot().map(r => [r.rumorId, r.matched]).sort()).toEqual([...held].sort());
      const cards = buildInvitationCardViewModels(view.pending(), store.snapshot(), 'Invitation', now);
      const sponsorName = held.has('replacement') ? 'Renamed Club' : held.has('sponsor') ? 'Club' : 'Invitation';
      expect(cards.map(c => c.displayName)).toEqual(pending ? [sponsorName] : []);
    }
  }), { seed: 190603, numRuns: 200 });
});

it('AC-OBS-3: held contexts respect both caps under pressure', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.integer({min: 1, max: 16}), fc.integer({min: 0, max: 1000})), {minLength: 70, maxLength: 100}), async (entries) => {
    const store = createInviteContextStore({ port: memoryPort().port, now: () => 1, getPending: () => [] });
    for (let i = 0; i < entries.length; i++) await store.add({ rumorId: String(i), sender: hex(entries[i][0]), groupId: `g${entries[i][1]}`, name: 'Club' });
    const rows = store.snapshot();
    expect(rows.length).toBeLessThanOrEqual(64);
    for (const sender of new Set(rows.map(r => r.sender))) expect(rows.filter(r => r.sender === sender).length).toBeLessThanOrEqual(8);
  }), { seed: 190604, numRuns: 200 });
});

it('AC-OBS-3: repeated pending and context notifications accept a matching outbound request at most once', async () => {
  const { createAutoAccept } = await import('@/src/lib/marmot/invitations');
  const interruption = fc.constantFrom('none', 'lost-reply', 'restart-before-cleanup');
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('pending', 'context', 'restart'), {minLength: 1, maxLength: 20}), interruption, async (ops, cut) => {
    await clearAllOutboundJoinRequests();
    const now = Date.now();
    const list = [{ ...inv('1', 1, 'ab'), receivedAt: now }];
    const accountPubkey = hex(9);
    await saveOutboundJoinRequest({ accountPubkey, nonce: 'n', adminPubkeyHex: hex(1), groupName: 'Club', sentAt: now });
    let known = false, accepts = 0, adopted = false, interrupted = false;
    const jobs: Array<() => Promise<void>> = [];
    const enqueue = (job: () => Promise<void>) => { jobs.push(job); };
    const invitations = {
      pending: async () => [...list],
      decline: async () => {},
      accept: async () => {
        accepts++;
        adopted = true;
        if (cut === 'restart-before-cleanup') {
          interrupted = true;
          auto.dispose();
        }
        if (cut === 'lost-reply') throw new Error('accept reply lost after adoption');
        return {} as never;
      },
      outcome: async () => adopted
        ? { status: 'joined' as const, groupId: 'ab', via: 'adoption' as const }
        : { status: 'pending' as const },
    };
    const view = createPendingInvitationView({ invitations, denyLayer: createDenyLayer({ loadBlockedPeers: () => new Set() }), enqueue, isTrustedSponsor: () => false, now: () => now });
    const actions = createInvitationActions({ invitations, view, attachGroup: () => {}, purge: noPurge });
    const make = () => createAutoAccept({
      accountPubkey, assertLease: () => {}, now: () => now, view, enqueue, purge: noPurge,
      actions: { ...actions, resume: async () => undefined, attachJoined: async () => undefined },
      invitations,
      isBlockedSponsor: () => false,
      outbound: {
        loadBound: loadBoundOutboundJoinRequests,
        loadUnexpiredLinked: loadUnexpiredLinkedOutboundJoinRequests,
        loadUnexpiredForAdmin: loadUnexpiredOutboundJoinRequestsForAdmin,
        claim: claimOutboundJoinRequest,
        associateGroup: associateOutboundJoinRequestGroup,
        releaseClaim: releaseOutboundJoinRequestClaim,
        consume: consumeOutboundJoinRequestClaim,
      },
      groupNameOf: () => known ? 'Club' : undefined,
      onError: (error) => { expect(error).toEqual(new Error('accept reply lost after adoption')); },
    });
    let auto = make();
    try {
      for (const op of ops) {
        if (op === 'restart') {
          auto.dispose();
          auto = make();
          await auto.reconcileJoinedAtStartup();
          interrupted = false;
        }
        else if (op === 'pending') auto.onInboxDisposition({ kind: 'pending' });
        else { known = true; auto.evaluate(); }
        while (jobs.length) await jobs.shift()!();
        expect(accepts).toBe(known ? 1 : 0);
        expect(await loadUnexpiredOutboundJoinRequestsForAdmin(accountPubkey, hex(1))).toHaveLength(known && !interrupted ? 0 : 1);
      }
      auto.dispose();
      auto = make();
      await auto.reconcileJoinedAtStartup();
      expect(await loadUnexpiredOutboundJoinRequestsForAdmin(accountPubkey, hex(1))).toHaveLength(known ? 0 : 1);
    } finally {
      auto.dispose();
    }
  }), { seed: 190608, numRuns: 200 });
});
