// E2E: link-key receive path against a NIP-42-enforcing relay endpoint (AC-FLOW-6)
//
// The endpoint is the RelayGate in `requireAuth` mode (helpers/relay-gate.ts): a `routeWebSocket` proxy in
// front of strfry that answers a `#p`-filtered kind-1059 REQ with `CLOSED auth-required:` until THAT
// socket has AUTHed as the pubkey asked for. It validates the client's authentication path only, not
// real-world relay policy (production relays accepting AUTH as a link key stays an assumption).
//
//  (a) negative control: an unauthenticated REQ for the link key is refused (and the same endpoint still
//      serves a REQ it does not protect, so the refusal is not a blanket failure);
//  (b) the admin receives the request through that endpoint, via per-link-key authentication.
//
// Peers act through the app in their own contexts (AC-FLOW-7). The only raw WebSocket here is a READ
// (REQ) used as the negative control; nothing is published outside the app.

import { test, expect, Page } from '@playwright/test';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { RELAY_URL } from './helpers/relay-gate';
import {
  approve, boot, closeAll, createGroup, createInviteLink, expectJoined, expectNoProfileLeak, expectRequestVisible,
  expectSelfAdmin, inviteAndJoin, linkKeyPubkey, openGroupDetail, promote, requestToJoin, waitForKeyPackages, type Session,
} from './helpers/cross-admin';

type Frame = { cmd: string; reason?: string; events: number };

/** Open a fresh, unauthenticated socket in the page and issue one REQ; resolve on CLOSED or EOSE. */
async function unauthenticatedReq(page: Page, filter: Record<string, unknown>): Promise<Frame> {
  return page.evaluate(({ url, filter }) => new Promise<{ cmd: string; reason?: string; events: number }>((resolve, reject) => {
    const socket = new WebSocket(url);
    let events = 0;
    const timer = setTimeout(() => { socket.close(); reject(new Error('no CLOSED/EOSE within 10 s')); }, 10_000);
    socket.onopen = () => socket.send(JSON.stringify(['REQ', 'negctl', filter]));
    socket.onmessage = ({ data }) => {
      const [cmd, id, reason] = JSON.parse(data as string);
      if (cmd === 'EVENT') events++;
      if ((cmd === 'CLOSED' || cmd === 'EOSE') && id === 'negctl') {
        clearTimeout(timer);
        socket.close();
        resolve({ cmd, reason: cmd === 'CLOSED' ? String(reason) : undefined, events });
      }
    };
    socket.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket error')); };
  }), { url: RELAY_URL, filter });
}

test.beforeEach(async () => {
  await computeTestKeypairs({ perTest: true });
});

test('AC-FLOW-6: an unauthenticated read of a link key is refused; the admin receives the request via per-link-key AUTH', async ({ browser }) => {
  test.setTimeout(600_000);
  const group = 'Authenticated Link Key';
  const sessions: Session[] = [];
  const since = Math.floor(Date.now() / 1000) - 5;
  try {
    const creator = await boot(browser, USER_A, 'Aspenwood');
    // The receiving co-admin sits behind the enforcing endpoint from the start of its link-key reading.
    const coAdmin = await boot(browser, USER_B, 'Brooklinen');
    const requester = await boot(browser, USER_C, 'Coralreefs');
    sessions.push(creator, coAdmin, requester);

    await waitForKeyPackages(coAdmin.page, USER_B);
    await createGroup(creator.page, group);
    await openGroupDetail(creator.page, group);
    await inviteAndJoin(creator.page, coAdmin.page, USER_B, group);
    await promote(creator.page, USER_B, group);
    await expectSelfAdmin(coAdmin.page, USER_B, group);

    // From now on every NEW kind-1059 read by pubkey on the co-admin's sockets needs NIP-42 for that pubkey.
    // The account's own inbox subscription is already open; the link key's one is created after this point.
    coAdmin.gate.setRequireAuth(true);

    const link = await createInviteLink(creator.page, group);
    const linkKey = linkKeyPubkey(link);

    // (a) Negative control: an unauthenticated REQ for the link key is refused ...
    const refused = await unauthenticatedReq(coAdmin.page, { kinds: [1059], '#p': [linkKey], limit: 5 });
    expect(refused.cmd).toBe('CLOSED');
    expect(refused.reason).toMatch(/^auth-required:/);
    expect(refused.events).toBe(0);
    // ... and so is one for any other recipient (the endpoint protects every pubkey, not just this one) ...
    const refusedOther = await unauthenticatedReq(coAdmin.page, { kinds: [1059], '#p': [USER_C.pubkeyHex], limit: 5 });
    expect(refusedOther.cmd).toBe('CLOSED');
    expect(refusedOther.reason).toMatch(/^auth-required:/);
    // ... while a read it does not protect still works, so the refusal is the AUTH rule and not an outage.
    const open = await unauthenticatedReq(coAdmin.page, { kinds: [443, 30443], authors: [USER_A.pubkeyHex], limit: 1 });
    expect(open.cmd).toBe('EOSE');

    // (b) The request reaches the co-admin through the enforcing endpoint, by authenticating as the link key.
    await requestToJoin(requester.page, link);
    await expectRequestVisible(coAdmin.page, group, 'Coralreefs', 120_000);

    expect(coAdmin.gate.auth.authenticated.has(linkKey), 'the co-admin AUTHed as the link key').toBe(true);
    expect(coAdmin.gate.auth.accepted.get(linkKey) ?? 0, 'an authenticated read of the link key reached the relay').toBeGreaterThan(0);
    // The control above hit the endpoint over a socket that never authenticated; it is not what delivered the request.
    expect(coAdmin.gate.auth.authenticated.has(USER_C.pubkeyHex)).toBe(false);

    // The request is real and actionable.
    await approve(coAdmin.page, 'Coralreefs');
    await expectJoined(requester.page, group);

    // AC-PRIV-1a on this scenario as well (read through the creator's open context).
    await expectNoProfileLeak(creator.page, {
      participants: [USER_A, USER_B, USER_C], linkKeys: [linkKey], nicknames: ['Aspenwood', 'Brooklinen', 'Coralreefs'], since,
    });
  } finally {
    await closeAll(sessions);
  }
});
