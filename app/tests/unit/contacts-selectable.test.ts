import { describe, expect, it } from 'vitest';
import { selectableContactsForGroup } from '@/src/lib/contacts';
import type { ContactListItem } from '@/src/lib/contacts';

function makeContact(pubkeyHex: string, overrides: Partial<ContactListItem> = {}): ContactListItem {
  return {
    pubkeyHex,
    firstSeenAt: '2026-01-01T00:00:00.000Z',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    archivedAt: null,
    nickname: '',
    avatar: null,
    updatedAt: null,
    isArchived: false,
    isPendingConfirmation: false,
    ...overrides,
  };
}

const ALICE = 'aa11';
const BOB = 'bb22';
const CAROL = 'cc33';

describe('selectableContactsForGroup', () => {
  it('omits members regardless of confirmation, casing or contact state', () => {
    const contacts = [makeContact(ALICE), makeContact(BOB, { isPendingConfirmation: true })];
    expect(selectableContactsForGroup(contacts, { memberPubkeys: [ALICE.toUpperCase(), BOB] })).toEqual([]);
  });

  it('preserves order and disables unconfirmed contacts without hiding them', () => {
    const pending = makeContact(CAROL, { isPendingConfirmation: true });
    const confirmed = makeContact(ALICE);
    expect(selectableContactsForGroup([pending, makeContact(BOB), confirmed], { memberPubkeys: [BOB] }))
      .toEqual([{ contact: pending, selectable: false }, { contact: confirmed, selectable: true }]);
  });

  it('omits blocked identities and deduplicates legacy spellings', () => {
    const first = makeContact(ALICE);
    const contacts = [
      makeContact(BOB), first, makeContact(ALICE.toUpperCase()),
      makeContact(BOB.toUpperCase(), { isArchived: true }),
    ];
    expect(selectableContactsForGroup(contacts, { memberPubkeys: [] })).toEqual([{ contact: first, selectable: true }]);
  });
});
