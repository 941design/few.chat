// E2E: remembered decisions across admins
//
// AC-FLOW-4: a denial by one admin removes the row for every admin, and the denied request does not
//            reappear for an admin promoted afterwards (the denial record travels with the handover and
//            suppresses the request that is still stored on the relay).
// AC-FLOW-8: a requester approved through a link and later removed does not show up as a pending
//            request for a member promoted afterwards (AC-ADM-11), while a request that was never
//            decided does (positive anchor: the handover and backfill really ran).
//
// Every peer acts through the app in its own browser context (AC-FLOW-7).

import { openGroupSettings } from './helpers/group-settings';
import { test, expect } from '@playwright/test';
import { USER_A, USER_B, USER_C, USER_D, computeTestKeypairs } from './helpers/auth-helpers';
import {
  approve, boot, closeAll, expectNoProfileLeak, linkKeyPubkey, rowTestId, createGroup, createInviteLink, deny, expectHoldsLink, expectJoined, expectRequestVisible,
  expectSelfAdmin, gotoGroups, inviteAndJoin, openGroupDetail, promote, removeMember, requestRow, requestToJoin,
  short, waitForKeyPackages, type Session,
} from './helpers/cross-admin';

test.beforeEach(async () => {
  await computeTestKeypairs({ perTest: true });
});

