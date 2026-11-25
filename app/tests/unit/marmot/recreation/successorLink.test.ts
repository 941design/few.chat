// @vitest-environment node
/**
 * AC-REC-6 (wire field), AC-REC-7/8 (linking rules) at unit level: the builder and the strict parser of the invite
 * context, the held record, the eligibility-gated atomic link, and its interplay with revival.
 */
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildInviteContextContent, createContextSendingInviter, isGroupIdShape, createInviteContextSender, createInviteContextStore, parseInviteContextContent } from '@/src/lib/marmot/invitations';
import { linkSuccessors } from '@/src/lib/marmot/membership';
import { deprecatedGroupView } from '@/src/components/groups/deprecatedGroupView';
import { linkSuccessorStored, loadGroup, reviveStoredGroup, saveGroup } from '@/src/lib/marmot/groupStorage';
import { delivered, hex, memoryPort } from '../invitations/inviteContext.fixtures';
import { hexKey, resetOverlay } from './recreateHelpers';

const OWN = hexKey(0xa1);
const INVITER = hexKey(0xe1);
const OTHER = hexKey(0xe2);
const LEGACY = 'ab'.repeat(32);
const NEW = 'cd'.repeat(32);

describe('invite context wire field (AC-REC-6)', () => {
  it('is built only for a well-formed id, lowercased, after name; the plain content is unchanged', () => {
    expect(buildInviteContextContent(NEW, 'Club')).toBe(JSON.stringify({ groupId: NEW, name: 'Club' }));
    expect(buildInviteContextContent(NEW, 'Club', LEGACY.toUpperCase())).toBe(JSON.stringify({ groupId: NEW, name: 'Club', legacyGroupId: LEGACY }));
    for (const bad of ['', 'zz', 'a'.repeat(129), undefined]) expect(buildInviteContextContent(NEW, 'Club', bad as string)).toBe(JSON.stringify({ groupId: NEW, name: 'Club' }));
  });

  it('is parsed with the groupId rules; anything malformed is dropped ALONE and the rest of the context is kept (AC-REC-8)', () => {
    expect(parseInviteContextContent(buildInviteContextContent(NEW, 'Club', LEGACY))).toEqual({ groupId: NEW, name: 'Club', legacyGroupId: LEGACY });
    expect(parseInviteContextContent(JSON.stringify({ groupId: NEW, name: 'Club', legacyGroupId: LEGACY.toUpperCase() }))?.legacyGroupId).toBe(LEGACY);
    for (const bad of [42, null, true, ['ab'], { a: 1 }, '', 'not-hex', `${LEGACY}!`, 'a'.repeat(129), NEW]) {
      expect(parseInviteContextContent(JSON.stringify({ groupId: NEW, name: 'Club', legacyGroupId: bad }))).toEqual({ groupId: NEW, name: 'Club' });
    }
    expect(parseInviteContextContent(JSON.stringify({ groupId: NEW, name: 'Club' }))).toEqual({ groupId: NEW, name: 'Club' });
    // The bound is the groupId's: 128 characters pass, and a bad groupId still rejects the whole context.
    expect(parseInviteContextContent(JSON.stringify({ groupId: NEW, name: 'Club', legacyGroupId: 'a'.repeat(128) }))?.legacyGroupId).toBe('a'.repeat(128));
    expect(parseInviteContextContent(JSON.stringify({ groupId: 'zz', name: 'Club', legacyGroupId: LEGACY }))).toBeNull();
  });

  it('the context-sending inviter asks who may learn it: a refusal, a failure or no answer sends the context WITHOUT the field', async () => {
    const sent: Array<{ legacyGroupId?: string }> = [];
    const sender = { sendAfterInvite: vi.fn(async (_r: unknown, target: { legacyGroupId?: string }) => { sent.push(target); return 'sent' as const; }) };
    const run = async (legacyGroupFor: (g: string, p: string) => Promise<string | undefined> | string | undefined) => {
      let done!: Promise<unknown>;
      const withHook = createContextSendingInviter({ inviter: { inviteByPubkey: async () => delivered('delivered') }, sender: sender as never, legacyGroupFor, onError: () => undefined, onContextSend: (p) => { done = p; } });
      await withHook.inviteByPubkey({ id: NEW, name: 'Club' } as never, OTHER);
      await done;
    };
    await run(() => LEGACY);
    await run(() => undefined);
    await run(async () => { throw new Error('storage'); });
    expect(sent.map((target) => target.legacyGroupId)).toEqual([LEGACY, undefined, undefined]);
  });

  it('the real sender puts the id into the rumor only when given', async () => {
    const rumors: string[] = [];
    const sender = createInviteContextSender({ inbox: { sendInboxRumor: async ({ rumor }) => { rumors.push(rumor.content); return { status: 'delivered' }; } }, ownPubkey: hex(1), now: () => 1000 });
    await sender.sendAfterInvite(delivered('delivered'), { to: OTHER, groupId: NEW, name: 'Club', legacyGroupId: LEGACY });
    await sender.sendAfterInvite(delivered('delivered'), { to: OTHER, groupId: NEW, name: 'Club' });
    expect(rumors.map((content) => JSON.parse(content))).toEqual([{ groupId: NEW, name: 'Club', legacyGroupId: LEGACY }, { groupId: NEW, name: 'Club' }]);
  });
});

