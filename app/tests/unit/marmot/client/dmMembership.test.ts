import { expect, it, vi } from 'vitest';
import { deprecatedGroupPeers, isAllowedDmSender, selectDmMembership } from '@/src/lib/walledGarden';

it('uses the overlay in a waiting tab and the real roster while holding the lease', () => {
  const members = vi.fn(() => ['peer']);
  const overlay = [{ memberPubkeys: ['peer'] }];
  const live = [{ members }];
  const allowed = (leaseHeld: boolean) => isAllowedDmSender(
    'PEER', selectDmMembership(overlay, live, leaseHeld), new Set(), 'own',
  );
  expect(allowed(false)).toBe(true);
  expect(members).not.toHaveBeenCalled();
  expect(allowed(true)).toBe(true);
  members.mockReturnValue([]);
  expect(allowed(true)).toBe(false);
});

it('remembers the former members of deprecated groups (not the account itself), so the stranger sweep keeps their DMs', () => {
  const OWN = 'aa'.repeat(32);
  const PEER = 'BB'.repeat(32);
  const overlay = [
    { memberPubkeys: [OWN, PEER, 'cc'.repeat(32)], deprecated: { reason: 'legacy' as const, at: 1 } },
    { memberPubkeys: ['dd'.repeat(32)] },
  ];
  const peers = deprecatedGroupPeers(overlay, OWN.toUpperCase());
  expect(peers.sort()).toEqual(['bb'.repeat(32), 'cc'.repeat(32)]);
  // Without the remembered peers a DM from the former member is dropped; with them it is let through.
  const roster = selectDmMembership(overlay, [], false);
  expect(isAllowedDmSender(PEER, roster, new Set(), OWN)).toBe(false);
  expect(isAllowedDmSender(PEER, roster, new Set(peers), OWN)).toBe(true);
});
