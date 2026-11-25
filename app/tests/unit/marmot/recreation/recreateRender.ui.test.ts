// @vitest-environment node
/**
 * Rendered evidence (react-dom/server, mocked contexts, no jsdom) for the recreation entry points (AC-REC-1, AC-REC-7
 * design, AC-REC-9): "Recreate group" for an eligible recreator holding the lease, "Recreate anyway" next to the link
 * once a link exists, nothing for anyone else, the link to the new group, the waiting-members list and the en/de copy.
 */
import 'fake-indexeddb/auto';
import { ChakraProvider } from '@chakra-ui/react';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GroupsPage from '@/pages/groups';
import WaitingMembersList from '@/src/components/groups/WaitingMembersList';
import { deprecatedGroupView, inviteWaitingMember, loadWaitingNames, waitingListProfiles, recreateOptionsFor, recreateStepAfter, runRecreate, waitingInviteOutcome, waitingMembersOf } from '@/src/components/groups/deprecatedGroupView';
import { getCopy } from '@/src/lib/i18n';
import type { Group } from '@/src/types';
import { installLocalStorage } from '../handlers/realApp';

const en = getCopy('en');
const de = getCopy('de');
const OWN = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const WAITING = 'c'.repeat(64);
const DEPRECATED = { reason: 'legacy' as const, at: 1 };

let copy = en;
let marmot: Record<string, unknown>;
let query: Record<string, string>;
const recreateGroup = vi.fn(async () => ({ ok: true, groupId: 'new', invited: 1, waiting: 0 }));

vi.mock('next/router', () => ({ useRouter: () => ({ query, replace: vi.fn(), push: vi.fn() }) }));
vi.mock('@/src/context/LanguageContext', () => ({ useCopy: () => copy, useLanguage: () => ({ language: 'en' }) }));
vi.mock('@/src/context/MarmotContext', () => ({
  useMarmot: () => ({ ...marmot, activeGroups: (marmot.groups as Group[]).filter((group) => !group.deprecated), deleteDeprecatedGroup: vi.fn(), recreateGroup }),
}));
vi.mock('@/src/context/NostrIdentityContext', () => ({
  useNostrIdentity: () => ({ hydrated: true, backedUp: true, pubkeyHex: OWN, privateKeyHex: null, isFreshIdentity: false }),
}));
vi.mock('@/src/context/ProfileContext', () => ({ useProfile: () => ({ profile: { nickname: 'Me', avatar: null } }) }));
vi.mock('@/src/components/HeroAccents', () => ({ default: () => null }));
vi.mock('@/src/hooks/useOutboundJoinRequests', () => ({ useOutboundJoinRequests: () => ({ records: [], loaded: true }) }));
vi.mock('@/src/context/PollStoreContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/src/context/PollStoreContext')>()),
  usePollStore: () => ({ polls: [], votes: {}, castVote: vi.fn(), closePoll: vi.fn(), createPoll: vi.fn(), loading: false }),
}));

