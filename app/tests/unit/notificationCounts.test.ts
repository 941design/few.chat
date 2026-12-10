/**
 * Unit tests for `notificationCounts.ts` — the pure derivation that replaced
 * the notification bell's flat total with per-domain and per-entity pill
 * counts (epic: obsolete-notification-bell).
 *
 * These assert unread message counts on cards and the combined totals in
 * navigation, where contact requests and group invitations also contribute.
 */
import { describe, it, expect } from 'vitest';
import {
  groupCardTotal,
  contactUnreadCount,
  contactsDomainTotal,
  groupsDomainTotal,
  type NotificationSlices,
} from '@/src/lib/notificationCounts';

const empty: NotificationSlices = {
  counts: {},
  joinRequests: {},
  directMessages: {},
  inviteExpiries: {},
  pendingContacts: {},
};

function slices(partial: Partial<NotificationSlices>): NotificationSlices {
  return { ...empty, ...partial };
}

describe('groupCardTotal (AC-CARD-1)', () => {
  it('sums counts + joinRequests + inviteExpiries for the group', () => {
    const s = slices({
      counts: { g1: 5, g2: 1 },
      joinRequests: { g1: 2 },
      inviteExpiries: { g1: 1, g2: 3 },
    });
    expect(groupCardTotal(s, 'g1')).toBe(8);
    expect(groupCardTotal(s, 'g2')).toBe(4);
  });

  it('returns 0 for a group absent from every slice', () => {
    expect(groupCardTotal(empty, 'nope')).toBe(0);
  });
});

describe('contactUnreadCount', () => {
  it('counts unread DMs separately from the contact request', () => {
    const s = slices({ directMessages: { peer: 2 }, pendingContacts: { peer: 1 } });
    expect(contactUnreadCount(s, 'peer')).toBe(2);
  });

  it('counts DMs alone when not pending', () => {
    expect(contactUnreadCount(slices({ directMessages: { peer: 5 } }), 'peer')).toBe(5);
  });

  it('returns zero unread messages for a contact request alone', () => {
    expect(contactUnreadCount(slices({ pendingContacts: { peer: 1 } }), 'peer')).toBe(0);
  });

  it('returns 0 for an unknown peer', () => {
    expect(contactUnreadCount(empty, 'unknown')).toBe(0);
  });
});

describe('contactsDomainTotal (AC-NAV-1)', () => {
  it('sums every directMessages + pendingContacts entry', () => {
    const s = slices({
      directMessages: { a: 2, b: 3 },
      pendingContacts: { a: 1, c: 1 },
    });
    expect(contactsDomainTotal(s)).toBe(7);
  });

  it('is 0 for empty slices', () => {
    expect(contactsDomainTotal(empty)).toBe(0);
  });
});

describe('groupsDomainTotal (AC-NAV-2)', () => {
  it('sums counts + joinRequests + inviteExpiries + pendingInvitationCount', () => {
    const s = slices({
      counts: { g1: 5, g2: 1 },
      joinRequests: { g1: 2 },
      inviteExpiries: { g2: 3 },
    });
    expect(groupsDomainTotal(s, 4)).toBe(15);
  });

  it('folds in pendingInvitationCount even when all unread slices are empty', () => {
    expect(groupsDomainTotal(empty, 3)).toBe(3);
  });

  it('treats a zero invitation count as no contribution', () => {
    expect(groupsDomainTotal(slices({ counts: { g1: 2 } }), 0)).toBe(2);
  });
});

describe('count parity (INV-C)', () => {
  it('AC-PARITY-2: groupsDomainTotal == sum of group card totals + pending invitations', () => {
    const s = slices({
      counts: { g1: 5 },
      joinRequests: { g1: 2, g2: 1 },
      inviteExpiries: { g3: 3 },
    });
    const pendingInvitationCount = 2; // no group card — counted at nav level
    const groupIds = new Set([
      ...Object.keys(s.counts),
      ...Object.keys(s.joinRequests),
      ...Object.keys(s.inviteExpiries),
    ]);
    const summedCards = [...groupIds].reduce((acc, g) => acc + groupCardTotal(s, g), 0);
    expect(summedCards + pendingInvitationCount).toBe(
      groupsDomainTotal(s, pendingInvitationCount),
    );
  });
});
