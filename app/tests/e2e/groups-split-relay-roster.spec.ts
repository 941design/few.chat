import { openGroupSettings } from './helpers/group-settings';
import { expect, test, type BrowserContext } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { createGroup, inviteContactViaPicker, acceptInvitationAndWaitJoined } from './helpers/group-setup';
import { expectRecoveredProfiles, recordSplitProfiles, recipientAvatarUrl } from './helpers/split-relay-profile';

const relay = new URL(process.env.E2E_RELAY_URL ?? 'ws://localhost:7777');
type Inventory = 'archive' | 'fresh';

/**
 * Model the disjoint group histories observed on the simulator's old and new relay endpoints.
 * Partition only group envelopes, so key packages, invites, relay ACKs and history requests all
 * use real strfry. Record the partition when a browser publishes and apply it to both live and
 * historical delivery. Healing makes the union available to the next history request.
 */
function splitGroupHistory() {
  const inventory = { archive: new Set<string>(), fresh: new Set<string>() };
  let healed = false;

  async function route(context: BrowserContext, side: Inventory) {
    const hidden = new Set<string>();
    const recoveryRequests = new Set<string>();
    const recoveryReplies = new Set<string>();
    await context.routeWebSocket(url => url.href === relay.href, socket => {
      const upstream = socket.connectToServer();
      socket.onMessage(message => {
        const [command, event] = JSON.parse(message.toString());
        if (command === 'EVENT' && event.kind === 445) inventory[side].add(event.id);
        if (command === 'EVENT' && event.kind === 4463) recoveryRequests.add(event.id);
        upstream.send(message);
      });
      upstream.onMessage(message => {
        const [command, , event] = JSON.parse(message.toString());
        if (!healed && command === 'EVENT' && event.kind === 445 && !inventory[side].has(event.id)) {
          hidden.add(event.id);
          return;
        }
        if (command === 'EVENT' && event.kind === 4464 &&
            event.tags.some(([tag, id]: string[]) => tag === 'e' && recoveryRequests.has(id))) {
          recoveryReplies.add(event.id);
        }
        socket.send(message);
      });
    });
    return { hidden, recoveryReplies };
  }

  return {
    route,
    archiveIds: () => [...inventory.archive],
    heal: () => { healed = true; },
  };
}

for (const { title, split } of [
  { title: 'a returning member sees the accepted roster, confirmations and peer profile on a continuous relay', split: false },
  { title: 'a returning member recovers a missed admission from a peer while the relay withholds the original events', split: true },
]) {
  test(title, async ({ browser, baseURL }) => {
    test.setTimeout(180_000);
    await computeTestKeypairs({ perTest: true });
    const partition = splitGroupHistory();
    if (!split) partition.heal();
    const contexts: BrowserContext[] = [];
    async function boot(user: typeof USER_A, nickname: string, side: Inventory, avatar: string | null = null) {
      const context = await browser.newContext({ baseURL });
      contexts.push(context);
      const traffic = await partition.route(context, side);
      await context.addInitScript(({ user, nickname, avatar }) => {
        if (!localStorage.getItem('lp_nostrIdentity_v1')) {
          localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify(user));
          localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: avatar ? { imageUrl: avatar } : null }));
        }
      }, { user, nickname, avatar });
      const page = await context.newPage();
      await page.goto('/groups/');
      await expect(page.getByTestId('groups-empty-state')).toBeVisible({ timeout: 45_000 });
      return { page, ...traffic };
    }

    try {
      const [sender, recipient, control] = await Promise.all([
        boot(USER_A, 'Sender', 'archive'),
        boot(USER_B, 'Recipient', 'fresh', recipientAvatarUrl),
        boot(USER_C, 'Control', 'fresh'),
      ]);
      const name = 'Relay history roster test';
      await createGroup(sender.page, name);
      await sender.page.getByRole('link', { name }).click();
      await inviteContactViaPicker(sender.page, USER_B.npub);
      await expect(sender.page.getByTestId('invite-success')).toBeVisible();
      await acceptInvitationAndWaitJoined(recipient.page, name);
      await recipient.page.getByRole('link', { name }).click();
      await openGroupSettings(recipient.page);
      await expect(recipient.page.getByText('2 members', { exact: true })).toBeVisible();
      await recipient.page.goto('about:blank');
      const beforeThird = new Set(partition.archiveIds());

      await sender.page.keyboard.press('Escape');
      await inviteContactViaPicker(sender.page, USER_C.npub);
      await expect(sender.page.getByTestId('invite-success')).toBeVisible();
      await sender.page.keyboard.press('Escape');
      await acceptInvitationAndWaitJoined(control.page, name);
      await control.page.getByRole('link', { name }).click();
      const groupUrl = sender.page.url();
      await openGroupSettings(control.page);
      await expect(sender.page.getByText('3 members', { exact: true })).toBeVisible();
      await expect(control.page.getByText('3 members', { exact: true })).toBeVisible();

      recipient.recoveryReplies.clear();
      await recipient.page.goto(groupUrl);
      if (split) {
        // Prove that the returning client actually requested the newly published history.
        await expect.poll(() => partition.archiveIds().some(id => !beforeThird.has(id) && recipient.hidden.has(id))).toBe(true);
        await expect.poll(() => recipient.recoveryReplies.size).toBeGreaterThan(0);
        await expect(recipient.page.getByText('3 members', { exact: true })).toBeVisible();
        await recordSplitProfiles(sender.page, control.page, USER_B, USER_C, 'Recipient');

        partition.heal();
        for (const peer of [sender, control, recipient]) await peer.page.reload();
      }
      await openGroupSettings(recipient.page);
      await expect.soft(recipient.page.getByTestId(`member-item-${USER_C.pubkeyHex.slice(0, 8)}`)).toBeVisible({ timeout: 30_000 });
      await expect.soft(recipient.page.getByText('3 members', { exact: true })).toBeVisible({ timeout: 3_000 });
      await expectRecoveredProfiles(sender.page, control.page, USER_B, USER_C, 'Recipient');
    } finally {
      await Promise.allSettled(contexts.map(context => context.close()));
    }
  });
}
