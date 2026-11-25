// @vitest-environment node
/**
 * AC-REC-2/3/4/5 and AC-INV-6 over the REAL overlay storage (fake-indexeddb): recreateGroup is stopped at every step
 * (a stop = the process dies: the stopped call and everything after it never happens) with every mix of key-package
 * outcomes. Checked from storage afterwards:
 *  - no invitation was published before BOTH links (`recreatedFrom`+waiting on the new row, `recreatedTo` on the
 *    deprecated row) were durable;
 *  - once `recreatedTo` is stored, the deprecated view never offers "Recreate group" again, and the action layer refuses it;
 *  - a stop between create and the link leaves at most one new group and no invitation, and a retry continues it;
 *  - a legacy (kind-30443) or otherwise unusable member is never passed to the library's invite call and stays waiting;
 *  - nobody outside the pre-selection is invited; the recreator and blocked peers are never pre-selected.
 */
import 'fake-indexeddb/auto';
import fc from 'fast-check';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Group } from '@/src/types';
import type { NostrEvent } from '@941design/nostr-events/event';
import { deprecatedGroupView } from '@/src/components/groups/deprecatedGroupView';
import { createKeyPackageInviter, isCurrentKeyPackageEvent, type InviteGroup, type InviteOutcome, type NoUsableKeyPackage } from '@/src/lib/marmot/invitations';
import { loadGroup, saveGroup, updateRecreationFields } from '@/src/lib/marmot/groupStorage';
import { isInviteCommitted, isInviteUndelivered, preselectMembers, recreateGroup, RecreateRefusedError, type RecreateGroupPorts } from '@/src/lib/marmot/membership';
import { createGroupOpQueue } from '@/src/lib/marmot/send';
import { hexKey, LEGACY_KEY_PACKAGE, resetOverlay, rowsOf } from './recreateHelpers';

const OWN = hexKey(0xa1);
const BLOCKED = hexKey(0xb1);
const SOURCE = 'source-group';
const MEMBERS = [hexKey(0xc1), hexKey(0xc2), hexKey(0xc3), hexKey(0xc4)];

type Outcome = 'valid' | 'none-found' | 'timed-out' | 'legacy';
const delivered: InviteOutcome = { outcome: { status: 'delivered' } as never, keyPackageEventId: 'e', attempts: 1 };

async function seedSource(extra: Partial<Parameters<typeof saveGroup>[0]> = {}) {
  await saveGroup({
    id: SOURCE, name: 'Old group', createdAt: 1, relays: [], accountPubkey: OWN, deprecated: { reason: 'legacy', at: 1 },
    memberPubkeys: [OWN, BLOCKED, ...MEMBERS], adminPubkeys: [OWN], ...extra,
  });
}

