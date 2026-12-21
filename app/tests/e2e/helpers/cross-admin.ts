/**
 * Shared scenario steps for the cross-admin admission specs (groups-cross-admin-*.spec.ts).
 *
 * Every action goes through the app UI in its own browser context (AC-FLOW-7): no hand-signed relay
 * events. The relay is only READ here (queryRelayForEvents) or observed/delayed at the network edge by
 * a RelayGate; neither publishes anything.
 */
import { openGroupChat, openGroupSettings } from './group-settings';
import { expect, Browser, BrowserContext, Page } from '@playwright/test';
import { MANAGE_LINKS_ENABLED } from '../../../src/config/features';
import type { InviteLinkView } from '../../../src/lib/marmot/inviteLinkStorage';
import { readIdbRecord } from './idb-record';
import { nip19 } from 'nostr-tools';
import { USER_A, USER_B, USER_C, USER_D } from './auth-helpers';
import { dismissErrorOverlay, suppressErrorOverlay } from './dismiss-error-overlay';
import { queryRelayForEvents } from './relay-query';
import { acceptInvitationAndWaitJoined, inviteContactViaPicker } from './group-setup';
import { installRelayGate, type RelayGate, type RelayGateOptions } from './relay-gate';

export { createGroup } from './group-setup';
export type User = typeof USER_A | typeof USER_B | typeof USER_C | typeof USER_D;
export type Session = { context: BrowserContext; page: Page; gate: RelayGate; user: User; nickname: string };

export const short = (user: Pick<User, 'pubkeyHex'>) => user.pubkeyHex.slice(0, 8);

/** Boot one peer: own context, deterministic identity and nickname, optional relay gate options. */
export async function boot(
  browser: Browser,
  user: User,
  nickname: string,
  gateOptions: RelayGateOptions = {},
): Promise<Session> {
  const context = await browser.newContext();
  await suppressErrorOverlay(context);
  const gate = await installRelayGate(context, gateOptions);
  await context.addInitScript(({ privateKeyHex, pubkeyHex, seedHex, nickname }) => {
    localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
    localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname, avatar: null }));
  }, { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nickname });
  const page = await context.newPage();
  await gotoGroups(page);
  return { context, page, gate, user, nickname };
}

export async function closeAll(sessions: Session[]): Promise<void> {
  for (const s of sessions) await s.context.close();
}

export async function gotoGroups(page: Page): Promise<void> {
  await page.goto('/groups/');
  await expect(page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list'))).toBeVisible({ timeout: 60_000 });
  await dismissErrorOverlay(page);
}

export async function waitForKeyPackages(page: Page, user: User): Promise<void> {
  await expect
    .poll(async () => (await queryRelayForEvents(page, { kinds: [443, 30443], authors: [user.pubkeyHex], limit: 1 })).length,
      { timeout: 60_000, intervals: [3_000, 5_000] })
    .toBeGreaterThanOrEqual(1);
}

export async function openGroupDetail(page: Page, groupName: string): Promise<void> {
  await gotoGroups(page);
  await page.locator('[data-testid^="group-card-"]', { hasText: groupName }).click();
  await expect(page.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });
  await dismissErrorOverlay(page);
}

/** `inviter` is on the group detail page; `invitee` joins via the pending invitation. */
export async function inviteAndJoin(inviter: Page, invitee: Page, user: User, groupName: string): Promise<void> {
  await inviteContactViaPicker(inviter, user.npub);
  await expect(inviter.getByTestId('invite-success')).toBeVisible({ timeout: 60_000 });
  await gotoGroups(invitee);
  await acceptInvitationAndWaitJoined(invitee, groupName);
}

/** `admin` grants admin to `target` (same readiness gate as groups-admin.spec.ts). */
export async function promote(admin: Page, target: User, groupName: string): Promise<void> {
  await openGroupDetail(admin, groupName);
  await openGroupSettings(admin);
  await expect(admin.getByTestId(`member-item-${short(target)}`)).toBeVisible({ timeout: 60_000 });
  await expect(admin.getByTestId(`member-pending-${short(target)}`)).not.toBeVisible({ timeout: 90_000 });
  await admin.getByTestId(`make-admin-${short(target)}`).click();
  const confirm = admin.getByTestId(`make-admin-confirm-${short(target)}`);
  await confirm.click();
  await expect(confirm).not.toBeVisible({ timeout: 15_000 });
}

/** The promoted admin's own view shows it as admin (commit has propagated). Navigates. */
export async function expectSelfAdmin(page: Page, self: User, groupName: string): Promise<void> {
  await openGroupDetail(page, groupName);
  await openGroupSettings(page);
  await expect(page.getByTestId('invite-member-btn')).toBeEnabled({ timeout: 60_000 });
  await expect(page.getByTestId(`admin-badge-${short(self)}`)).toBeVisible({ timeout: 30_000 });
}

