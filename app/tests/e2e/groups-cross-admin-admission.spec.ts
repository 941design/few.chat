// E2E: Cross-admin admission of link join requests
//
// Product rule (BACKLOG: promoted-admin-does-not-see-a-group-link-join-request):
// in a group with more than one admin, EVERY admin must see a pending join
// request and be able to admit the requester — regardless of which admin
// created the invite link the requester used.
//
// Scenario 1 reproduces the 2026-12-01 three-phone demo: the creator makes the
// link, a promoted admin must see and approve the request.
// Scenario 2 scales to three admins: a promoted admin makes the link, the
// creator and a second promoted admin must both see the request, and the
// admin who neither created the group nor made the link approves it.
//
// All actions (create, invite, promote, link, request, approve) go through the
// app UI in separate browser contexts — no hand-signed relay events.

import { test, expect } from '@playwright/test';
import { USER_A, USER_B, USER_C, USER_D, computeTestKeypairs } from './helpers/auth-helpers';
import {
  approve, boot, closeAll, createGroup, createInviteLink, expectAdmitted, expectJoined, expectNoProfileLeak,
  expectSeesRequest, expectSelfAdmin, inviteAndJoin, linkKeyPubkey, openGroupDetail, promote, requestToJoin,
  waitForKeyPackages, type Session,
} from './helpers/cross-admin';

test.beforeEach(async () => {
  await computeTestKeypairs({ perTest: true });
});

test('two admins: a promoted admin sees and admits a request sent via the creator\'s link', async ({ browser }) => {
  test.setTimeout(420_000);
  const group = 'Two Admin Admission';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const creator = await boot(browser, USER_A, 'Aspenwood');
    const promoted = await boot(browser, USER_B, 'Brooklinen');
    const requester = await boot(browser, USER_C, 'Coralreefs');
    sessions.push(creator, promoted, requester);

    await waitForKeyPackages(promoted.page, USER_B);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, promoted.page, USER_B, group);
    await promote(creator.page, USER_B, group);
    await expectSelfAdmin(promoted.page, USER_B, group);

    const link = await createInviteLink(creator.page, group);
    await requestToJoin(requester.page, link);

    await expectSeesRequest(creator.page, group, 'Coralreefs');
    await expectSeesRequest(promoted.page, group, 'Coralreefs');

    await approve(promoted.page, 'Coralreefs');
    await expectJoined(requester.page, group);
    await expectAdmitted(creator.page, group, USER_C, 'Coralreefs');

    // AC-PRIV-1a: nothing the scenario published carries a kind-0 or a nickname in the clear.
    await expectNoProfileLeak(creator.page, {
      participants: [USER_A, USER_B, USER_C], linkKeys: [linkKeyPubkey(link)],
      nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});

test('three admins: every admin sees a request sent via a promoted admin\'s link, and a third admin admits it', async ({ browser }) => {
  test.setTimeout(600_000);
  const group = 'Three Admin Admission';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const creator = await boot(browser, USER_A, 'Aspenwood');
    const linkMaker = await boot(browser, USER_B, 'Brooklinen');
    const approver = await boot(browser, USER_C, 'Coralreefs');
    const requester = await boot(browser, USER_D, 'Danaville');
    sessions.push(creator, linkMaker, approver, requester);

    await waitForKeyPackages(linkMaker.page, USER_B);
    await waitForKeyPackages(approver.page, USER_C);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, linkMaker.page, USER_B, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, approver.page, USER_C, group);
    await promote(creator.page, USER_B, group);
    await promote(creator.page, USER_C, group);
    await expectSelfAdmin(linkMaker.page, USER_B, group);
    await expectSelfAdmin(approver.page, USER_C, group);

    const link = await createInviteLink(linkMaker.page, group);
    await requestToJoin(requester.page, link);

    await expectSeesRequest(linkMaker.page, group, 'Danaville');
    await expectSeesRequest(creator.page, group, 'Danaville');
    await expectSeesRequest(approver.page, group, 'Danaville');

    await approve(approver.page, 'Danaville');
    await expectJoined(requester.page, group);
    await expectAdmitted(creator.page, group, USER_D, 'Danaville');
    await expectAdmitted(linkMaker.page, group, USER_D, 'Danaville');

    // AC-PRIV-1a: nothing the scenario published carries a kind-0 or a nickname in the clear.
    await expectNoProfileLeak(creator.page, {
      participants: [USER_A, USER_B, USER_C, USER_D], linkKeys: [linkKeyPubkey(link)],
      nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs', 'Danaville'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});