describe('held record', () => {
  it('keeps a valid legacyGroupId through add, and drops a malformed stored one on load', async () => {
    const mem = memoryPort();
    const store = createInviteContextStore({ port: mem.port, now: () => 1000, getPending: () => [] });
    await store.add({ rumorId: 'r1', sender: INVITER, groupId: NEW, name: 'Club', legacyGroupId: LEGACY });
    expect(store.snapshot()[0].legacyGroupId).toBe(LEGACY);
    const stored = createInviteContextStore({
      port: memoryPort([{ rumorId: 'r2', sender: INVITER, groupId: NEW, name: 'Club', receivedAt: 1000, seq: 1, matched: false, legacyGroupId: 'NOT HEX' } as never, { rumorId: 'r3', sender: OTHER, groupId: NEW, name: 'Club', receivedAt: 1000, seq: 2, matched: false, legacyGroupId: LEGACY }]).port,
      now: () => 1000, getPending: () => [],
    });
    await stored.load();
    expect(stored.snapshot().map((r) => [r.rumorId, r.legacyGroupId])).toEqual([['r2', undefined], ['r3', LEGACY]]);
  });
});

describe('linking (AC-REC-7/8)', () => {
  beforeEach(resetOverlay);
  const deprecatedRow = (extra: object = {}) => ({ id: LEGACY, name: 'Old', createdAt: 1, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, INVITER, OTHER], deprecated: { reason: 'legacy' as const, at: 1 }, ...extra });
  const held = (extra: object = {}) => ({ groupId: NEW, sender: INVITER, matched: true, seq: 1, legacyGroupId: LEGACY, ...extra });
  const run = (contexts: Parameters<typeof linkSuccessors>[0], joined: (groupId: string, sender: string) => boolean = () => false) =>
    linkSuccessors(contexts, { link: (id, successor, accept) => linkSuccessorStored(id, OWN, successor, accept), isJoinedWithAdmin: async (g, s) => joined(g, s) });

  it('an eligible recreator (admins known) links a matched context to the deprecated row, preserving everything else', async () => {
    await saveGroup(deprecatedRow({ adminPubkeys: [INVITER] }));
    expect(await run([held()])).toBe(1);
    expect(await loadGroup(LEGACY, OWN)).toMatchObject({ successor: { groupId: NEW, inviter: INVITER }, deprecated: { reason: 'legacy', at: 1 }, adminPubkeys: [INVITER] });
    expect(await run([held()])).toBe(0); // idempotent
  });

  it('with the admins unknown any listed member is eligible, a stranger is not', async () => {
    await saveGroup(deprecatedRow());
    expect(await run([held({ sender: hexKey(0x77) })])).toBe(0);
    expect((await loadGroup(LEGACY, OWN))?.successor).toBeUndefined();
    expect(await run([held()])).toBe(1);
  });

  it.each([
    ['not eligible: admins known and the inviter is none of them', deprecatedRow({ adminPubkeys: [OTHER] }), held()],
    ['not matched to a pending invitation', deprecatedRow({ adminPubkeys: [INVITER] }), held({ matched: false })],
    ['no legacyGroupId', deprecatedRow({ adminPubkeys: [INVITER] }), held({ legacyGroupId: undefined })],
    ['a live group of that id', deprecatedRow({ adminPubkeys: [INVITER], deprecated: undefined }), held()],
    ['it names the invited group itself', deprecatedRow({ adminPubkeys: [INVITER] }), held({ legacyGroupId: NEW })],
  ])('ignored, no error, no link: %s', async (_label, row, context) => {
    await saveGroup(row as never);
    expect(await run([context])).toBe(0);
    const stored = await loadGroup(LEGACY, OWN);
    expect(stored?.successor).toBeUndefined();
    expect(stored?.deprecated).toEqual((row as { deprecated?: unknown }).deprecated);
  });

  it('a device with no such group is ignored and nothing is created; another account\'s row is untouched', async () => {
    expect(await run([held()])).toBe(0);
    expect(await loadGroup(LEGACY, OWN)).toBeUndefined();
    await saveGroup(deprecatedRow({ accountPubkey: OTHER, adminPubkeys: [INVITER] }));
    expect(await run([held()])).toBe(0);
    expect((await loadGroup(LEGACY, OTHER))?.successor).toBeUndefined();
  });

  it('a throwing write does not stop the next context or throw', async () => {
    await saveGroup(deprecatedRow({ adminPubkeys: [INVITER] }));
    const errors: unknown[] = [];
    let first = true;
    const changed = await linkSuccessors([held({ legacyGroupId: 'ee'.repeat(32) }), held()], {
      link: async (id, successor, accept) => { if (first) { first = false; throw new Error('idb'); } return linkSuccessorStored(id, OWN, successor, accept); },
      isJoinedWithAdmin: async () => false, onError: (e) => errors.push(e),
    });
    expect(changed).toBe(1);
    expect(errors).toHaveLength(1);
  });

  it('revival interplay: revival removes the link, and a later link cannot resurrect, mark or override the revived row', async () => {
    await saveGroup(deprecatedRow({ adminPubkeys: [INVITER] }));
    await run([held()]);
    expect((await loadGroup(LEGACY, OWN))?.successor).toBeDefined();
    await reviveStoredGroup(LEGACY, OWN);
    const revived = await loadGroup(LEGACY, OWN);
    expect(revived?.deprecated).toBeUndefined();
    expect(revived?.successor).toBeUndefined();
    expect(await run([held()])).toBe(0); // the same held context again: the live row stays untouched
    expect(await loadGroup(LEGACY, OWN)).toEqual(revived);
  });

  it('a newer eligible invitation replaces an older link', async () => {
    await saveGroup(deprecatedRow());
    await run([held()]);
    expect(await run([held({ groupId: 'ef'.repeat(32), sender: OTHER })])).toBe(1);
    expect((await loadGroup(LEGACY, OWN))?.successor).toEqual({ groupId: 'ef'.repeat(32), inviter: OTHER });
  });
});