/** Ports over the real storage; `stopAt` = index of the port call that never happens (the process dies there). */
function harness(outcomes: Outcome[], stopAt: number | undefined, run = 0) {
  let calls = 0;
  let dead = false;
  const created: string[] = [];
  const published: { pubkey: string; linkDurable: boolean }[] = [];
  const libraryInviteCalls: NostrEvent[][] = [];
  const order: string[] = [];
  const guard = (name: string) => {
    if (dead) throw new Error('stopped');
    if (calls++ === stopAt) { dead = true; throw new Error('stopped'); }
    order.push(name);
  };
  const outcomeOf = (pubkey: string): Outcome => outcomes[MEMBERS.indexOf(pubkey)] ?? 'none-found';

  const linkDurable = async (newId: string) => {
    const [source, fresh] = [await loadGroup(SOURCE, OWN), await loadGroup(newId, OWN)];
    return source?.recreatedTo === newId && fresh?.recreatedFrom === SOURCE && Array.isArray(fresh?.waitingMemberPubkeys);
  };
  const group = (newId: string): InviteGroup => ({
    id: newId, synced: async () => undefined, leaves: () => [],
    invite: async (events: NostrEvent[]) => { libraryInviteCalls.push(events); return [{ status: 'delivered' }]; },
  }) as unknown as InviteGroup;

  const ports: RecreateGroupPorts = {
    ownPubkey: OWN,
    assertLease: () => { if (dead) throw Object.assign(new Error('stopped'), { code: 'disposed' }); },
    loadRow: (id) => loadGroup(id, OWN),
    findInterrupted: async (id) => (await rowsOf(OWN)).filter((row) => row.recreatedFrom === id && !row.deprecated).sort((x, y) => y.createdAt - x.createdAt)[0], // newest first, like the session port
    blockedPeers: () => new Set([BLOCKED]),
    create: async (name, link) => {
      guard('create');
      const id = `new-${run}-${created.length}`;
      created.push(id);
      // The first overlay write of the new group already carries the link.
      await saveGroup({ id, name, createdAt: 2, relays: [], accountPubkey: OWN, memberPubkeys: [OWN], recreatedFrom: link.sourceId, waitingMemberPubkeys: [...link.waiting] });
      return { id };
    },
    linkNewGroup: async (newId, sourceId, waiting) => {
      guard('linkNewGroup');
      await updateRecreationFields(newId, OWN, () => ({ recreatedFrom: sourceId, waitingMemberPubkeys: [...waiting] }));
    },
    linkSource: async (sourceId, newId) => {
      guard('linkSource');
      await updateRecreationFields(sourceId, OWN, () => ({ recreatedTo: newId }));
    },
    invite: async (newId, pubkey) => {
      guard('invite');
      const outcome = outcomeOf(pubkey);
      if (outcome === 'none-found' || outcome === 'timed-out') return { error: 'no usable key package', reason: outcome, attempts: 0 } as NoUsableKeyPackage;
      if (outcome === 'legacy') {
        // The REAL inviter, the REAL predicate and the S2 fixture event: the library invite must not be reached.
        const inviter = createKeyPackageInviter({
          lookup: { lookup: async () => ({ ok: true as const, candidates: [LEGACY_KEY_PACKAGE], relays: [] }) },
          queue: createGroupOpQueue(), isUsableCandidate: isCurrentKeyPackageEvent,
        });
        return inviter.inviteByPubkey(group(newId), pubkey);
      }
      published.push({ pubkey, linkDurable: await linkDurable(newId) });
      // The session settles a committed invite out of the waiting list through its overlay sync (a separate stop point).
      guard('settle');
      await updateRecreationFields(newId, OWN, (current) => ({ waitingMemberPubkeys: (current.waitingMemberPubkeys ?? []).filter((key) => key !== pubkey) }));
      return delivered;
    },
  };
  return { ports, created, published, libraryInviteCalls, order, isDead: () => dead };
}

beforeEach(resetOverlay);

describe('pre-selection (AC-REC-2)', () => {
  it('takes every member except the recreator and blocked peers, lowercase, valid and deduplicated', () => {
    const upper = MEMBERS[0].toUpperCase();
    expect(preselectMembers([OWN, BLOCKED, ...MEMBERS, upper, 'not-hex', 7 as never], OWN.toUpperCase(), new Set([BLOCKED])))
      .toEqual(MEMBERS);
  });
});

describe('pre-selection of a source that still waits for members', () => {
  it('adds the source\'s waiting members after its members, skipping the recreator, blocked peers and duplicates', () => {
    const waiting = 'ee'.repeat(32);
    expect(preselectMembers(MEMBERS, OWN, new Set([BLOCKED]), [waiting.toUpperCase(), MEMBERS[0], OWN, BLOCKED, 'not-hex']))
      .toEqual([...MEMBERS, waiting]);
    expect(preselectMembers(undefined, OWN, new Set(), [waiting])).toEqual([waiting]);
  });
});

