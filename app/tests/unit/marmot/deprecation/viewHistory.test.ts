// @vitest-environment node
/**
 * Remediation of the deprecated view: the stored history of a group without a live handle is loaded (AC-VIEW-1),
 * a group that becomes deprecated retires its counters (AC-VIEW-6), and live features consume `activeGroups`.
 */
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clear, createStore } from 'idb-keyval';
import { appendMessage } from '@/src/lib/marmot/chatPersistence';
import { loadGroupMessageUpdate, seedGroupMessages } from '@/src/context/ChatStoreContext';
import { retireDeprecatedCounters } from '@/src/lib/marmot/deprecation';
import { activeGroups } from '@/src/lib/marmot/deprecatedRow';
import { clearJoinRequestGroup, incrementJoinRequest, incrementUnread, useUnreadCounts } from '@/src/lib/unreadStore';
import { installLocalStorage } from '../handlers/realApp';

vi.mock('react', async (importOriginal) => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, snapshot: () => unknown) => snapshot() }));

const GROUP_ID = 'ab'.repeat(32);
const OWN = 'aa'.repeat(32);
const read = (relative: string) => readFileSync(path.resolve(__dirname, '../../../../', relative), 'utf8');

describe('history of a group without a live handle (AC-VIEW-1)', () => {
  beforeEach(async () => { installLocalStorage(); await clear(createStore('keyval-store', 'keyval')); });

  it('returns the stored messages for (groupId, group = null)', async () => {
    await appendMessage(GROUP_ID, { id: 'm1', content: 'kept', senderPubkey: 'bb'.repeat(32), groupId: GROUP_ID, createdAt: 1 });
    const view = (await loadGroupMessageUpdate(GROUP_ID))(seedGroupMessages(GROUP_ID, null, OWN));
    expect(view.map((m) => m.content)).toEqual(['kept']);
  });

  it('has no optimistic seed without a handle, and no view without a group id', async () => {
    expect(seedGroupMessages(GROUP_ID, null, OWN)).toEqual([]);
    expect((await loadGroupMessageUpdate(null))([])).toEqual([]);
  });

  it('the provider effect no longer gates the read on the handle', () => {
    const source = read('src/context/ChatStoreContext.tsx');
    expect(source).toContain('loadGroupMessageUpdate(groupId, pubkey,');
    expect(source).not.toMatch(/if \(!groupId \|\| !group\) \{\s*setMessages\(\[\]\)/);
  });
});

describe('counters of a group that becomes deprecated (AC-VIEW-6)', () => {
  beforeEach(() => { installLocalStorage(); });

  it('clears its unread and join-request slices once, and only for the id that became deprecated', () => {
    clearJoinRequestGroup('g-old'); clearJoinRequestGroup('g-live');
    incrementUnread('g-old'); incrementJoinRequest('g-old'); incrementUnread('g-live');
    const before = useUnreadCounts();
    expect(before.counts['g-old']).toBe(1);
    expect(before.joinRequests['g-old']).toBe(1);
    const next = retireDeprecatedCounters([{ id: 'g-old', deprecated: { reason: 'legacy', at: 1 } }, { id: 'g-live' }], new Set());
    expect([...next]).toEqual(['g-old']);
    const after = useUnreadCounts();
    expect(after.counts['g-old']).toBeUndefined();
    expect(after.joinRequests['g-old']).toBeUndefined();
    expect(after.counts['g-live']).toBe(1);
  });

  it('does not retire an id that was already deprecated', () => {
    const clearUnread = vi.fn(); const clearJoinRequests = vi.fn();
    retireDeprecatedCounters([{ id: 'g', deprecated: true }], new Set(['g']), { clearUnread, clearJoinRequests });
    expect(clearUnread).not.toHaveBeenCalled();
    expect(clearJoinRequests).not.toHaveBeenCalled();
  });
});

describe('activeGroups', () => {
  it('drops deprecated rows', () => {
    expect(activeGroups([{ id: 'a' }, { id: 'b', deprecated: { reason: 'legacy' } }]).map((g) => g.id)).toEqual(['a']);
  });

  it('every live-feature consumer reads activeGroups from the context, not the raw list', () => {
    for (const file of ['src/components/AccountSession.tsx', 'pages/contacts.tsx', 'src/components/contacts/AddToGroupsButton.tsx', 'src/components/ProfileHealWatcher.tsx', 'src/components/calls/IncomingCallWatcher.tsx', 'src/components/groups/InviteAwaitingBanner.tsx', 'src/components/groups/JoinRequestCard.tsx']) {
      expect(read(file), file).toMatch(/activeGroups: groups/);
    }
    expect(read('src/context/MarmotContext.tsx')).toContain('activeGroups, pendingInvitations');
  });
});

describe('page and chat store guards', () => {
  it('the active-view and manage-links effects skip a deprecated group', () => {
    const page = read('pages/groups.tsx');
    expect(page).toMatch(/group\?\.id !== id \|\| isDeprecated\(group\)\) return;\s*const update = \(\) => \{\s*if \(document\.visibilityState === 'visible' && document\.hasFocus\(\)\) \{\s*setActiveView/);
    expect(page).toContain('groupResolved: ready && !!group && !isDeprecated(group),');
    expect(page).toContain("group?.id !== id || isDeprecated(group)) return;\n    void markInviteExpiriesRead");
  });

  it('delete, edit and retry refuse a deprecated group before the missing-handle check', () => {
    const source = read('src/context/ChatStoreContext.tsx');
    const order = /if \(groupId\) assertGroupNotDeprecated\(groupId, isGroupDeprecated\);\n\s+if \(!groupId \|\| !group \|\| !groupSender \|\| !privateKeyHex\) return;/g;
    expect(source.match(order)?.length).toBe(3); // delete, edit, reaction
    expect(source).toMatch(/retryMessage = useCallback\(async \(id: string\) => \{\n\s+if \(groupId\) assertGroupNotDeprecated/);
  });

  it('the poll creator line is translated in en and de and used by all three cards', () => {
    expect(read('src/lib/i18n.ts').match(/byCreator:/g)?.length).toBe(3);
    for (const file of ['PollCard', 'PollResultsCard', 'PollPanel']) {
      expect(read(`src/components/groups/${file}.tsx`), file).toContain('copy.polls.byCreator(creatorName)');
    }
  });
});