test('AC-FLOW-4: a denial removes the row for all admins and the request does not reappear for a later-promoted admin', async ({ browser }) => {
  test.setTimeout(600_000);
  const group = 'Denial Propagation';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const creator = await boot(browser, USER_A, 'Aspenwood');
    const coAdmin = await boot(browser, USER_B, 'Brooklinen');
    const requester = await boot(browser, USER_C, 'Coralreefs');
    const later = await boot(browser, USER_D, 'Danaville');
    sessions.push(creator, coAdmin, requester, later);

    await waitForKeyPackages(coAdmin.page, USER_B);
    await waitForKeyPackages(later.page, USER_D);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, coAdmin.page, USER_B, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, later.page, USER_D, group);
    await promote(creator.page, USER_B, group);
    await expectSelfAdmin(coAdmin.page, USER_B, group);

    const link = await createInviteLink(creator.page, group);
    await requestToJoin(requester.page, link);
    await expectRequestVisible(creator.page, group, 'Coralreefs');
    await expectRequestVisible(coAdmin.page, group, 'Coralreefs');

    // One admin denies; the other admin's row disappears live, without a reload. The app keeps ONE pending
    // row per requester per group, so absence is keyed on the denied row's event id, never on the name.
    const deniedRow = await rowTestId(coAdmin.page, 'Coralreefs');
    expect(await rowTestId(creator.page, 'Coralreefs')).toBe(deniedRow);
    await deny(coAdmin.page, 'Coralreefs');
    await expect(creator.page.getByTestId(deniedRow)).toHaveCount(0, { timeout: 90_000 });
    await expect(requestRow(creator.page, 'Coralreefs')).toHaveCount(0, { timeout: 90_000 });

    // The requester is not told: still waiting, and not in the group.
    await gotoGroups(requester.page);
    await expect(requester.page.locator('[data-testid^="group-card-"]', { hasText: group })).toHaveCount(0);

    // Positive control for the absence check below: the SAME requester asks again on a DIFFERENT live
    // link (AC-ADM-5: that request must appear) as a NEW row (different event id). A later-promoted admin
    // must show that new row and never the denied row id.
    const link2 = await createInviteLink(creator.page, group);
    await requestToJoin(requester.page, link2);
    await expectRequestVisible(creator.page, group, 'Coralreefs');
    await expectRequestVisible(coAdmin.page, group, 'Coralreefs');
    const liveRow = await rowTestId(creator.page, 'Coralreefs');
    expect(liveRow).not.toBe(deniedRow);
    expect(await rowTestId(coAdmin.page, 'Coralreefs')).toBe(liveRow);
    await expect(creator.page.getByTestId(deniedRow)).toHaveCount(0);
    await expect(coAdmin.page.getByTestId(deniedRow)).toHaveCount(0);

    // A member promoted AFTER the denial receives both links ...
    await promote(creator.page, USER_D, group);
    await expectSelfAdmin(later.page, USER_D, group);
    await expectHoldsLink(later, link);
    await expectHoldsLink(later, link2);
    // ... shows the live link's request (handover and backfill ran) but not the denied one,
    // although both are still stored on the relay; before and after a reload.
    await expect(later.page.getByTestId(liveRow)).toBeVisible({ timeout: 120_000 });
    await expect(later.page.getByTestId(deniedRow)).toHaveCount(0);
    await later.page.reload();
    await expect(later.page.getByTestId('group-settings-page')).toBeVisible({ timeout: 60_000 });
    await expect(later.page.getByTestId(liveRow)).toBeVisible({ timeout: 60_000 });
    await expect(later.page.getByTestId(deniedRow)).toHaveCount(0);
    expect(await rowTestId(later.page, 'Coralreefs')).toBe(liveRow);

    // AC-PRIV-1a
    await expectNoProfileLeak(creator.page, {
      participants: [USER_A, USER_B, USER_C, USER_D], linkKeys: [linkKeyPubkey(link), linkKeyPubkey(link2)],
      nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs', 'Danaville'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});

test('AC-FLOW-8: an approved-then-removed requester is not a pending request for a member promoted afterwards', async ({ browser }) => {
  test.setTimeout(600_000);
  const group = 'Approve Then Remove';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const creator = await boot(browser, USER_A, 'Aspenwood');
    const later = await boot(browser, USER_B, 'Brooklinen');
    const approved = await boot(browser, USER_C, 'Coralreefs');
    const undecided = await boot(browser, USER_D, 'Danaville');
    sessions.push(creator, later, approved, undecided);

    await waitForKeyPackages(later.page, USER_B);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, later.page, USER_B, group);

    const link = await createInviteLink(creator.page, group);
    await requestToJoin(approved.page, link);
    await expectRequestVisible(creator.page, group, 'Coralreefs');
    const approvedRow = await rowTestId(creator.page, 'Coralreefs');
    await approve(creator.page, 'Coralreefs');
    await expectJoined(approved.page, group);
    await openGroupDetail(creator.page, group);
    await openGroupSettings(creator.page);
    await expect(creator.page.getByTestId(`member-item-${short(USER_C)}`)).toBeVisible({ timeout: 60_000 });

    // A second request on the same, still live link is left undecided.
    await requestToJoin(undecided.page, link);
    await expectRequestVisible(creator.page, group, 'Danaville');

    // The approved requester is removed again.
    await removeMember(creator.page, USER_C, group);

    // A member promoted now receives the link.
    await promote(creator.page, USER_B, group);
    await expectSelfAdmin(later.page, USER_B, group);
    await expectHoldsLink(later, link);

    // The undecided request shows (the handover and backfill ran) ...
    await expectRequestVisible(later.page, group, 'Danaville', 120_000);
    // ... the approved-then-removed requester's old request does not.
    await expect(later.page.getByTestId(approvedRow)).toHaveCount(0);
    await expect(requestRow(later.page, 'Coralreefs')).toHaveCount(0);
    await later.page.reload();
    await expect(later.page.getByTestId('group-settings-page')).toBeVisible({ timeout: 60_000 });
    await expect(requestRow(later.page, 'Danaville')).toBeVisible({ timeout: 60_000 });
    await expect(later.page.getByTestId(approvedRow)).toHaveCount(0);
    await expect(requestRow(later.page, 'Coralreefs')).toHaveCount(0);

    // AC-PRIV-1a
    await expectNoProfileLeak(creator.page, {
      participants: [USER_A, USER_B, USER_C, USER_D], linkKeys: [linkKeyPubkey(link)],
      nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs', 'Danaville'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});