describe('recreateGroup without a stop', () => {
  it('creates the group with the deprecated name, links both rows before the first invite and invites the pre-selection', async () => {
    await seedSource();
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    const result = await recreateGroup(h.ports, SOURCE);
    expect(result).toMatchObject({ groupId: 'new-0-0', resumed: false, invited: MEMBERS, waiting: [] });
    expect(h.order.slice(0, 3)).toEqual(['create', 'linkNewGroup', 'linkSource']);
    expect(h.published.map((entry) => entry.pubkey)).toEqual(MEMBERS);
    expect(h.published.every((entry) => entry.linkDurable)).toBe(true);
    const fresh = await loadGroup('new-0-0', OWN);
    expect(fresh).toMatchObject({ name: 'Old group', recreatedFrom: SOURCE, waitingMemberPubkeys: [] });
    expect((await loadGroup(SOURCE, OWN))).toMatchObject({ recreatedTo: 'new-0-0', deprecated: { reason: 'legacy', at: 1 } });
  });

  it('never invites the recreator or a blocked peer, and classifies unusable members as waiting (AC-REC-4/5)', async () => {
    await seedSource();
    const h = harness(['valid', 'legacy', 'none-found', 'timed-out'], undefined);
    const result = await recreateGroup(h.ports, SOURCE);
    expect(result.invited).toEqual([MEMBERS[0]]);
    expect(result.waiting).toEqual([
      { pubkey: MEMBERS[1], reason: 'unsupported-format' }, { pubkey: MEMBERS[2], reason: 'none-found' }, { pubkey: MEMBERS[3], reason: 'timed-out' },
    ]);
    expect(h.published.map((entry) => entry.pubkey)).toEqual([MEMBERS[0]]);
    expect(h.libraryInviteCalls).toEqual([]);
    expect((await loadGroup('new-0-0', OWN))?.waitingMemberPubkeys).toEqual(MEMBERS.slice(1));
  });

  it('keeps a member waiting when its invite throws, and carries on with the others', async () => {
    await seedSource();
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    const invite = h.ports.invite;
    h.ports.invite = async (id, pubkey) => { if (pubkey === MEMBERS[1]) throw new Error('commit-pending'); return invite(id, pubkey); };
    const result = await recreateGroup(h.ports, SOURCE);
    expect(result.invited).toEqual([MEMBERS[0], MEMBERS[2], MEMBERS[3]]);
    expect(result.waiting).toEqual([{ pubkey: MEMBERS[1], reason: 'error' }]);
    expect((await loadGroup('new-0-0', OWN))?.waitingMemberPubkeys).toEqual([MEMBERS[1]]);
  });

  it('a committed invite whose Welcome failed holds a leaf: invited, reported as undelivered, not waiting (one rule with the overlay sync)', async () => {
    await seedSource();
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    h.ports.invite = async (_id, pubkey) => ({ ...delivered, outcome: { status: pubkey === MEMBERS[0] ? 'failed' : 'delivered' } as never });
    const result = await recreateGroup(h.ports, SOURCE);
    expect(result.invited).toEqual(MEMBERS);
    expect(result.undelivered).toEqual([MEMBERS[0]]);
    expect(result.waiting).toEqual([]);
    expect(isInviteCommitted({ ...delivered, outcome: { status: 'failed' } as never })).toBe(true);
    expect(isInviteUndelivered({ ...delivered, outcome: { status: 'failed' } as never })).toBe(true);
    expect(isInviteUndelivered(delivered)).toBe(false);
    expect(isInviteCommitted({ error: 'no usable key package', reason: 'none-found', attempts: 0 })).toBe(false);
    expect(isInviteCommitted({ error: 'already-member' })).toBe(true);
    expect(isInviteUndelivered({ error: 'already-member' })).toBe(false);
  });

  it('a member that already holds a leaf counts as invited', async () => {
    await seedSource();
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    h.ports.invite = async () => ({ error: 'already-member' });
    expect((await recreateGroup(h.ports, SOURCE)).invited).toEqual(MEMBERS);
  });
});