describe('link upkeep and duplicates (increment B remediation)', () => {
  beforeEach(resetOverlay);
  const deprecatedRow = (extra: object = {}) => ({ id: LEGACY, name: 'Old', createdAt: 1, relays: [], accountPubkey: OWN, memberPubkeys: [OWN, INVITER, OTHER], deprecated: { reason: 'legacy' as const, at: 1 }, ...extra });
  const held = (extra: object = {}) => ({ groupId: NEW, sender: INVITER, matched: true, seq: 1, legacyGroupId: LEGACY, ...extra });
  const link = (id: string, successor: { groupId: string; inviter: string }, accept: Parameters<typeof linkSuccessorStored>[3]) => linkSuccessorStored(id, OWN, successor, accept);
  const deps = (joined = false) => ({ link, isJoinedWithAdmin: async () => joined });

  it('two contexts for one deprecated group write once; the second run writes nothing', async () => {
    await saveGroup(deprecatedRow());
    const calls: string[] = [];
    const counting = { ...deps(), link: async (id: string, s: { groupId: string; inviter: string }, a: Parameters<typeof linkSuccessorStored>[3]) => { calls.push(s.groupId); return link(id, s, a); } };
    const contexts = [held({ seq: 1, groupId: 'aa'.repeat(32), sender: OTHER }), held({ seq: 2 })];
    expect(await linkSuccessors(contexts, counting)).toBe(1);
    expect(calls).toEqual([NEW]); // only the newest was written
    expect(await linkSuccessors(contexts, counting)).toBe(0);
    expect((await loadGroup(LEGACY, OWN))?.successor).toEqual({ groupId: NEW, inviter: INVITER });
  });

  it('a refused newest context does not hide an older eligible one', async () => {
    await saveGroup(deprecatedRow({ adminPubkeys: [OTHER] }));
    const stranger = hexKey(0x99);
    expect(await linkSuccessors([held({ seq: 1, sender: OTHER, groupId: 'aa'.repeat(32) }), held({ seq: 2, sender: stranger })], deps())).toBe(1);
    expect((await loadGroup(LEGACY, OWN))?.successor).toEqual({ groupId: 'aa'.repeat(32), inviter: OTHER });
  });

  it('a context that arrived AFTER the accept links when the group is joined with the sender in its roster, and not otherwise', async () => {
    await saveGroup(deprecatedRow());
    expect(await linkSuccessors([held({ matched: false })], deps(false))).toBe(0);
    expect((await loadGroup(LEGACY, OWN))?.successor).toBeUndefined();
    expect(await linkSuccessors([held({ matched: false })], deps(true))).toBe(1);
    expect((await loadGroup(LEGACY, OWN))?.successor).toEqual({ groupId: NEW, inviter: INVITER });
  });

  it('a stored link is never removed by the linker: when its invitation is gone it is inert (no link shown, plain Recreate) and a newer eligible link replaces it', async () => {
    await saveGroup(deprecatedRow({ adminPubkeys: [INVITER, OTHER] }));
    await linkSuccessors([held()], deps());
    const linked = (await loadGroup(LEGACY, OWN))!;
    expect(linked.successor).toEqual({ groupId: NEW, inviter: INVITER });
    // No matched context any more (declined, expired, blocked): running the linker again keeps the link ...
    expect(await linkSuccessors([], deps())).toBe(0);
    expect((await loadGroup(LEGACY, OWN))?.successor).toEqual({ groupId: NEW, inviter: INVITER });
    // ... and the view derives from what exists: nothing resolves, so no link and plain "Recreate group".
    expect(deprecatedGroupView(linked, INVITER, true, { groupIds: [], pendingInvitations: [] })).toMatchObject({ link: undefined, recreate: 'recreate' });
    // The same link resolves again when its group is on the device (e.g. the invitation was accepted later).
    expect(deprecatedGroupView(linked, INVITER, true, { groupIds: [NEW], pendingInvitations: [] })).toMatchObject({ link: { kind: 'group', groupId: NEW }, recreate: 'anyway' });
    // A newer eligible invitation replaces it.
    expect(await linkSuccessors([held({ groupId: 'ef'.repeat(32), sender: OTHER })], deps())).toBe(1);
    expect((await loadGroup(LEGACY, OWN))?.successor).toEqual({ groupId: 'ef'.repeat(32), inviter: OTHER });
  });

  it('a successor group that was joined and later deprecated keeps its link', async () => {
    await saveGroup(deprecatedRow({ successor: { groupId: NEW, inviter: INVITER } }));
    await saveGroup(deprecatedRow({ id: NEW, memberPubkeys: [OWN, INVITER], adminPubkeys: [INVITER] }));
    expect(await linkSuccessors([], deps())).toBe(0);
    const row = (await loadGroup(LEGACY, OWN))!;
    expect(row.successor).toEqual({ groupId: NEW, inviter: INVITER });
    // The (now deprecated) group is still on the device, so the link still resolves.
    expect(deprecatedGroupView(row, INVITER, true, { groupIds: [NEW], pendingInvitations: [] })?.link).toEqual({ kind: 'group', groupId: NEW });
  });

  it('the group-id shape rule is ONE predicate: the store load path uses it too', async () => {
    const records = [
      { rumorId: 'a', sender: INVITER, groupId: NEW, name: 'Club', receivedAt: 1000, seq: 1, matched: false, legacyGroupId: LEGACY.toUpperCase() },
      { rumorId: 'b', sender: OTHER, groupId: NEW, name: 'Club', receivedAt: 1000, seq: 2, matched: false, legacyGroupId: 'g'.repeat(10) },
      { rumorId: 'c', sender: hexKey(0x55), groupId: NEW, name: 'Club', receivedAt: 1000, seq: 3, matched: false, legacyGroupId: 'a'.repeat(129) },
    ];
    const store = createInviteContextStore({ port: memoryPort(records as never).port, now: () => 1000, getPending: () => [] });
    await store.load();
    expect(store.snapshot().map((r) => r.legacyGroupId)).toEqual([LEGACY, undefined, undefined]);
    expect(isGroupIdShape('a'.repeat(128))).toBe(true);
    expect(isGroupIdShape('a'.repeat(129))).toBe(false);
  });
});
