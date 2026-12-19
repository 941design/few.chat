// @vitest-environment node
/**
 * Rendered evidence (react-dom/server, mocked contexts, no jsdom) for the deprecated-group UI wiring: the detail in
 * every availability state, the read-only chat and polls, the translated notice, the unavailable badge, the lease-
 * gated delete with its confirmation, and the session-built sender's refusal.
 */
import 'fake-indexeddb/auto';
import { ChakraProvider } from '@chakra-ui/react';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarmotGroup } from '@941design/marmot';
import GroupsPage from '@/pages/groups';
import GroupCard from '@/src/components/groups/GroupCard';
import { POLLS_ENABLED } from '@/src/config/features';
import PollPanel from '@/src/components/groups/PollPanel';
import ReactionBadgeRow from '@/src/components/chat/ReactionBadgeRow';
import DeleteDeprecatedGroupButton from '@/src/components/groups/DeleteDeprecatedGroupButton';
import { deleteStepAfter } from '@/src/components/groups/deprecatedGroupView';
import { getCopy } from '@/src/lib/i18n';
import { AppThemeProvider } from '@/src/hooks/useMoodTheme';
import { createGroupSessionHistory } from '@/src/lib/marmot/groupSessionHistory';
import type { Group } from '@/src/types';
import { installLocalStorage } from '../handlers/realApp';

const en = getCopy('en');
const de = getCopy('de');
const OWN = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const DEPRECATED = { reason: 'legacy' as const, at: 1 };

let copy = en;
let marmot: Record<string, unknown>;
let query: Record<string, string>;
let pollStore: { polls: unknown[]; votes: Record<string, unknown[]> };
const deleteDeprecatedGroup = vi.fn(async () => 'deleted');

vi.mock('next/router', () => ({ useRouter: () => ({ query, replace: vi.fn(), push: vi.fn() }) }));
vi.mock('@/src/context/LanguageContext', () => ({ useCopy: () => copy, useLanguage: () => ({ language: 'en' }) }));
vi.mock('@/src/context/MarmotContext', () => ({
  useMarmot: () => ({ ...marmot, activeGroups: (marmot.groups as Group[]).filter((group) => !group.deprecated), deleteDeprecatedGroup }),
}));
vi.mock('@/src/context/NostrIdentityContext', () => ({
  useNostrIdentity: () => ({ hydrated: true, backedUp: true, pubkeyHex: OWN, privateKeyHex: null, isFreshIdentity: false }),
}));
vi.mock('@/src/context/ProfileContext', () => ({ useProfile: () => ({ profile: { nickname: 'Me', avatar: null } }) }));
vi.mock('@/src/components/HeroAccents', () => ({ default: () => null }));
vi.mock('@/src/hooks/useOutboundJoinRequests', () => ({ useOutboundJoinRequests: () => ({ records: [], loaded: true }) }));
vi.mock('@/src/context/PollStoreContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/src/context/PollStoreContext')>()),
  usePollStore: () => ({ ...pollStore, castVote: vi.fn(), closePoll: vi.fn(), createPoll: vi.fn(), loading: false }),
}));

const row = (extra: Partial<Group> = {}): Group => ({ id: 'old', name: 'Old group', createdAt: 1, relays: [], memberPubkeys: [OWN, OTHER], deprecated: DEPRECATED, ...extra });
const poll = { id: 'p1', groupId: 'old', title: 'Which?', options: [{ id: 'A', label: 'one' }], pollType: 'singlechoice', creatorPubkey: OTHER, createdAt: 1, closed: false };

const render = (element: React.ReactElement) => renderToStaticMarkup(
  createElement(AppThemeProvider, { children: createElement(ChakraProvider, null, element) }),
);
const page = () => render(createElement(GroupsPage));
const testids = (html: string) => new Set([...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]));