describe('refusals leave everything untouched (AC-REC-1)', () => {
  it.each([
    ['an unknown group', async () => undefined, 'not-found'],
    ['a live group', async () => { await seedSource({ deprecated: undefined }); }, 'not-deprecated'],
    ['a non-eligible account (admins known)', async () => { await seedSource({ adminPubkeys: [BLOCKED] }); }, 'not-eligible'],
    ['a non-member account', async () => { await seedSource({ memberPubkeys: [BLOCKED, ...MEMBERS], adminPubkeys: undefined }); }, 'not-eligible'],
    ['an already recreated group (plain action)', async () => { await seedSource({ recreatedTo: 'elsewhere' }); }, 'already-recreated'],
  ])('%s', async (_label, seed, code) => {
    await seed();
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    await expect(recreateGroup(h.ports, SOURCE)).rejects.toMatchObject({ name: 'RecreateRefusedError', code });
    expect(h.created).toEqual([]);
    expect(h.order).toEqual([]);
  });

  it('any former member may recreate when the admins are unknown', async () => {
    await seedSource({ adminPubkeys: undefined });
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    await expect(recreateGroup(h.ports, SOURCE)).resolves.toMatchObject({ invited: MEMBERS });
  });

  it('a second concurrent recreation of the same group is refused', async () => {
    await seedSource();
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    const first = recreateGroup(h.ports, SOURCE);
    await expect(recreateGroup(h.ports, SOURCE)).rejects.toBeInstanceOf(RecreateRefusedError);
    await first;
    expect(h.created).toHaveLength(1);
  });

  it('"Recreate anyway" creates a new group although the group is linked, and re-points the link', async () => {
    await seedSource({ recreatedTo: 'earlier' });
    const h = harness(['valid', 'valid', 'valid', 'valid'], undefined);
    const result = await recreateGroup(h.ports, SOURCE, { anyway: true });
    expect(result).toMatchObject({ groupId: 'new-0-0', resumed: false });
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBe('new-0-0');
  });
});

