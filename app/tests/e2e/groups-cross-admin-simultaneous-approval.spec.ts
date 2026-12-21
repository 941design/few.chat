// E2E: two admins approve the same request at the same time (AC-FLOW-5, converging per AC-ADM-9)
//
// The race is FORCED, not hoped for: each admin context has an ingestion hold (helpers/relay-gate.ts)
// that withholds inbound MLS group events (kind 445) and gift wraps (kind 1059) at the network edge.
// While both holds are on, both admins press "approve"; each therefore commits its Add on the SAME
// epoch without having ingested the other's commit. Only after both Adds were published (observed on
// each admin's own outbound traffic, and as the other admin's commit sitting in each admin's hold) are
// the holds released. The gate only delays and observes; every publish is the app's own.
//
// End state (AC-ADM-9): the requester is in the group exactly once, no pending row on either admin, no
// error, and messages flow in every direction (requester -> both admins, each admin -> the requester
// and the other admin), which fails if any party is stranded on a different branch.

import { openGroupSettings } from './helpers/group-settings';
import { test, expect } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import {
  boot, closeAll, expectNoProfileLeak, linkKeyPubkey, createGroup, createInviteLink, expectJoined, expectRequestVisible, expectSelfAdmin, inviteAndJoin,
  openGroupDetail, promote, requestRow, requestToJoin, sendAndExpectReceived, short, waitForKeyPackages, type Session,
} from './helpers/cross-admin';

test.beforeEach(async () => {
  await computeTestKeypairs({ perTest: true });
});

test('AC-FLOW-5: simultaneous approval by two admins converges on one branch, with the race proven', async ({ browser }) => {
  test.setTimeout(600_000);
  const group = 'Simultaneous Approval';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const adminA = await boot(browser, USER_A, 'Aspenwood');
    const adminB = await boot(browser, USER_B, 'Brooklinen');
    const requester = await boot(browser, USER_C, 'Coralreefs');
    sessions.push(adminA, adminB, requester);

    await waitForKeyPackages(adminB.page, USER_B);
    await createGroup(adminA.page, group);
    await openGroupDetail(adminA.page, group);
    await inviteAndJoin(adminA.page, adminB.page, USER_B, group);
    await promote(adminA.page, USER_B, group);
    await expectSelfAdmin(adminB.page, USER_B, group);

    const link = await createInviteLink(adminA.page, group);
    await requestToJoin(requester.page, link);
    await expectRequestVisible(adminA.page, group, 'Coralreefs');
    await expectRequestVisible(adminB.page, group, 'Coralreefs');

    // Baseline of what each admin has published, taken at the moment the holds go on: only traffic after
    // this point counts as the approval's, and both rows are already visible (positive signal, no fixed wait).
    const before = {
      a: { commits: adminA.gate.publishedCount(445), wraps: adminA.gate.publishedCount(1059) },
      b: { commits: adminB.gate.publishedCount(445), wraps: adminB.gate.publishedCount(1059) },
    };

    // Ingestion hold on both admins: neither can see the other's commit (or its announcement).
    adminA.gate.hold([445, 1059]);
    adminB.gate.hold([445, 1059]);

    // Both approve at the same time.
    const approveButton = (s: Session) => requestRow(s.page, 'Coralreefs').locator('[data-testid^="approve-request-"]');
    await Promise.all([approveButton(adminA).click(), approveButton(adminB).click()]);

    // Each admin's own approval has taken effect locally (row gone) ...
    await expect(requestRow(adminA.page, 'Coralreefs')).toHaveCount(0, { timeout: 90_000 });
    await expect(requestRow(adminB.page, 'Coralreefs')).toHaveCount(0, { timeout: 90_000 });

    // ... and each published its own Add commit and its own Welcome (a second wrap for the requester).
    await expect.poll(() => adminA.gate.publishedCount(445), { timeout: 60_000 }).toBeGreaterThan(before.a.commits);
    await expect.poll(() => adminB.gate.publishedCount(445), { timeout: 60_000 }).toBeGreaterThan(before.b.commits);
    await expect.poll(() => adminA.gate.publishedCount(1059), { timeout: 60_000 }).toBeGreaterThan(before.a.wraps);
    await expect.poll(() => adminB.gate.publishedCount(1059), { timeout: 60_000 }).toBeGreaterThan(before.b.wraps);

    // RACE PROOF: each admin's hold contains a kind-445 event that the OTHER admin published (matched by
    // event id, so an admin's own commit echoed back by the relay does not count). Both commits were
    // therefore on the relay while neither admin had ingested the other's: the two Adds are concurrent.
    const publishedIds = (s: Session) => new Set(s.gate.published.filter(e => e.kind === 445).map(e => e.id));
    const heldFromOther = (holder: Session, other: Session) =>
      holder.gate.held.filter(e => e.kind === 445 && publishedIds(other).has(e.id) && !publishedIds(holder).has(e.id)).length;
    await expect.poll(() => heldFromOther(adminA, adminB), { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(() => heldFromOther(adminB, adminA), { timeout: 60_000 }).toBeGreaterThan(0);

    // Now let the admins ingest each other's commit.
    adminA.gate.release();
    adminB.gate.release();

    // Convergence (AC-ADM-9): the requester is in the group exactly once on both admins ...
    await expectJoined(requester.page, group);
    for (const admin of [adminA, adminB]) {
      await openGroupDetail(admin.page, group);
      await openGroupSettings(admin.page);
      await expect(admin.page.getByTestId(`member-item-${short(USER_C)}`)).toHaveCount(1, { timeout: 90_000 });
      await expect(requestRow(admin.page, 'Coralreefs')).toHaveCount(0);
      await expect(admin.page.getByTestId('group-settings-page').getByRole('alert')).toHaveCount(0);
    }

    // ... and everyone is on the same branch: messages flow in every direction.
    await openGroupDetail(requester.page, group);
    await sendAndExpectReceived(requester.page, [adminA.page, adminB.page], 'from the requester');
    await sendAndExpectReceived(adminA.page, [adminB.page, requester.page], 'from admin A');
    await sendAndExpectReceived(adminB.page, [adminA.page, requester.page], 'from admin B');

    // AC-PRIV-1a
    await expectNoProfileLeak(adminA.page, {
      participants: [USER_A, USER_B, USER_C], linkKeys: [linkKeyPubkey(link)],
      nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});