export async function createInviteLink(admin: Page, groupName: string): Promise<URL> {
  await openGroupDetail(admin, groupName);
  await openGroupSettings(admin);
  await admin.getByTestId('invite-link-btn').click();
  const modal = admin.getByTestId('generate-invite-link-modal');
  await expect(modal).toBeVisible();
  const link = new URL(await admin.getByTestId('invite-link-url').innerText());
  expect(link.search).toContain('join=');
  expect(link.searchParams.get('key')).toMatch(/^npub1/);
  await admin.getByTestId('invite-link-copy-btn').click();
  await modal.locator('[aria-label="Close"]').click();
  await expect(modal).toBeHidden({ timeout: 5_000 });
  return link;
}

/** The link key's public key (hex), from the `key=` parameter of a link. */
export function linkKeyPubkey(link: URL): string {
  return nip19.decode(link.searchParams.get('key')!).data as string;
}

export async function requestToJoin(requester: Page, link: URL): Promise<void> {
  await requester.goto(link.pathname + link.search);
  await dismissErrorOverlay(requester);
  await expect(requester.getByTestId('invite-awaiting-banner')).toBeVisible({ timeout: 30_000 });
  await requester.getByTestId('invite-awaiting-request-btn').click();
  const nonce = link.searchParams.get('join')!;
  await expect(requester.getByTestId(`outbound-request-card-${nonce.slice(0, 6)}`)).toBeVisible({ timeout: 30_000 });
}

export const requestRow = (admin: Page, requesterName: string) =>
  admin.locator('[data-testid^="pending-request-row-"]', { hasText: requesterName });

async function onOpenDetail(admin: Page, groupName: string): Promise<boolean> {
  return (await admin.getByTestId('group-settings-page').isVisible())
    && (await admin.getByRole('heading', { name: groupName }).isVisible());
}

/** The admin sees the pending request live (no navigation when already on the detail view). */
export async function expectRequestVisible(admin: Page, groupName: string, requesterName: string, timeout = 60_000): Promise<void> {
  // Stay on an already-open detail view: a full navigation restarts the inbox subscription.
  if (!(await onOpenDetail(admin, groupName))) await openGroupDetail(admin, groupName);
  await openGroupSettings(admin);
  await expect(requestRow(admin, requesterName)).toBeVisible({ timeout });
}

/** The admin sees the pending request live, and still sees it after a reload. */
export async function expectSeesRequest(admin: Page, groupName: string, requesterName: string): Promise<void> {
  await expectRequestVisible(admin, groupName, requesterName);
  await admin.reload();
  await expect(admin.getByTestId('group-settings-page')).toBeVisible({ timeout: 60_000 });
  await expect(requestRow(admin, requesterName)).toBeVisible({ timeout: 30_000 });
}

export async function approve(admin: Page, requesterName: string): Promise<void> {
  const row = requestRow(admin, requesterName);
  await row.locator('[data-testid^="approve-request-"]').click();
  await expect(row).toHaveCount(0, { timeout: 60_000 });
}

export async function deny(admin: Page, requesterName: string): Promise<void> {
  const row = requestRow(admin, requesterName);
  await row.locator('[data-testid^="deny-request-"]').click();
  await expect(row).toHaveCount(0, { timeout: 60_000 });
}

export async function expectJoined(requester: Page, groupName: string): Promise<void> {
  await gotoGroups(requester);
  await expect(requester.locator('[data-testid^="group-card-"]', { hasText: groupName })).toBeVisible({ timeout: 90_000 });
}

/** The member is listed (and no request row lingers) in the admin's view. */
export async function expectAdmitted(admin: Page, groupName: string, member: User, memberName: string): Promise<void> {
  await openGroupDetail(admin, groupName);
  await openGroupSettings(admin);
  await expect(admin.getByTestId(`member-item-${short(member)}`)).toBeVisible({ timeout: 60_000 });
  await expect(requestRow(admin, memberName)).toHaveCount(0, { timeout: 30_000 });
}

/** Remove `member` from the group (admin on the open detail view). */
export async function removeMember(admin: Page, member: User, groupName: string): Promise<void> {
  if (!(await onOpenDetail(admin, groupName))) await openGroupDetail(admin, groupName);
  await openGroupSettings(admin);
  await admin.getByTestId(`remove-member-${short(member)}`).click();
  const confirm = admin.getByTestId(`remove-member-confirm-${short(member)}`);
  await expect(confirm).toBeVisible({ timeout: 10_000 });
  await confirm.click();
  await expect(confirm).not.toBeVisible({ timeout: 30_000 });
  await expect(admin.getByTestId(`member-item-${short(member)}`)).toHaveCount(0, { timeout: 60_000 });
}

/** Send a chat message from the open group detail view and wait until a peer's view shows it. */
export async function sendAndExpectReceived(sender: Page, receivers: Page[], text: string): Promise<void> {
  await openGroupChat(sender);
  await expect(sender.getByTestId('chat-input')).toBeVisible({ timeout: 30_000 });
  await sender.getByTestId('chat-input').fill(text);
  await sender.getByTestId('chat-send-btn').click();
  for (const receiver of receivers) {
    await openGroupChat(receiver);
    await expect(receiver.getByTestId('chat-scroll-container').getByText(text, { exact: true })).toBeVisible({ timeout: 60_000 });
  }
}

