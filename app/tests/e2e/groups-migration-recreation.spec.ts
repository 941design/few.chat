/**
 * E2E: Migration from the legacy build and group recreation, two profiles (AC-INV-2, AC-INV-3 live side, and the S4
 * obligation: a deprecated group opened after a reload shows its chat, poll history and a cached image).
 *
 * FIXTURE LOADER (the one exception to "publish only through the app", CLAUDE.md "E2E tests"): the two browser
 * profiles START from the legacy build's real device state, the S2 fixture app/tests/fixtures/legacy-9eef568 (profile a
 * and b share the group "Legacy Alpha"; "Legacy Beta" is administered by b only), loaded by helpers/legacy-profile.ts
 * straight into localStorage/IndexedDB BEFORE the new build first runs. That loader publishes nothing. Two legacy-shaped
 * history rows are added on top of the capture (a poll, and an image message whose decrypted bytes sit in the media cache
 * under the legacy key), because the capture has chat only. EVERYTHING ELSE is the app: boot, claim, recreate, the
 * invitation, accept and the messages are driven through the UI of the two contexts; no event is hand-signed or sent
 * to the relay by the test. The relay is only READ (relay-query) to check what was published.
 *
 * Flow:
 *   1. Both profiles start on the new build: the shared legacy group is listed as unavailable (deprecated) with its
 *      chat, its poll and its cached image, and still is after a reload.
 *   2. Beta (admin: b only): only b is offered "Recreate group".
 *   3. a recreates "Legacy Alpha" (eligible: admins a and b). The new group is linked from the deprecated one; the third
 *      former member (profile c, no client here) waits for an update.
 *   4. b receives a normal pending invitation linked to its deprecated copy, accepts it, and both exchange messages.
 *   5. a deletes the deprecated Gamma: local only, nothing is published, it stays gone after a reload.
 *   6. The relay holds no profile (kind 0) and no cleartext legacy group id.
 *
 * Requires: make e2e-up (strfry relay at ws://localhost:7777).
 */
