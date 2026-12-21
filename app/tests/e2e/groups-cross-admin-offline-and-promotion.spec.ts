// E2E: cross-admin visibility for admins that are not online / not yet admin when a request is sent
//
// AC-FLOW-2: a co-admin that is offline while the link is created and the request is sent sees the
//            request after coming back (link replicated over the admin channel + link-key backfill).
// AC-FLOW-3: a request sent BEFORE an admin's promotion becomes visible to that admin without a reload
//            (handover on promotion starts the link-key subscription and backfills).
//
// Every peer acts through the app in its own browser context (AC-FLOW-7). "Offline" is a network-edge
// switch on the peer's WebSocket (helpers/relay-gate.ts): it neither publishes nor signs anything.

import { openGroupSettings } from './helpers/group-settings';
import { test, expect } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import {
  approve, boot, closeAll, expectNoProfileLeak, linkKeyPubkey, createGroup, createInviteLink, expectJoined, expectRequestVisible, expectSelfAdmin,
  inviteAndJoin, openGroupDetail, promote, requestRow, requestToJoin, short, waitForKeyPackages, type Session,
} from './helpers/cross-admin';

test.beforeEach(async () => {
  await computeTestKeypairs({ perTest: true });
});

test('AC-FLOW-2: a co-admin that was offline during link creation and request send sees the request after coming back', async ({ browser }) => {
  test.setTimeout(480_000);
  const group = 'Offline Co-Admin';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const creator = await boot(browser, USER_A, 'Aspenwood');
    const coAdmin = await boot(browser, USER_B, 'Brooklinen');
    const requester = await boot(browser, USER_C, 'Coralreefs');
    sessions.push(creator, coAdmin, requester);

    await waitForKeyPackages(coAdmin.page, USER_B);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, coAdmin.page, USER_B, group);
    await promote(creator.page, USER_B, group);
    await expectSelfAdmin(coAdmin.page, USER_B, group);

    // The co-admin drops off the relay (sockets closed, reconnects refused) on its open group view.
    coAdmin.gate.setOnline(false);

    const link = await createInviteLink(creator.page, group);
    await requestToJoin(requester.page, link);
    await expectRequestVisible(creator.page, group, 'Coralreefs');

    // Offline means offline: the app tried to reach the relay and was refused (positive signal, no
    // fixed wait), so the co-admin cannot have seen the request that is already on the relay.
    await expect.poll(() => coAdmin.gate.refusedWhileOffline.count, { timeout: 60_000 }).toBeGreaterThan(0);
    await expect(requestRow(coAdmin.page, 'Coralreefs')).toHaveCount(0);

    // Back online: the co-admin receives the replicated link and reads the stored request,
    // without any navigation.
    coAdmin.gate.setOnline(true);
    await expectRequestVisible(coAdmin.page, group, 'Coralreefs', 120_000);

    // ... and the recovered request is actionable: the co-admin admits the requester.
    await approve(coAdmin.page, 'Coralreefs');
    await expectJoined(requester.page, group);

    // AC-PRIV-1a
    await expectNoProfileLeak(creator.page, {
      participants: [USER_A, USER_B, USER_C], linkKeys: [linkKeyPubkey(link)],
      nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});

test('AC-FLOW-3: a request sent before promotion becomes visible to the newly promoted admin without a reload', async ({ browser }) => {
  test.setTimeout(480_000);
  const group = 'Pre-Promotion Request';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const creator = await boot(browser, USER_A, 'Aspenwood');
    const member = await boot(browser, USER_B, 'Brooklinen');
    const requester = await boot(browser, USER_C, 'Coralreefs');
    sessions.push(creator, member, requester);

    await waitForKeyPackages(member.page, USER_B);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, member.page, USER_B, group);

    // The future admin is a plain member sitting on the open group view.
    await openGroupDetail(member.page, group);
    await openGroupSettings(member.page);
    await expect(member.page.getByTestId(`admin-badge-${short(USER_B)}`)).toHaveCount(0);

    // The request is sent while it is still only a member (it cannot see requests).
    const link = await createInviteLink(creator.page, group);
    await requestToJoin(requester.page, link);
    await expectRequestVisible(creator.page, group, 'Coralreefs');
    await expect(requestRow(member.page, 'Coralreefs')).toHaveCount(0);

    // Marker that dies with any reload/navigation of the member's page.
    await member.page.evaluate(() => { (window as unknown as { __noReload: boolean }).__noReload = true; });

    await promote(creator.page, USER_B, group);

    // The member's own view turns into an admin view and shows the earlier request, live.
    await expect(member.page.getByTestId(`admin-badge-${short(USER_B)}`)).toBeVisible({ timeout: 90_000 });
    await expect(requestRow(member.page, 'Coralreefs')).toBeVisible({ timeout: 120_000 });
    expect(await member.page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);

    await approve(member.page, 'Coralreefs');
    await expectJoined(requester.page, group);

    // AC-PRIV-1a
    await expectNoProfileLeak(creator.page, {
      participants: [USER_A, USER_B, USER_C], linkKeys: [linkKeyPubkey(link)],
      nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});