/**
 * AC-PRIV-1a: a relay-side capture of everything the scenario published contains no kind-0 and no
 * event whose plaintext tags/content contain any given nickname. The capture is READ from the relay
 * (strfry stores every accepted event), scoped by authors (participants and link keys) and by a
 * `since` window, because the relay caps a filter at 500 events newest-first and gift wraps are
 * back-dated. The positive anchors make the capture non-vacuous: it must contain the link-key relay
 * list, MLS group events and gift wraps. Nicknames must be long and distinctive (>= 8 letters): the
 * scan also covers the base64 ciphertext of gift wraps / MLS events, where a short name such as "Dana"
 * appears by chance (~1 in a few hundred events), which would be a false positive.
 */
export async function expectNoProfileLeak(
  page: Page,
  opts: { participants: Array<Pick<User, 'pubkeyHex'>>; linkKeys: string[]; nicknames: string[]; since: number },
): Promise<void> {
  const authors = [...opts.participants.map(p => p.pubkeyHex), ...opts.linkKeys];
  const seen = new Map<string, Awaited<ReturnType<typeof queryRelayForEvents>>[number]>();
  const add = (events: Awaited<ReturnType<typeof queryRelayForEvents>>) => { for (const e of events) seen.set(e.id, e); };
  add(await queryRelayForEvents(page, { authors, limit: 500 }));
  add(await queryRelayForEvents(page, { since: opts.since, limit: 500 }));
  // The `#p` side: events addressed to a participant or a link key (gift wraps are signed by ephemeral keys).
  add(await queryRelayForEvents(page, { '#p': authors, since: opts.since - 3 * 24 * 3600, limit: 500 }));
  const events = [...seen.values()];

  // Non-vacuous: the capture really saw the scenario's traffic.
  expect(events.filter(e => e.kind === 10050 && opts.linkKeys.includes(e.pubkey)).length, 'link-key relay list captured').toBeGreaterThanOrEqual(1);
  expect(events.filter(e => e.kind === 1059).length, 'gift wraps captured').toBeGreaterThanOrEqual(1);
  expect(events.filter(e => e.kind === 445).length, 'MLS group events captured').toBeGreaterThanOrEqual(1);

  expect(events.filter(e => e.kind === 0), 'no kind-0 on the relay').toEqual([]);
  for (const n of opts.nicknames) expect(n.length, `nickname "${n}" is distinctive enough to scan ciphertext for`).toBeGreaterThanOrEqual(8);
  const lowered = opts.nicknames.map(n => n.toLowerCase());
  const scan = (needles: string[]) => events.filter(e => {
    const plaintext = JSON.stringify({ tags: e.tags, content: e.content }).toLowerCase();
    return needles.some(n => plaintext.includes(n));
  });
  // The scan can see plaintext: the link-key relay list carries the relay URL in a tag, and it is found.
  expect(scan(['localhost']).some(e => e.kind === 10050), 'scan control: finds the relay URL in a 10050 tag').toBe(true);
  expect(scan(lowered).map(e => ({ kind: e.kind, id: e.id })), 'no nickname in any event plaintext').toEqual([]);
}

/** The admin's link list holds the link with this nonce (it was replicated or handed over). */
export async function expectHoldsLink({ page: admin, user }: Session, link: URL): Promise<void> {
  const nonce = link.searchParams.get('join')!;
  if (!MANAGE_LINKS_ENABLED) {
    const groupId = new URL(admin.url()).searchParams.get('id');
    expect(groupId).toBeTruthy();
    await expect.poll(async () => {
      const row = await readIdbRecord<InviteLinkView & { hasKey: boolean }>(
        admin, 'few-invite-links', 'links', [user.pubkeyHex, nonce],
      );
      return row?.nonce === nonce && row.groupId === groupId && row.ownerPubkey === user.pubkeyHex &&
        !row.removed && !row.expiredStub && row.expiresAt > Date.now() && row.hasKey;
    }, { timeout: 60_000 }).toBe(true);
    return;
  }
  await admin.getByTestId('manage-links-btn').click();
  await expect(admin.getByTestId('manage-invite-links-modal')).toBeVisible({ timeout: 10_000 });
  await expect(admin.getByTestId(`invite-link-row-${nonce}`)).toBeVisible({ timeout: 60_000 });
  await admin.keyboard.press('Escape');
  await expect(admin.getByTestId('manage-invite-links-modal')).toBeHidden({ timeout: 10_000 });
}

/** The data-testid (`pending-request-row-<eventId>`) of the single pending row for this requester name. */
export async function rowTestId(admin: Page, requesterName: string): Promise<string> {
  const id = await requestRow(admin, requesterName).getAttribute('data-testid');
  expect(id, `a pending row for ${requesterName}`).toMatch(/^pending-request-row-/);
  return id!;
}