beforeEach(() => {
  vi.stubGlobal('React', React);
  installLocalStorage();
  copy = en;
  query = { id: 'old' };
  pollStore = { polls: [poll], votes: {} };
  marmot = {
    accountPubkey: OWN,
    groups: [row({ adminPubkeys: [OWN] })], pendingInvitations: [], pendingRequests: {}, ready: false, waitingForLease: false,
    unsupported: false, unavailableReason: null, getMemberProfiles: async () => [], chatVersion: 0, pollVersion: 0,
    isGroupDeprecated: () => true, groupSender: null, groupImages: null,
  };
  deleteDeprecatedGroup.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe.each([
  { state: 'waiting for the lease', patch: { waitingForLease: true }, deletable: false },
  { state: 'unsupported', patch: { unsupported: true, unavailableReason: 'nip44' }, deletable: false },
  { state: 'holding the lease', patch: { ready: true }, deletable: true },
])('deprecated detail while $state (H3)', ({ patch, deletable, state }) => {
  it('renders the read-only history view, never the availability screen', () => {
    Object.assign(marmot, patch);
    const html = page();
    const ids = testids(html);
    expect(html.includes(en.groups.leaseHeldElsewhere)).toBe(state === 'waiting for the lease');
    expect(ids.has('deprecated-group-detail')).toBe(true);
    expect(ids.has('deprecated-group-notice')).toBe(true);
    expect(ids.has('deprecated-group-badge')).toBe(true);
    expect(ids.has('group-detail-loading')).toBe(false);
    expect(ids.has('group-detail-page')).toBe(false);
    // No composer, no group actions; polls are history only (GroupChat/PollPanel read-only).
    for (const live of ['chat-input', 'chat-send-btn', 'invite-member-btn', 'leave-group-btn', 'create-poll-btn', 'rename-group-btn']) expect(ids.has(live), live).toBe(false);
    expect(ids.has('poll-history-card-p1')).toBe(POLLS_ENABLED);
    expect(ids.has('poll-vote-btn-p1')).toBe(false);
    // The delete is offered to the lease holder only; a waiting tab says why instead.
    expect(ids.has('delete-deprecated-group-btn'), state).toBe(deletable);
    expect(ids.has('deprecated-group-lease-held')).toBe(state === 'waiting for the lease');
    // The confirmation is closed until the trigger is used.
    expect(ids.has('delete-deprecated-group-modal')).toBe(false);
  });
});

describe('notice (AC-VIEW-3)', () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('eligible recreators get the recreate sentence, in en and in de', () => {
    marmot.ready = true;
    expect(text(page())).toContain(`${en.groups.deprecatedNotice} ${en.groups.deprecatedNoticeRecreatable}`);
    copy = de;
    expect(text(page())).toContain(`${de.groups.deprecatedNotice} ${de.groups.deprecatedNoticeRecreatable}`);
  });

  it('other members get the unavailable sentence only', () => {
    marmot.ready = true;
    marmot.groups = [row({ adminPubkeys: [OTHER] })];
    const html = text(page());
    expect(html).toContain(en.groups.deprecatedNotice);
    expect(html).not.toContain(en.groups.deprecatedNoticeRecreatable);
  });

  it('every deprecated string has a different German text', () => {
    for (const key of ['deprecatedBadge', 'deprecatedNotice', 'deprecatedNoticeRecreatable', 'deprecatedDelete', 'deprecatedDeleteBody', 'deprecatedDeleteConfirm', 'deprecatedDeleteFailed'] as const) {
      expect(de.groups[key], key).not.toBe(en.groups[key]);
      expect(de.groups[key].length, key).toBeGreaterThan(0);
    }
  });
});

describe('groups list', () => {
  beforeEach(() => { query = {}; });

  it('marks a deprecated group Unavailable in the list, also while no client runs (H2)', () => {
    Object.assign(marmot, { unsupported: true, unavailableReason: 'nip44' });
    const html = page();
    expect(html).toContain('data-testid="group-card-old"');
    expect(html).toContain('data-testid="group-deprecated-badge-old"');
    expect(html).toContain(en.groups.deprecatedBadge);
  });

  it('a live group card has no Unavailable badge', () => {
    const html = render(createElement(GroupCard, { group: row({ deprecated: undefined }) }));
    expect(html).toContain('data-testid="group-card-old"');
    expect(html).not.toContain('group-deprecated-badge-old');
    expect(render(createElement(GroupCard, { group: row() }))).toContain('group-deprecated-badge-old');
  });
});

describe('polls panel', () => {
  it('read-only shows history cards without vote controls; live shows vote controls', () => {
    const readOnly = testids(render(createElement(PollPanel, { pubkey: OWN, profileMap: {}, readOnly: true })));
    expect(readOnly.has('poll-history-card-p1')).toBe(true);
    expect(readOnly.has('poll-vote-btn-p1')).toBe(false);
    const live = testids(render(createElement(PollPanel, { pubkey: OWN, profileMap: {} })));
    expect(live.has('poll-vote-btn-p1')).toBe(true);
  });
});

describe('delete confirmation (AC-VIEW-4)', () => {
  it('renders only the trigger, with the confirmation closed and nothing deleted', () => {
    const html = render(createElement(DeleteDeprecatedGroupButton, { groupId: 'old' }));
    expect(html).toContain('data-testid="delete-deprecated-group-btn"');
    expect(html).not.toContain('delete-deprecated-group-confirm-btn');
    expect(deleteDeprecatedGroup).not.toHaveBeenCalled();
  });

  it('the trigger only opens the confirmation; only an open confirmation can start a delete', () => {
    expect(deleteStepAfter('idle', 'open')).toBe('confirming');
    expect(deleteStepAfter('idle', 'confirm')).toBe('idle');
    expect(deleteStepAfter('confirming', 'confirm')).toBe('deleting');
    expect(deleteStepAfter('confirming', 'cancel')).toBe('idle');
    expect(deleteStepAfter('deleting', 'open')).toBe('deleting');
    expect(deleteStepAfter('deleting', 'done')).toBe('idle');
  });
});

describe('W1: the session-built sender', () => {
  it('refuses a deprecated group and still sends to a live one', async () => {
    const make = (deprecated: boolean) => createGroupSessionHistory({
      pubkey: OWN, leaseHeld: () => true, onLegacyPublications: vi.fn(), groupOf: async () => undefined, enqueue: () => undefined,
      getActiveGroupId: () => null, sendOwnProfile: async () => undefined, onChatChanged: vi.fn(), onReactionsChanged: vi.fn(),
      onPollsChanged: vi.fn(), onProfilesChanged: vi.fn(), heldGroupIds: () => [], isGroupDeprecated: () => deprecated,
    });
    const send = vi.fn(async () => undefined);
    const group = { id: 'old', send, pendingIntents: async () => [], synced: async () => undefined } as unknown as MarmotGroup;
    const refused = make(true);
    await expect((async () => refused.sender.sendGroupRumor(group, 9, 'x', []))()).rejects.toMatchObject({ code: 'group-deprecated' });
    expect(() => refused.sender.prepare(group, 9, 'x', [])).toThrow(/deprecated/);
    expect(send).not.toHaveBeenCalled();
    await refused.dispose();
    const live = make(false);
    await live.sender.sendGroupRumor(group, 9, 'x', []);
    expect(send).toHaveBeenCalledOnce();
    await live.dispose();
  });
});

describe('reaction badges in a read-only view', () => {
  const message = { id: 'm1', content: 'hello', senderPubkey: OTHER, groupId: 'old', createdAt: 1 };
  const aggregates = [{ emoji: '👍', count: 2, reactors: [OTHER, OWN], selfReacted: true }];
  const badges = (onReact?: () => Promise<void>) => render(createElement(ReactionBadgeRow, {
    messageId: 'm1', message: message as never, aggregates: aggregates as never, onReact, profileMap: {}, selfPubkey: OWN,
  }));

  it('shows the badge and count without a toggle when no onReact is given', () => {
    const html = badges();
    expect(html).toContain('data-testid="reaction-badge-m1-👍"');
    expect(html).toContain('data-testid="reaction-count-m1-👍"');
    expect(html).not.toMatch(/<button[^>]*reaction-badge/);
  });

  it('keeps the badge a button when reactions are enabled', () => {
    expect(badges(async () => undefined)).toMatch(/<button[^>]*reaction-badge-m1-👍/);
  });
});