const row = (extra: Partial<Group> = {}): Group => ({ id: 'old', name: 'Old group', createdAt: 1, relays: [], memberPubkeys: [OWN, OTHER], deprecated: DEPRECATED, adminPubkeys: [OWN], ...extra });
const liveRow = (extra: Partial<Group> = {}): Group => ({ id: 'new', name: 'New group', createdAt: 2, relays: [], memberPubkeys: [OWN], accountPubkey: OWN, ...extra });
const render = (element: React.ReactElement) => renderToStaticMarkup(createElement(ChakraProvider, null, element));
const page = () => render(createElement(GroupsPage));
const testids = (html: string) => new Set([...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

beforeEach(() => {
  vi.stubGlobal('React', React);
  installLocalStorage();
  copy = en;
  query = { id: 'old' };
  marmot = {
    accountPubkey: OWN,
    groups: [row()], pendingInvitations: [], pendingRequests: {}, ready: true, waitingForLease: false, unsupported: false, unavailableReason: null,
    getMemberProfiles: async () => [], chatVersion: 0, pollVersion: 0, isGroupDeprecated: () => true, groupSender: null, groupImages: null,
  };
});
afterEach(() => vi.unstubAllGlobals());

describe('the Recreate entry points on a deprecated group (AC-REC-1)', () => {
  it('an eligible recreator holding the lease sees "Recreate group" (en and de) and no link yet', () => {
    const ids = testids(page());
    expect(ids.has('recreate-group-btn')).toBe(true);
    expect(ids.has('recreate-anyway-btn')).toBe(false);
    expect(ids.has('deprecated-group-successor-link')).toBe(false);
    expect(text(page())).toContain(en.groups.recreate);
    copy = de;
    expect(text(page())).toContain(de.groups.recreate);
    expect(de.groups.recreate).not.toBe(en.groups.recreate);
  });

  it('is offered to a former member when the admins are unknown, and to nobody else', () => {
    marmot.groups = [row({ adminPubkeys: undefined })];
    expect(testids(page()).has('recreate-group-btn')).toBe(true);
    marmot.groups = [row({ adminPubkeys: [OTHER] })];
    expect(testids(page()).has('recreate-group-btn')).toBe(false);
    marmot.groups = [row({ adminPubkeys: undefined, memberPubkeys: [OTHER] })];
    const ids = testids(page());
    expect(ids.has('recreate-group-btn')).toBe(false);
    expect(ids.has('recreate-anyway-btn')).toBe(false);
  });

  it('eligibility follows the account that owns the rows, not the device identity key (signer accounts)', () => {
    // The device identity (`useNostrIdentity().pubkeyHex`) is OWN; the signer account that owns the rows is OTHER.
    marmot.groups = [row({ adminPubkeys: [OTHER], memberPubkeys: [OTHER] })];
    marmot.accountPubkey = OTHER;
    expect(testids(page()).has('recreate-group-btn')).toBe(true);
    marmot.groups = [row({ adminPubkeys: [OWN], memberPubkeys: [OWN] })];
    expect(testids(page()).has('recreate-group-btn')).toBe(false);
  });

  it.each([
    ['waiting for the lease', { ready: false, waitingForLease: true }],
    ['unsupported', { ready: false, unsupported: true, unavailableReason: 'nip44' }],
  ])('is not offered while %s (no session to create the group with)', (_label, patch) => {
    Object.assign(marmot, patch);
    const ids = testids(page());
    expect(ids.has('deprecated-group-detail')).toBe(true);
    expect(ids.has('recreate-group-btn')).toBe(false);
    expect(ids.has('recreate-anyway-btn')).toBe(false);
  });
});

describe('after a link exists (AC-REC-3, AC-REC-7, AC-REC-9)', () => {
  it('"Recreate group" is gone; "Recreate anyway" and the link to the new group are shown', () => {
    marmot.groups = [row({ recreatedTo: 'new' }), liveRow({ recreatedFrom: 'old' })];
    const html = page();
    const ids = testids(html);
    expect(ids.has('recreate-group-btn')).toBe(false);
    expect(ids.has('recreate-anyway-btn')).toBe(true);
    expect(ids.has('deprecated-group-successor-link')).toBe(true);
    expect(html).toContain('href="/groups?id=new"');
    expect(text(html)).toContain(`${en.groups.recreatedLink}: New group`);
    expect(text(html)).toContain(en.groups.recreateAnyway);
    // The group is still deprecated, not deleted.
    expect(ids.has('deprecated-group-badge')).toBe(true);
  });

  it('a successor whose group is absent but whose invitation is pending shows the invitation link next to "Recreate anyway" (neutral confirmation copy)', () => {
    marmot.groups = [row({ successor: { groupId: 'new', inviter: OTHER } })];
    marmot.pendingInvitations = [{ id: 'inv-1', groupId: 'new', sponsorAccount: OTHER, sponsors: [OTHER], keyPackageRef: 'k', receivedAt: 1 }];
    const html = page();
    const ids = testids(html);
    expect(ids.has('deprecated-group-invitation-link')).toBe(true);
    expect(ids.has('deprecated-group-successor-link')).toBe(false);
    expect(ids.has('recreate-anyway-btn')).toBe(true);
    expect(ids.has('recreate-group-btn')).toBe(false);
    expect(html).toContain('href="/groups?invite=inv-1"');
    expect(text(html)).toContain(en.groups.invitedToNewGroup);
    copy = de;
    expect(text(page())).toContain(de.groups.invitedToNewGroup);
    expect(de.groups.invitedToNewGroup).not.toBe(en.groups.invitedToNewGroup);
  });

  it('a stale successor (invitation declined, expired or its inviter blocked) leaves "Recreate group" and no link', () => {
    marmot.groups = [row({ successor: { groupId: 'new', inviter: OTHER } })];
    marmot.pendingInvitations = [];
    const ids = testids(page());
    expect(ids.has('recreate-group-btn')).toBe(true);
    expect(ids.has('recreate-anyway-btn')).toBe(false);
    expect(ids.has('deprecated-group-invitation-link')).toBe(false);
    expect(ids.has('deprecated-group-successor-link')).toBe(false);
  });

  it('the confirmation text of "Recreate anyway" has a neutral variant that does not claim an earlier group stays in the list', () => {
    expect(en.groups.recreateAnywayBody).toContain('stays in your list');
    expect(en.groups.recreateAnywayBodyNeutral).not.toContain('stays');
    expect(de.groups.recreateAnywayBodyNeutral).not.toBe(en.groups.recreateAnywayBodyNeutral);
  });

  it('a successor link (invitee side) keeps "Recreate anyway" for an eligible recreator', () => {
    marmot.groups = [row({ successor: { groupId: 'new', inviter: OTHER } }), liveRow()];
    const ids = testids(page());
    expect(ids.has('recreate-group-btn')).toBe(false);
    expect(ids.has('recreate-anyway-btn')).toBe(true);
    expect(ids.has('deprecated-group-successor-link')).toBe(true);
  });

  it('the link is shown to a tab without the lease, but "Recreate anyway" is not', () => {
    Object.assign(marmot, { ready: false, waitingForLease: true });
    marmot.groups = [row({ recreatedTo: 'new' }), liveRow()];
    const ids = testids(page());
    expect(ids.has('deprecated-group-successor-link')).toBe(true);
    expect(ids.has('recreate-anyway-btn')).toBe(false);
  });

  it('a link to a group that is no longer on this device renders no link, but still offers "Recreate anyway"', () => {
    marmot.groups = [row({ recreatedTo: 'gone' })];
    const ids = testids(page());
    expect(ids.has('deprecated-group-successor-link')).toBe(false);
    expect(ids.has('recreate-anyway-btn')).toBe(true);
    // A dangling link never brings the plain action back.
    expect(ids.has('recreate-group-btn')).toBe(false);
  });

  it('the button asks for "anyway" exactly when the offer is "Recreate anyway" (the action layer refuses a linked group otherwise)', () => {
    expect(recreateOptionsFor('recreate')).toEqual({ anyway: false });
    expect(recreateOptionsFor('anyway')).toEqual({ anyway: true });
  });

  it('the button wiring: "Recreate anyway" asks for confirmation, "Recreate group" does not; only an open confirmation can be confirmed', () => {
    expect(recreateStepAfter('idle', 'recreate', 'click')).toBe('running');
    expect(recreateStepAfter('idle', 'anyway', 'click')).toBe('confirming');
    expect(recreateStepAfter('idle', 'anyway', 'confirm')).toBe('idle');
    expect(recreateStepAfter('idle', 'recreate', 'confirm')).toBe('idle');
    expect(recreateStepAfter('confirming', 'anyway', 'confirm')).toBe('running');
    expect(recreateStepAfter('confirming', 'anyway', 'cancel')).toBe('idle');
    expect(recreateStepAfter('running', 'anyway', 'click')).toBe('running');
    expect(recreateStepAfter('running', 'anyway', 'cancel')).toBe('running');
    expect(recreateStepAfter('running', 'recreate', 'done')).toBe('idle');
  });

  it('runRecreate passes {anyway:true} for the anyway offer and {anyway:false} for the plain one, and reports failures', async () => {
    const action = vi.fn(async (_id: string, _options?: { anyway?: boolean }) => ({ ok: true as const, groupId: 'n', invited: 2, waiting: 1, undelivered: 1 }));
    expect(await runRecreate(action, 'old', 'anyway')).toEqual({ kind: 'done', groupId: 'n', invited: 2, waiting: 1, undelivered: 1 });
    expect(action).toHaveBeenLastCalledWith('old', { anyway: true });
    await runRecreate(action, 'old', 'recreate');
    expect(action).toHaveBeenLastCalledWith('old', { anyway: false });
    expect(await runRecreate(async () => ({ ok: false as const, error: 'x' }), 'old', 'recreate')).toEqual({ kind: 'failed' });
    expect(await runRecreate(async () => { throw new Error('boom'); }, 'old', 'recreate')).toEqual({ kind: 'failed' });
  });

  it('the page-level explicit invite: npub conversion, classification of the outcome', async () => {
    const invite = vi.fn(async (_group: string, _npub: string): Promise<{ ok: boolean; error?: string; reason?: string }> => ({ ok: true }));
    expect(await inviteWaitingMember(invite, (key) => `npub-of-${key}`, 'new', WAITING)).toBe('invited');
    expect(invite).toHaveBeenCalledWith('new', `npub-of-${WAITING}`);
    expect(waitingInviteOutcome({ ok: false, error: 'already-member' })).toBe('invited');
    expect(waitingInviteOutcome({ ok: false, error: 'no usable key package', reason: 'none-found' })).toBe('needs-update');
    expect(waitingInviteOutcome({ ok: false, error: 'no usable key package', reason: 'unsupported-format' })).toBe('needs-update');
    expect(waitingInviteOutcome({ ok: false, error: 'no usable key package', reason: 'timed-out' })).toBe('failed');
    expect(waitingInviteOutcome({ ok: false, error: 'no usable key package', reason: 'all-rejected' })).toBe('failed');
    expect(waitingInviteOutcome({ ok: false, error: 'Group is fenced' })).toBe('failed');
    expect(await inviteWaitingMember(async () => { throw new Error('x'); }, (key) => key, 'new', WAITING)).toBe('failed');
    expect(en.groups.waitingInviteFailed).not.toBe(en.groups.waitingInviteNeedsUpdate);
    expect(en.groups.waitingInviteFailed).not.toMatch(/update/i);
    expect(de.groups.waitingInviteFailed).not.toMatch(/aktualis/i);
  });

  it('waiting members take their names from the recreated-from group, not the new one; the group\'s own profile wins', async () => {
    const asked: string[] = [];
    const getMemberProfiles = async (groupId: string) => {
      asked.push(groupId);
      return groupId === 'old' ? [{ pubkeyHex: WAITING, nickname: 'Pat', avatar: null, updatedAt: '' }] : [{ pubkeyHex: WAITING, nickname: 'WRONG', avatar: null, updatedAt: '' }];
    };
    const names = await loadWaitingNames(getMemberProfiles, 'old', [WAITING, OTHER], {});
    expect(asked).toEqual(['old']);
    expect(names[WAITING]?.nickname).toBe('Pat');
    expect(names[OTHER]).toBeUndefined();
    const own = { pubkeyHex: WAITING, nickname: 'Patricia', avatar: null, updatedAt: '' };
    expect(waitingListProfiles(names, { [WAITING]: own })[WAITING]).toBe(own);
    expect(waitingListProfiles(names, {})[WAITING]?.nickname).toBe('Pat');
    // The contact cache fills gaps, and a failed read yields no names instead of throwing.
    expect((await loadWaitingNames(async () => [], 'old', [OTHER], { [OTHER]: { nickname: 'Cached', updatedAt: '' } }))[OTHER]?.nickname).toBe('Cached');
    expect(await loadWaitingNames(async () => { throw new Error('idb'); }, 'old', [WAITING], {})).toEqual({});
  });

  it('an undelivered invite is its own outcome with its own copy; the recreate toast counts it', () => {
    expect(waitingInviteOutcome({ ok: false, undelivered: true })).toBe('undelivered');
    expect(en.groups.waitingInviteUndelivered).not.toBe(en.groups.waitingInviteFailed);
    expect(de.groups.waitingInviteUndelivered).not.toBe(en.groups.waitingInviteUndelivered);
    expect(en.groups.recreated(3, 0, 1)).toBe('Group recreated. 3 invited (1 not delivered).');
    expect(de.groups.recreated(3, 2, 1)).toBe('Gruppe neu erstellt. 3 eingeladen (1 nicht zugestellt), 2 warten auf ein Update.');
    expect(en.groups.recreated(2, 0, 0)).not.toContain('waiting');
  });

  it('the view model decides: linked + eligible + lease => anyway; unlinked => recreate; not eligible => nothing', () => {
    const base = row();
    const exists = { groupIds: ['x', 'y'], pendingInvitations: [{ id: 'inv-z', groupId: 'z' }] };
    expect(deprecatedGroupView(base, OWN, true)).toMatchObject({ recreate: 'recreate', link: undefined });
    expect(deprecatedGroupView({ ...base, recreatedTo: 'x' }, OWN, true, exists)).toMatchObject({ recreate: 'anyway', link: { kind: 'group', groupId: 'x' }, anywayBody: 'earlier-stays' });
    expect(deprecatedGroupView({ ...base, successor: { groupId: 'y', inviter: OTHER } }, OWN, true, exists)).toMatchObject({ recreate: 'anyway', link: { kind: 'group', groupId: 'y' }, anywayBody: 'neutral' });
    expect(deprecatedGroupView({ ...base, successor: { groupId: 'z', inviter: OTHER } }, OWN, true, exists)).toMatchObject({ recreate: 'anyway', link: { kind: 'invitation', invitationId: 'inv-z', groupId: 'z' }, anywayBody: 'neutral' });
    // A successor that no longer resolves (declined, expired, blocked) does not take "Recreate group" away; having recreated yourself always does.
    expect(deprecatedGroupView({ ...base, successor: { groupId: 'gone', inviter: OTHER } }, OWN, true, exists)).toMatchObject({ recreate: 'recreate', link: undefined });
    expect(deprecatedGroupView({ ...base, recreatedTo: 'gone' }, OWN, true, exists)).toMatchObject({ recreate: 'anyway', link: undefined, anywayBody: 'neutral' });
    expect(deprecatedGroupView(base, OTHER, true)).toMatchObject({ recreate: undefined });
    expect(deprecatedGroupView(base, OWN, false)).toMatchObject({ recreate: undefined });
    expect(deprecatedGroupView(base, null, true)).toMatchObject({ recreate: undefined });
  });
});

describe('waiting members of a recreated group (AC-REC-4)', () => {
  const group = liveRow({ memberPubkeys: [OWN, OTHER], waitingMemberPubkeys: [OTHER, WAITING] });

  it('lists the waiting members that are not in the group yet, each with an explicit Invite', () => {
    expect(waitingMembersOf(group)).toEqual([WAITING]);
    const html = render(createElement(WaitingMembersList, { group, isAdmin: true, profiles: { [WAITING]: { pubkeyHex: WAITING, nickname: 'Pat', avatar: null, updatedAt: '' } }, onInvite: async () => 'invited' as const }));
    const ids = testids(html);
    expect(ids.has(`waiting-member-${WAITING}`)).toBe(true);
    expect(ids.has(`waiting-invite-${WAITING}`)).toBe(true);
    expect(ids.has(`waiting-member-${OTHER}`)).toBe(false);
    expect(text(html)).toContain(en.groups.waitingHeading);
    expect(text(html)).toContain('Pat');
    expect(text(html)).toContain(en.groups.waitingInvite);
  });

  it('is invisible to a non-admin and when nobody waits; German copy differs', () => {
    expect(testids(render(createElement(WaitingMembersList, { group, isAdmin: false, profiles: {}, onInvite: async () => 'invited' as const }))).size).toBe(0);
    expect(testids(render(createElement(WaitingMembersList, { group: liveRow(), isAdmin: true, profiles: {}, onInvite: async () => 'invited' as const }))).size).toBe(0);
    for (const key of ['recreate', 'recreateAnyway', 'recreateFailed', 'recreatedLink', 'waitingHeading', 'waitingInvite', 'waitingInviteNeedsUpdate', 'waitingInviteFailed', 'recreateAnywayBody', 'recreateAnywayConfirm'] as const) {
      expect(de.groups[key], key).not.toBe(en.groups[key]);
      expect(de.groups[key].length).toBeGreaterThan(0);
    }
    expect(de.groups.recreated(2, 1, 0)).not.toBe(en.groups.recreated(2, 1, 0));
    expect(en.groups.recreated(2, 0, 0)).not.toContain('waiting');
    expect(en.groups.recreated(2, 1, 0)).toContain('1 waiting');
  });
});
