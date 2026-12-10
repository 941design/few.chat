import { expect, test } from '@playwright/test';
import { computeTestKeypairs, USER_A, USER_B } from './helpers/auth-helpers';
import { boot, createGroup, createInviteLink, linkKeyPubkey, requestRow, requestToJoin } from './helpers/cross-admin';
import { suppressErrorOverlay } from './helpers/dismiss-error-overlay';

test('a keyed invite reaches its admin when the requester uses a different relay', async ({ browser, context }) => {
  await computeTestKeypairs({ perTest: true });
  const { FakeRelay } = await import('@941design/nostr-events/transport/contract/conformance');
  const requesterRelay = new FakeRelay();
  const requesterRelayUrl = await requesterRelay.start();
  try {
    const admin = await boot(browser, USER_A, 'Aspen');
    try {
      const name = 'Disjoint relays';
      await createGroup(admin.page, name);
      const link = await createInviteLink(admin.page, name);
      const key = linkKeyPubkey(link);
      expect(link.searchParams.get('relay')).toBeTruthy();
      await suppressErrorOverlay(context);
      await context.addInitScript(({ identity, relay }) => {
        localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify(identity));
        localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname: 'Coral', avatar: null }));
        localStorage.setItem('lp_relays_v1', JSON.stringify([relay]));
      }, { identity: USER_B, relay: requesterRelayUrl });
      const requester = await context.newPage();
      await requestToJoin(requester, link);
      expect(requesterRelay.storedEvents.some(event => event.kind === 10050 && event.pubkey === key)).toBe(false);
      await expect(requestRow(admin.page, 'Coral')).toBeVisible({ timeout: 15_000 });
      await expect(requester).toHaveURL(url => !url.searchParams.has('relay'));
      expect(requesterRelay.storedEvents.some(event =>
        event.kind === 1059 && event.tags.some(([tag, recipient]) => tag === 'p' && recipient === key),
      )).toBe(false);
    } finally {
      await admin.context.close();
    }
  } finally {
    await context.close();
    await requesterRelay.stop();
  }
});