import { openGroupSettings } from './helpers/group-settings';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { test, expect, BrowserContext, Page } from '@playwright/test';
import { dismissErrorOverlay, suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { acceptInvitationAndWaitJoined } from './helpers/group-setup';
import { addRows, loadLegacyManifest, loadLegacyProfile, seedLegacyProfile, type LegacyProfileDump } from './helpers/legacy-profile';
import { POLLS_ENABLED } from '../../src/config/features';
import { readIdbRecord } from './helpers/idb-record';
import { queryRelayForEvents } from './helpers/relay-query';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3100';

const manifest = loadLegacyManifest();
const ALICE = manifest.profiles.a.pubkey;
const BOB = manifest.profiles.b.pubkey;
const CAROL = manifest.profiles.c.pubkey;
const groupNamed = (name: string) => manifest.profiles.a.groups.find((group) => group.name === name)!.id;
const ALPHA = groupNamed('Legacy Alpha');
const BETA = groupNamed('Legacy Beta');
const GAMMA = groupNamed('Legacy Gamma');

const POLL_ID = 'legacy-poll-1';
const POLL_TITLE = 'Legacy lunch poll';
const IMAGE_CAPTION = 'legacy cached picture';
const CLOSED_POLL_TITLE = 'Legacy closed poll';
/** A solid-colour PNG, so a cached image renders with a real box. */
function solidPng(size: number, [r, g, b]: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = solidPng(48, [200, 60, 60]);
const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const u8 = (bytes: Buffer) => ({ $t: 'u8', ctor: 'Uint8Array', hex: bytes.toString('hex') });
const VERSION = 'mip04-v2';
/** What build 9eef568 wrote for a sent image: BOTH roles (imageProcessing: full + thumb), each with its own blob. */
const IMAGE_BYTES = { full: solidPng(48, [200, 60, 60]), thumb: solidPng(24, [60, 60, 200]) };
const imageAttachment = (role: 'full' | 'thumb') => {
  const sha256 = sha256Of(IMAGE_BYTES[role]);
  const size = role === 'full' ? 48 : 24;
  return { url: `https://blossom.band/${sha256}`, sha256, type: 'image/png', filename: `${role}.png`, nonce: (role === 'full' ? 'b' : 'c').repeat(24), version: VERSION, size: IMAGE_BYTES[role].length, dimensions: `${size}x${size}` };
};
const IMAGE_MESSAGE_ID = 'legacy-image-1';
const CLOSED_POLL_ID = 'legacy-poll-2';

/**
 * The captured device plus legacy-shaped history the capture does not contain (hand-built from the legacy code of
 * 9eef568: pollPersistence, mediaPersistence, imageProcessing): an open poll, a CLOSED poll with its stored results and
 * the legacy vote row `few:poll-votes:<pollId>` (no groupId), and an image message with full AND thumb attachments, the
 * cached bytes of both under the legacy key (real sha256 of the bytes) and the few-media-meta message refs.
 */
function deviceOf(label: 'a' | 'b'): LegacyProfileDump {
  const dump = loadLegacyProfile(label);
  const messages = dump.indexedDB['keyval-store'].stores.keyval.rows.find(([key]) => key === `few:messages:${ALPHA}`);
  if (!messages) throw new Error('fixture has no chat history of the shared group');
  (messages[1] as unknown[]).push({
    id: IMAGE_MESSAGE_ID, content: JSON.stringify({ type: 'image', version: 1, caption: IMAGE_CAPTION }), senderPubkey: ALICE, groupId: ALPHA, createdAt: 1_795_515_300_000,
    attachments: { full: imageAttachment('full'), thumb: imageAttachment('thumb') },
  });
  const options = [{ id: 'a', label: 'Pizza' }, { id: 'b', label: 'Salad' }];
  const results = [{ optionId: 'a', label: 'Pizza', count: 1 }, { optionId: 'b', label: 'Salad', count: 0 }];
  (messages[1] as unknown[]).push(
    {
      id: 'legacy-close', groupId: ALPHA, senderPubkey: ALICE, createdAt: 1_795_515_370_000,
      content: JSON.stringify({ type: 'poll_close', pollId: CLOSED_POLL_ID, title: CLOSED_POLL_TITLE, results, totalVoters: 1 }),
    },
    {
      id: 'legacy-open', groupId: ALPHA, senderPubkey: ALICE, createdAt: 1_795_515_400_000,
      content: JSON.stringify({ type: 'poll_open', pollId: POLL_ID, title: POLL_TITLE, creatorPubkey: ALICE }),
    },
  );
  addRows(dump, 'keyval-store', 'keyval', [
    [`few:polls:${ALPHA}`, [
      { id: POLL_ID, groupId: ALPHA, title: POLL_TITLE, options, pollType: 'singlechoice', creatorPubkey: ALICE, createdAt: 1_795_515_400_000, closed: false },
      { id: CLOSED_POLL_ID, groupId: ALPHA, title: CLOSED_POLL_TITLE, options, pollType: 'singlechoice', creatorPubkey: ALICE, createdAt: 1_795_515_350_000, closed: true,
        results, totalVoters: 1 },
    ]],
    [`few:poll-votes:${CLOSED_POLL_ID}`, [{ id: `${CLOSED_POLL_ID}:${ALICE}`, pollId: CLOSED_POLL_ID, voterPubkey: ALICE, responses: ['a'], votedAt: 1_795_515_360_000 }]],
  ]);
  for (const role of ['full', 'thumb'] as const) {
    const attachment = imageAttachment(role);
    const key = `${ALPHA}:${attachment.sha256}:${attachment.nonce}:${attachment.version}`;
    addRows(dump, 'few-media-blobs', 'blobs', [[key, { bytes: u8(IMAGE_BYTES[role]), type: 'image/png' }]]);
    addRows(dump, 'few-media-meta', 'meta', [[key, { messageIds: [IMAGE_MESSAGE_ID] }]]);
  }
  return dump;
}

async function boot(browser: { newContext: (opts: object) => Promise<BrowserContext> }, label: 'a' | 'b'): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  await suppressErrorOverlay(context);
  const page = await context.newPage();
  await seedLegacyProfile(context, page, deviceOf(label));
  await page.goto('/groups/');
  await expect(page.getByTestId('groups-list').or(page.getByTestId('groups-list-deprecated'))).toBeVisible({ timeout: 60_000 });
  return { context, page };
}

const detailUrl = (id: string) => `/groups/?id=${id}`;
const cardOf = (page: Page, id: string) => page.getByTestId(`group-card-${id}`);

/** The history a deprecated group shows (also checked after a reload): chat, poll, cached image. */
async function expectHistory(page: Page) {
  await expect(page.getByTestId('deprecated-group-detail')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('deprecated-group-badge')).toBeVisible();
  await expect(page.getByText('alpha from alice')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('alpha from bob')).toBeVisible();
  const openPoll = page.getByTestId(`poll-history-card-${POLL_ID}`);
  const closedPoll = page.getByTestId(`poll-results-card-${CLOSED_POLL_ID}`);
  if (POLLS_ENABLED) {
    await expect(page.getByTestId('msg-legacy-open')).toContainText(POLL_TITLE);
    await expect(page.getByTestId('msg-legacy-close')).toContainText(CLOSED_POLL_TITLE);
    await expect(openPoll).toBeVisible();
    await expect(openPoll).toContainText(POLL_TITLE);
    await expect(closedPoll).toContainText('Pizza');
    await expect(closedPoll).toContainText('1 (100%)');
  } else {
    await expect(page.getByTestId('msg-legacy-open')).toHaveCount(0);
    await expect(page.getByTestId('msg-legacy-close')).toHaveCount(0);
    const history = await readIdbRecord<Array<{ id: string }>>(page, 'keyval-store', 'keyval', `few:messages:${ALPHA}`);
    expect(history?.map(({ id }) => id)).toEqual(expect.arrayContaining(['legacy-open', 'legacy-close']));
    await expect(openPoll).toHaveCount(0);
    await expect(closedPoll).toHaveCount(0);
    const polls = await readIdbRecord<Array<{ id: string }>>(page, 'keyval-store', 'keyval', `few:polls:${ALPHA}`);
    expect(polls?.map(({ id }) => id)).toEqual(expect.arrayContaining([POLL_ID, CLOSED_POLL_ID]));
  }
  // The bubble shows the cached THUMB (24px), not the full image (48px).
  await expect(page.getByTestId('image-thumbnail')).toBeVisible();
  await expect(page.getByTestId('image-thumbnail')).toHaveJSProperty('naturalWidth', 24);
  // The legacy vote must survive migration even when survey UI is disabled.
  const legacyVotes = await readIdbRecord<Array<{ voterPubkey: string }>>(page, 'keyval-store', 'keyval', `few:poll-votes:${CLOSED_POLL_ID}`);
  const scopedVotes = await readIdbRecord<Array<{ voterPubkey: string }>>(page, 'keyval-store', 'keyval', `few:poll-votes:${ALPHA}:${CLOSED_POLL_ID}`);
  expect([...(legacyVotes ?? []), ...(scopedVotes ?? [])].some((vote) => vote.voterPubkey === ALICE)).toBe(true);
  // Read-only: no composer, no vote button.
  await expect(page.getByTestId('chat-input')).toHaveCount(0);
  await expect(page.getByTestId(`poll-vote-btn-${POLL_ID}`)).toHaveCount(0);
}

test.describe.serial('Legacy migration and group recreation with two profiles (AC-INV-2)', () => {
  let aliceCtx: BrowserContext;
  let bobCtx: BrowserContext;
  let alice: Page;
  let bob: Page;
  let newGroupId = '';
  /** Unix seconds when this spec started: group messages (445) carry their real send time. */
  let specStart = 0;

  /**
   * This spec's wire traffic. The e2e relay caps every filter at 500 events (strfry.e2e.conf maxFilterLimit) and returns the
   * newest first, while gift wraps are backdated by up to two days (NIP-59): an unscoped query in a full run sees only part
   * of the relay. So each query is scoped: group messages sent since the spec started, gift wraps addressed to the two
   * profiles, and anything the two profiles signed themselves.
   */
  async function ownTraffic(page: Page, kinds: number[] = [445, 1059]) {
    const queries = [];
    if (kinds.includes(445)) queries.push(queryRelayForEvents(page, { kinds: [445], since: specStart, limit: 500 }));
    if (kinds.includes(1059)) queries.push(queryRelayForEvents(page, { kinds: [1059], '#p': [ALICE, BOB], limit: 500 }));
    if (kinds.length === 0) queries.push(queryRelayForEvents(page, { authors: [ALICE, BOB], limit: 500 }));
    const byId = new Map<string, Awaited<ReturnType<typeof queryRelayForEvents>>[number]>();
    for (const events of await Promise.all(queries)) for (const event of events) byId.set(event.id, event);
    return [...byId.values()];
  }

  test.beforeAll(async ({ browser }) => {
    specStart = Math.floor(Date.now() / 1000) - 60;
    ({ context: aliceCtx, page: alice } = await boot(browser, 'a'));
    ({ context: bobCtx, page: bob } = await boot(browser, 'b'));
  });

  test.afterAll(async () => {
    await aliceCtx?.close();
    await bobCtx?.close();
  });

  test('both profiles list the shared legacy group as unavailable and show its history, also after a reload', async () => {
    for (const page of [alice, bob]) {
      await expect(cardOf(page, ALPHA)).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTestId(`group-deprecated-badge-${ALPHA}`)).toBeVisible();
      await cardOf(page, ALPHA).click();
      await expectHistory(page);
      // After a reload of the open group (a fresh load of the page from storage alone).
      await page.reload();
      await expectHistory(page);
    }
    // The creator's other legacy groups are listed as well (profile a was in three, b in two).
    await alice.goto('/groups/');
    for (const id of [ALPHA, BETA, GAMMA]) await expect(alice.getByTestId(`group-deprecated-badge-${id}`)).toBeVisible({ timeout: 30_000 });
    await bob.goto('/groups/');
    for (const id of [ALPHA, BETA]) await expect(bob.getByTestId(`group-deprecated-badge-${id}`)).toBeVisible({ timeout: 30_000 });
    await expect(bob.getByTestId(`group-card-${GAMMA}`)).toHaveCount(0);
  });

  test('only an eligible recreator is offered "Recreate group" (Beta is administered by b only)', async () => {
    await alice.goto(detailUrl(BETA));
    await expect(alice.getByTestId('deprecated-group-detail')).toBeVisible({ timeout: 60_000 });
    await expect(alice.getByTestId('recreate-group-btn')).toHaveCount(0);
    await bob.goto(detailUrl(BETA));
    await expect(bob.getByTestId('deprecated-group-detail')).toBeVisible({ timeout: 60_000 });
    await expect(bob.getByTestId('recreate-group-btn')).toBeVisible({ timeout: 30_000 });
  });

  test('an eligible recreator recreates the shared group; the new group is linked and the unreachable member waits', async () => {
    // b's client has published its key package: the invitation can reach it (a read of the relay).
    await expect.poll(async () => (await queryRelayForEvents(bob, { kinds: [30443], authors: [BOB] })).length, { timeout: 60_000 }).toBeGreaterThan(0);

    await alice.goto(detailUrl(ALPHA));
    await expect(alice.getByTestId('deprecated-group-detail')).toBeVisible({ timeout: 60_000 });
    await expect(alice.getByTestId('recreate-group-btn')).toBeVisible({ timeout: 30_000 });
    await alice.getByTestId('recreate-group-btn').click();

    await expect(alice).toHaveURL(new RegExp(`/groups/?\\?id=(?!${ALPHA})[0-9a-f]{64}`), { timeout: 90_000 });
    newGroupId = new URL(alice.url()).searchParams.get('id')!;
    expect(newGroupId).not.toBe(ALPHA);
    await expect(alice.getByTestId('group-detail-page')).toBeVisible({ timeout: 60_000 });
    // c has no running client: not reachable, so waiting for an update (never invited automatically).
    await openGroupSettings(alice);
    await expect(alice.getByTestId(`waiting-member-${CAROL}`)).toBeVisible({ timeout: 30_000 });
    await dismissErrorOverlay(alice);

    // The deprecated group links to the new one; a second plain recreation is no longer offered.
    await alice.goto(detailUrl(ALPHA));
    await expect(alice.getByTestId('deprecated-group-successor-link')).toBeVisible({ timeout: 60_000 });
    await expect(alice.getByTestId('recreate-group-btn')).toHaveCount(0);
    await expect(alice.getByTestId('recreate-anyway-btn')).toBeVisible();
  });

  test('the former member gets a normal invitation linked to the deprecated copy, accepts it, and both exchange messages', async () => {
    // The invitation arrives live on b's open deprecated copy (no reload): it is linked before it is accepted.
    await bob.goto(detailUrl(ALPHA));
    await expect(bob.getByTestId('deprecated-group-detail')).toBeVisible({ timeout: 60_000 });
    await expect(bob.getByTestId('deprecated-group-invitation-link')).toBeVisible({ timeout: 120_000 });
    await bob.goto('/groups/');
    await expect(bob.getByTestId('pending-invitations-section')).toBeVisible({ timeout: 60_000 });
    await acceptInvitationAndWaitJoined(bob, 'Legacy Alpha');

    await bob.goto(detailUrl(newGroupId));
    await expect(bob.getByTestId('group-detail-page')).toBeVisible({ timeout: 60_000 });
    await alice.goto(detailUrl(newGroupId));
    await expect(alice.getByTestId('group-detail-page')).toBeVisible({ timeout: 60_000 });

    const fromBob = `hello from bob ${Date.now()}`;
    await bob.getByTestId('chat-input').fill(fromBob);
    await bob.getByTestId('chat-send-btn').click();
    await expect(alice.getByText(fromBob)).toBeVisible({ timeout: 90_000 });
    const fromAlice = `hello from alice ${Date.now()}`;
    await alice.getByTestId('chat-input').fill(fromAlice);
    await alice.getByTestId('chat-send-btn').click();
    await expect(bob.getByText(fromAlice)).toBeVisible({ timeout: 90_000 });
  });

  test('after the accept, b\'s deprecated copy links to the new group and keeps its history, also after a reload', async () => {
    await bob.goto(detailUrl(ALPHA));
    await expect(bob.getByTestId('deprecated-group-successor-link')).toBeVisible({ timeout: 60_000 });
    await bob.reload();
    await expectHistory(bob);
    await expect(bob.getByTestId('deprecated-group-successor-link')).toBeVisible({ timeout: 60_000 });
  });

  test('deleting a deprecated group is local only: its card is gone after a reload and nothing is published', async () => {
    // Group messages (445) and gift wraps (1059) are signed by ephemeral keys, so an author filter cannot see them: compare
    // the ids of this spec's such events instead (see ownTraffic).
    const wireIds = async () => new Set((await ownTraffic(alice)).map((event) => event.id));
    // A full page load starts a session, which by design publishes a link-sync-request gift wrap to the other admin, and it can
    // do so several seconds AFTER the page looks ready (measured: ~7-10 s). A wire-level "nothing was published" check must
    // therefore (1) take bob out of the picture (his context is not needed any more, and a closed page cannot publish), (2) do
    // alice's only full load BEFORE the baseline and wait until that session-start wrap has actually reached the relay, then
    // for a quiet relay (a baseline taken a moment earlier read the late wrap as "the delete published"), and (3) run the
    // delete and the assertions with no full page load in between. The persistence reload comes last.
    await bobCtx.close();
    const beforeLoad = (await wireIds()).size;
    await alice.goto(detailUrl(GAMMA));
    await expect(alice.getByTestId('deprecated-group-detail')).toBeVisible({ timeout: 60_000 });
    // Best effort, not a requirement (the wrap may already have been published before the page looked ready): give the late
    // session-start wrap up to 20 s to show up, then insist on a quiet relay below.
    for (let waited = 0; waited < 20_000 && (await wireIds()).size <= beforeLoad; waited += 1_000) await alice.waitForTimeout(1_000);
    let previous = -1;
    let stableSamples = 0;
    await expect.poll(async () => {
      const size = (await wireIds()).size;
      stableSamples = size === previous ? stableSamples + 1 : 0;
      previous = size;
      return stableSamples >= 3;
    }, { timeout: 45_000, intervals: [1_500] }).toBe(true);
    const before = await wireIds();
    const authoredBefore = (await queryRelayForEvents(alice, { authors: [ALICE] })).length;

    await alice.getByTestId('delete-deprecated-group-btn').click();
    await alice.getByTestId('delete-deprecated-group-confirm-btn').click();
    await expect(alice.getByTestId('deprecated-group-detail')).toHaveCount(0, { timeout: 30_000 });
    // The set of wire events does not grow, now and for a few seconds after (a late publish would show up here).
    for (let round = 0; round < 4; round++) {
      const added = [...(await wireIds())].filter((id) => !before.has(id));
      expect(added, `new 445/1059 events after the delete (round ${round})`).toEqual([]);
      await alice.waitForTimeout(1_000);
    }
    expect((await queryRelayForEvents(alice, { authors: [ALICE] })).length).toBe(authoredBefore);
    // Persistence: after a full reload (last, since it starts a session) the deleted card stays gone.
    await alice.goto('/groups/');
    await expect(cardOf(alice, ALPHA)).toBeVisible({ timeout: 60_000 });
    await expect(cardOf(alice, GAMMA)).toHaveCount(0);
    await alice.reload();
    await expect(cardOf(alice, ALPHA)).toBeVisible({ timeout: 60_000 });
    await expect(cardOf(alice, GAMMA)).toHaveCount(0);
    // Only the deleted group went: the other legacy groups and their history are untouched.
    await expect(cardOf(alice, BETA)).toBeVisible();
  });

  test('nothing but gift wraps and group messages carries the migration: no profile and no cleartext legacy group id on the relay (AC-INV-3)', async () => {
    const own = await queryRelayForEvents(alice, { authors: [ALICE, BOB] });
    expect(own.length).toBeGreaterThan(0);
    expect(own.filter((event) => event.kind === 0)).toEqual([]);
    const everything = [...await ownTraffic(alice), ...await ownTraffic(alice, [])];
    const mentioning = everything.filter((event) => JSON.stringify(event).includes(ALPHA) || JSON.stringify(event).includes('legacyGroupId'));
    expect(mentioning.map((event) => event.kind)).toEqual([]);
    // The recreation itself produced group messages and gift wraps.
    expect(everything.some((event) => event.kind === 445)).toBe(true);
    expect(everything.some((event) => event.kind === 1059)).toBe(true);
  });
});