describe('a stop at any step (AC-REC-3, AC-INV-6)', () => {
  // Port calls of a full run over four members: create, linkNewGroup, linkSource, then (invite, settle) per member.
  const STEPS = 3 + 2 * MEMBERS.length;

  it('property: stop at any call, any mix of key-package outcomes', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom<Outcome>('valid', 'none-found', 'timed-out', 'legacy'), { minLength: 4, maxLength: 4 }),
      fc.integer({ min: 0, max: STEPS }),
      async (outcomes, stopAt) => {
        await resetOverlay();
        await seedSource();
        const h = harness(outcomes, stopAt);
        await recreateGroup(h.ports, SOURCE).catch(() => undefined);

        const source = (await loadGroup(SOURCE, OWN))!;
        const rows = await rowsOf(OWN);
        const fresh = rows.filter((row) => row.id !== SOURCE);
        // The deprecated row is never lost or revived.
        expect(source.deprecated).toEqual({ reason: 'legacy', at: 1 });
        expect(h.created.length).toBeLessThanOrEqual(1);
        expect(fresh.map((row) => row.id)).toEqual(h.created);

        // No invitation before both links are durable; the legacy key package never reaches the library.
        expect(h.published.every((entry) => entry.linkDurable)).toBe(true);
        expect(h.libraryInviteCalls).toEqual([]);
        if (h.published.length > 0) expect(source.recreatedTo).toBe(h.created[0]);

        // The new group is linked from its first write: whatever stopped, a retry can find it.
        for (const row of fresh) expect(row.recreatedFrom).toBe(SOURCE);
        // A stop before the deprecated row is linked: no invitation yet.
        if (!source.recreatedTo) expect(h.published).toEqual([]);

        // A retry (the group is not linked yet, so "Recreate group" is still offered) never ends with a second group.
        if (!source.recreatedTo) {
          await recreateGroup(harness(outcomes, undefined, 7).ports, SOURCE);
          expect((await rowsOf(OWN)).filter((row) => row.id !== SOURCE).length).toBeLessThanOrEqual(1);
        }

        // Once the link is stored, "Recreate group" is never offered again, in the UI and at the action layer.
        const view = deprecatedGroupView(source, OWN, true)!;
        if (source.recreatedTo) {
          expect(view.recreate).toBe('anyway');
          expect(deprecatedGroupView(source, OWN, true, { groupIds: [source.recreatedTo], pendingInvitations: [] })?.link).toEqual({ kind: 'group', groupId: source.recreatedTo });
          await expect(recreateGroup(harness(outcomes, undefined, 9).ports, SOURCE)).rejects.toMatchObject({ code: 'already-recreated' });
          expect(rows.filter((row) => row.id !== SOURCE).length).toBe(1);
        } else {
          expect(view.recreate).toBe('recreate');
        }

        // Members: everyone not committed stays waiting; unusable members are always waiting; nobody else is touched.
        if (fresh[0]?.waitingMemberPubkeys) {
          const waiting = fresh[0].waitingMemberPubkeys;
          expect(waiting.every((key) => MEMBERS.includes(key))).toBe(true);
          const invitedKeys = h.published.map((entry) => entry.pubkey);
          MEMBERS.forEach((key, index) => {
            if (outcomes[index] !== 'valid') expect(waiting).toContain(key);
            if (!invitedKeys.includes(key)) expect(waiting).toContain(key);
          });
        }
        expect(h.published.every((entry) => MEMBERS.includes(entry.pubkey))).toBe(true);
      },
    ), { seed: 52025, numRuns: 150 });
  });

  it.each([
    ['create', 0], ['linkNewGroup', 1], ['linkSource', 2],
  ])('a stop at %s (call %i) publishes nothing', async (_name, stopAt) => {
    await seedSource();
    const h = harness(['valid', 'valid', 'valid', 'valid'], stopAt);
    await expect(recreateGroup(h.ports, SOURCE)).rejects.toBeDefined();
    expect(h.published).toEqual([]);
    expect(h.created.length).toBe(stopAt === 0 ? 0 : 1);
  });

  it('a stop right after the group was created (call 1) and a plain retry continue the same group: exactly one group', async () => {
    await seedSource();
    const first = harness(['valid', 'valid', 'valid', 'valid'], 1); // dies before linkNewGroup
    await expect(recreateGroup(first.ports, SOURCE)).rejects.toBeDefined();
    expect((await loadGroup('new-0-0', OWN))).toMatchObject({ recreatedFrom: SOURCE, waitingMemberPubkeys: MEMBERS });
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBeUndefined();
    const second = harness(['valid', 'valid', 'valid', 'valid'], undefined, 1);
    const result = await recreateGroup(second.ports, SOURCE);
    expect(result).toMatchObject({ groupId: 'new-0-0', resumed: true });
    expect(second.created).toEqual([]);
    expect((await rowsOf(OWN)).filter((row) => row.id !== SOURCE)).toHaveLength(1);
  });

  it('"Recreate anyway" stopped at the link write is resumed by the next "Recreate anyway": one new group, recreatedTo re-pointed', async () => {
    await seedSource({ recreatedTo: 'earlier' });
    await saveGroup({ id: 'earlier', name: 'Old group', createdAt: 1, relays: [], accountPubkey: OWN, memberPubkeys: [OWN], recreatedFrom: SOURCE, waitingMemberPubkeys: MEMBERS.slice(2) });
    const first = harness(['valid', 'valid', 'valid', 'valid'], 2, 1); // dies at linkSource
    await expect(recreateGroup(first.ports, SOURCE, { anyway: true })).rejects.toBeDefined();
    expect(first.created).toEqual(['new-1-0']);
    const second = harness(['valid', 'valid', 'valid', 'valid'], undefined, 2);
    const result = await recreateGroup(second.ports, SOURCE, { anyway: true });
    expect(result).toMatchObject({ groupId: 'new-1-0', resumed: true });
    expect(second.created).toEqual([]);
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBe('new-1-0');
    expect((await rowsOf(OWN)).map((row) => row.id).sort()).toEqual(['earlier', 'new-1-0', SOURCE].sort());
  });

  it('"Recreate anyway" never resumes the group the source already links to, nor one that has sent invites', async () => {
    await seedSource({ recreatedTo: 'earlier' });
    // The linked group waits for exactly the pre-selection (nothing invited from it): still excluded, it is the link target.
    await saveGroup({ id: 'earlier', name: 'Old group', createdAt: 5, relays: [], accountPubkey: OWN, memberPubkeys: [OWN], recreatedFrom: SOURCE, waitingMemberPubkeys: MEMBERS });
    const a = harness(['valid', 'valid', 'valid', 'valid'], undefined, 3);
    expect(await recreateGroup(a.ports, SOURCE, { anyway: true })).toMatchObject({ groupId: 'new-3-0', resumed: false });
    // An unlinked leftover that already invited somebody (shorter waiting list) is not resumed either.
    await saveGroup({ id: 'partial', name: 'Old group', createdAt: 9, relays: [], accountPubkey: OWN, memberPubkeys: [OWN], recreatedFrom: SOURCE, waitingMemberPubkeys: MEMBERS.slice(1) });
    const b = harness(['valid', 'valid', 'valid', 'valid'], undefined, 4);
    expect(await recreateGroup(b.ports, SOURCE, { anyway: true })).toMatchObject({ groupId: 'new-4-0', resumed: false });
  });

  it('a retry after a stop between the two link writes continues the SAME group (no duplicate), with the same members waiting', async () => {
    await seedSource();
    const first = harness(['valid', 'valid', 'valid', 'valid'], 2); // stop at linkSource
    await expect(recreateGroup(first.ports, SOURCE)).rejects.toBeDefined();
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBeUndefined();
    expect((await loadGroup('new-0-0', OWN))?.recreatedFrom).toBe(SOURCE);

    const second = harness(['valid', 'valid', 'valid', 'valid'], undefined, 1);
    const result = await recreateGroup(second.ports, SOURCE);
    expect(result).toMatchObject({ groupId: 'new-0-0', resumed: true, invited: MEMBERS });
    expect(second.created).toEqual([]);
    expect((await rowsOf(OWN)).filter((row) => row.id !== SOURCE)).toHaveLength(1);
    expect((await loadGroup(SOURCE, OWN))?.recreatedTo).toBe('new-0-0');
  });

  it('a retry after a stop between invites does not re-invite committed members; remaining ones stay waiting only', async () => {
    await seedSource();
    const first = harness(['valid', 'valid', 'valid', 'valid'], 3 + 2 * 2); // dies when the third member is invited
    await recreateGroup(first.ports, SOURCE).catch(() => undefined);
    expect(first.published.map((entry) => entry.pubkey)).toEqual(MEMBERS.slice(0, 2));
    expect((await loadGroup('new-0-0', OWN))?.waitingMemberPubkeys).toEqual(MEMBERS.slice(2));
    // The plain action is refused now, and "Recreate group" is not offered: nothing is invited automatically later.
    await expect(recreateGroup(harness(['valid', 'valid', 'valid', 'valid'], undefined, 1).ports, SOURCE)).rejects.toMatchObject({ code: 'already-recreated' });
  });

  it('lease loss before the first invite leaves the links durable and publishes nothing', async () => {
    await seedSource();
    const h = harness(['valid', 'valid', 'valid', 'valid'], 3); // first invite never happens
    await expect(recreateGroup(h.ports, SOURCE)).rejects.toBeDefined();
    expect(h.published).toEqual([]);
    expect(await loadGroup(SOURCE, OWN)).toMatchObject({ recreatedTo: 'new-0-0' });
    expect(await loadGroup('new-0-0', OWN)).toMatchObject({ recreatedFrom: SOURCE, waitingMemberPubkeys: MEMBERS });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Pure-port behaviour (no storage): what recreateGroup records, resumes and refuses, independent of any stop point.
// ---------------------------------------------------------------------------------------------------------------------
describe('recreateGroup over in-memory ports', () => {
  const [M0, M1, M2] = MEMBERS;
  let seq = 0;
  const sourceRow = (extra: Partial<Group> = {}): Group => ({
    id: `pure-source-${++seq}`, name: 'Old', createdAt: 1, relays: [], accountPubkey: OWN, deprecated: { reason: 'legacy', at: 1 },
    memberPubkeys: [OWN, M0, M1], adminPubkeys: [OWN], ...extra,
  });
  const candidateRow = (extra: Partial<Group> = {}): Group => ({
    id: 'cand', name: 'Old', createdAt: 2, relays: [], accountPubkey: OWN, memberPubkeys: [OWN], ...extra,
  });
  function pure(source: Group | undefined, over: Partial<RecreateGroupPorts> = {}) {
    const created: { name: string; link: { sourceId: string; waiting: readonly string[]; members: readonly string[] } }[] = [];
    const invited: string[] = [];
    const linkedNew: { newId: string; waiting: readonly string[] }[] = [];
    const ports: RecreateGroupPorts = {
      ownPubkey: OWN, assertLease: () => {}, loadRow: async () => source, findInterrupted: async () => undefined, blockedPeers: () => new Set(),
      create: async (name, link) => { created.push({ name, link }); return { id: 'fresh' }; },
      linkNewGroup: async (newId, _sourceId, waiting) => { linkedNew.push({ newId, waiting }); },
      linkSource: async () => {},
      invite: async (_newId, pubkey) => { invited.push(pubkey); return delivered; },
      ...over,
    };
    return { ports, created, invited, linkedNew };
  }

  it('preselectMembers accepts exactly 64 lowercase-hex characters: no prefix, no suffix, no shorter or longer key', () => {
    const valid = hexKey(0xd1);
    const bad = [`zz${valid}`, `${valid}zz`, `0${valid}`, `${valid}0`, valid.slice(1), 'not-a-key', ''];
    expect(preselectMembers([...bad, valid], OWN, new Set())).toEqual([valid]);
    expect(preselectMembers([], OWN, new Set(), [...bad, valid.toUpperCase()])).toEqual([valid]);
  });

  it('records the deprecated group\'s members on the new group: lowercase, valid, deduplicated, in source order', async () => {
    const source = sourceRow({
      memberPubkeys: [OWN.toUpperCase(), M0, M0.toUpperCase(), `zz${M1}`, `${M1}zz`, `${M1}0`, 'short', 42 as never, null as never, M2],
    });
    const h = pure(source);
    await recreateGroup(h.ports, source.id);
    expect(h.created).toHaveLength(1);
    expect(h.created[0].link.members).toEqual([OWN, M0, M2]);
    expect(h.created[0].link.waiting).toEqual([M0, M2]);
    expect(h.created[0].link.sourceId).toBe(source.id);
  });

  it('refuses a second recreation of the same source while one is running, with a readable reason', async () => {
    const source = sourceRow();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = pure(source, { loadRow: async () => { await gate; return source; } });
    const first = recreateGroup(h.ports, source.id);
    const second = await recreateGroup(h.ports, source.id).catch((error: unknown) => error);
    expect(second).toBeInstanceOf(RecreateRefusedError);
    expect(second).toMatchObject({ code: 'in-progress', groupId: source.id, message: `Cannot recreate group ${source.id}: in-progress` });
    release();
    await expect(first).resolves.toMatchObject({ groupId: 'fresh', resumed: false });
    // The guard is released afterwards.
    await expect(recreateGroup(pure(source).ports, source.id, { anyway: true })).resolves.toMatchObject({ resumed: false });
  });

  it.each([
    ['the same members in another order', [M1, M0], true],
    ['more members than the pre-selection', [M0, M1, M2], false],
    ['as many members but only some of the pre-selection', [M0, M2], false],
    ['fewer members than the pre-selection', [M0], false],
    ['no waiting list at all', undefined, false],
  ] as const)('"Recreate anyway" continues an interrupted group only when it waits for exactly the pre-selection: %s', async (_label, waiting, resumes) => {
    const source = sourceRow({ recreatedTo: 'old-successor' });
    const cand = candidateRow({ recreatedFrom: source.id, ...(waiting ? { waitingMemberPubkeys: [...waiting] } : {}) });
    const h = pure(source, { findInterrupted: async () => cand });
    const result = await recreateGroup(h.ports, source.id, { anyway: true });
    expect(result.resumed).toBe(resumes);
    expect(result.groupId).toBe(resumes ? 'cand' : 'fresh');
    expect(h.created).toHaveLength(resumes ? 0 : 1);
  });

  it('"Recreate anyway" never continues the group the source already links to', async () => {
    const source = sourceRow({ recreatedTo: 'cand' });
    const cand = candidateRow({ recreatedFrom: source.id, waitingMemberPubkeys: [M0, M1] });
    const h = pure(source, { findInterrupted: async () => cand });
    await expect(recreateGroup(h.ports, source.id, { anyway: true })).resolves.toMatchObject({ resumed: false, groupId: 'fresh' });
  });

  it('a resumed group invites only the members it still waits for', async () => {
    const source = sourceRow({ memberPubkeys: [OWN, M0, M1, M2] });
    const cand = candidateRow({ recreatedFrom: source.id, waitingMemberPubkeys: [M1] });
    const h = pure(source, { findInterrupted: async () => cand });
    const result = await recreateGroup(h.ports, source.id);
    expect(result).toMatchObject({ resumed: true, groupId: 'cand', invited: [M1], waiting: [] });
    expect(h.invited).toEqual([M1]);
    expect(h.linkedNew).toEqual([{ newId: 'cand', waiting: [M1] }]);
    expect(h.created).toEqual([]);
  });

  it('an aborted invite stops the run with that error; any other failure leaves only that member waiting', async () => {
    const aborted = Object.assign(new Error('aborted'), { code: 'aborted' });
    const source = sourceRow({ memberPubkeys: [OWN, M0, M1, M2] });
    const abortedAt = pure(source, {
      invite: async (_id, pubkey) => { if (pubkey === M1) throw aborted; return delivered; },
    });
    const calls: string[] = [];
    const tracked = { ...abortedAt.ports, invite: async (id: string, pubkey: string) => { calls.push(pubkey); return abortedAt.ports.invite(id, pubkey); } };
    await expect(recreateGroup(tracked, source.id)).rejects.toBe(aborted);
    expect(calls).toEqual([M0, M1]);

    const failing = (thrown: unknown) => pure(sourceRow({ memberPubkeys: [OWN, M0, M1] }), {
      invite: async (_id, pubkey) => { if (pubkey === M0) throw thrown; return delivered; },
    });
    for (const thrown of [new Error('boom'), undefined, null, 'text', { code: 'other' }]) {
      const h = failing(thrown);
      const result = await recreateGroup(h.ports, `${seq}-x`).catch((error: unknown) => error);
      // loadRow ignores the id, so the run proceeds on its own source row.
      expect(result, String(thrown)).toMatchObject({ invited: [M1], waiting: [{ pubkey: M0, reason: 'error' }] });
    }
  });
});
