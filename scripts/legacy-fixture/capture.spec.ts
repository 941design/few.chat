// Legacy-fixture capture spec (epic marmot-migration-robustness, S2).
//
// NOT part of the app's own test suite. `scripts/legacy-fixture/capture.mjs`
// copies this file into a scratch worktree of the DEPLOYED LEGACY BUILD
// (commit 9eef568) as `tests/e2e/groups-legacy-capture.spec.ts` and runs it
// there with that build's own Playwright, dev server and the e2e strfry relay.
// It therefore imports the legacy build's own e2e helpers (`./helpers/...`),
// which do not exist in the main tree.
//
// Every group action is driven through the legacy app's UI (create, invite,
// Welcome accept, grant admin, chat). Nothing is hand-signed or sent over a
// raw relay socket; the only raw-relay access is the READ-ONLY query used to
// pick up the kind-30443 key-package event the legacy build itself published.
//
// Scenario (profiles A, B, C = the e2e suite's throwaway test identities —
// seeds are public constants in helpers/auth-helpers.ts, no real secrets):
//   G1 "Legacy Alpha": A creates; B and C join by Welcome; A grants B admin
//      -> admin set changes after creation ([A] -> [A,B]); several admins;
//      B is a non-creator admin; C is a Welcome joiner and not an admin.
//   G2 "Legacy Beta":  B creates and invites A; A joins by Welcome (non-admin).
//      -> a second group shared by A and B with a different creator.
//   G3 "Legacy Gamma": A creates and never invites (sole-admin, single member).
//
// Output (directory from env LEGACY_FIXTURE_OUT):
//   profile-<a|b|c>.json   IndexedDB dump + lp_* localStorage of that profile
//   keypackage-30443.json  a kind-30443 event published by the legacy build
//   manifest.json          admin/member lists AS THE LEGACY BUILD REPORTS THEM
//                          (the group-detail member list: member rows and admin
//                          badges), per profile and group

import { test, expect, BrowserContext, Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { USER_A, USER_B, USER_C, computeTestKeypairs } from './helpers/auth-helpers';
import { clearAppState } from './helpers/clear-state';
import { dismissErrorOverlay, suppressErrorOverlay } from './helpers/dismiss-error-overlay';
import { queryRelayForEvents } from './helpers/relay-query';

const BASE_URL = process.env.BASE_URL || 'http://localhost:3100';
const OUT_DIR = process.env.LEGACY_FIXTURE_OUT;
const BUILD = process.env.LEGACY_FIXTURE_BUILD ?? '9eef568';

type User = typeof USER_A;
type Booted = { context: BrowserContext; page: Page; user: User; label: 'a' | 'b' | 'c'; nickname: string };

const G1 = 'Legacy Alpha';
const G2 = 'Legacy Beta';
const G3 = 'Legacy Gamma';

// What the scenario below drives, recorded in the manifest next to what the
// legacy build reported. USER_* pubkeys are filled by computeTestKeypairs().
const SCENARIO: Record<string, { creator: User; adminGrants: User[] }> = {
  [G1]: { creator: USER_A, adminGrants: [USER_B] },
  [G2]: { creator: USER_B, adminGrants: [] },
  [G3]: { creator: USER_A, adminGrants: [] },
};

async function bootUser(
  browser: { newContext: (opts: object) => Promise<BrowserContext> },
  user: User,
  label: 'a' | 'b' | 'c',
  nickname: string,
): Promise<Booted> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  await suppressErrorOverlay(context);
  await context.addInitScript(
    ({ privateKeyHex, pubkeyHex, seedHex, nick }) => {
      localStorage.setItem('lp_nostrIdentity_v1', JSON.stringify({ privateKeyHex, pubkeyHex, seedHex }));
      localStorage.setItem('lp_userProfile_v1', JSON.stringify({ nickname: nick, avatar: null }));
    },
    { privateKeyHex: user.privateKeyHex, pubkeyHex: user.pubkeyHex, seedHex: user.seedHex, nick: nickname },
  );
  const page = await context.newPage();
  await page.goto('/');
  await clearAppState(page);
  await page.reload();
  await page.goto('/groups/');
  await expect(
    page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
  ).toBeVisible({ timeout: 60_000 });
  return { context, page, user, label, nickname };
}

async function waitForKeyPackages(page: Page, pubkeyHex: string): Promise<void> {
  await expect
    .poll(
      async () =>
        (await queryRelayForEvents(page, { kinds: [443, 30443], authors: [pubkeyHex], limit: 1 })).length,
      { timeout: 60_000, intervals: [3_000, 5_000, 5_000, 5_000, 5_000, 5_000, 5_000] },
    )
    .toBeGreaterThanOrEqual(1);
}

async function createGroup(page: Page, name: string): Promise<void> {
  await retryNavigation(async () => {
    await page.goto('/groups/');
    await expect(
      page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
    ).toBeVisible({ timeout: 40_000 });
  });
  await page.getByTestId('create-group-btn').click();
  await expect(page.getByTestId('create-group-modal-content')).toBeVisible();
  await page.getByTestId('create-group-name-input').fill(name);
  await page.getByTestId('create-group-submit-btn').click();
  await expect(page.getByText(name).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('create-group-modal-content')).not.toBeVisible({ timeout: 10_000 });
  await dismissErrorOverlay(page);
  await page.waitForTimeout(3_000);
}

/**
 * The legacy dev server occasionally serves a blank or half-hydrated page while
 * three browsers compile routes at once. Navigation-only steps (idempotent, no
 * app state changed) are therefore retried with a fresh load; steps that change
 * state (invite, grant, send) are never retried.
 */
async function retryNavigation<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

async function openGroupDetail(page: Page, groupName: string): Promise<void> {
  await retryNavigation(async () => {
    await page.goto('/groups/');
    await expect(
      page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
    ).toBeVisible({ timeout: 40_000 });
    await dismissErrorOverlay(page);
    await page.locator('[data-testid^="group-card-"]', { hasText: groupName }).click();
    await expect(page.getByTestId('group-detail-page')).toBeVisible({ timeout: 30_000 });
  });
}

async function inviteMember(page: Page, invitee: User): Promise<void> {
  // Same steps as the legacy suite's inviteContactViaPicker, with the two
  // navigation steps retried (see retryNavigation). The invite itself is never retried.
  const groupUrl = page.url();
  await retryNavigation(async () => {
    await page.goto('/add#c=' + invitee.npub);
    // A group co-member is already a contact, which the legacy build reports as an
    // info alert (no test id): that is as good as the success marker.
    await expect(
      page.getByTestId('contact-added-success').or(page.getByTestId('add-page-error')).or(page.getByText(/already in your contacts/i)),
    ).toBeVisible({ timeout: 40_000 });
  });
  await retryNavigation(async () => {
    await page.goto(groupUrl);
    await expect(page.getByTestId('group-detail-page')).toBeVisible({ timeout: 40_000 });
  });
  await dismissErrorOverlay(page);
  await page.getByTestId('invite-member-btn').click();
  await expect(page.getByTestId('invite-member-modal-content')).toBeVisible();
  await expect(page.getByTestId('invite-contact-list')).toBeVisible({ timeout: 10_000 });
  const row = page.getByTestId(`invite-contact-row-${invitee.pubkeyHex}`);
  await expect(row).toBeAttached({ timeout: 30_000 });
  await row.click();
  await page.getByTestId('invite-submit-btn').click();
  await expect(page.getByTestId('invite-success')).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3_000);
}

/** Accept the newest pending invitation (Welcome), then open the joined group. */
async function acceptInvitationAndOpen(page: Page, groupName: string): Promise<void> {
  await retryNavigation(async () => {
    await page.goto('/groups/');
    await expect(
      page.getByTestId('groups-empty-state').or(page.getByTestId('groups-list')),
    ).toBeVisible({ timeout: 40_000 });
  });
  const accept = page.locator('[data-testid^="accept-invitation-"]').last();
  await expect(accept).toBeVisible({ timeout: 60_000 });
  await accept.click();
  await expect(page.getByText(groupName).first()).toBeVisible({ timeout: 60_000 });
  // Give the joiner's profile rumor time to publish before the next navigation
  // reloads the app and cuts it off.
  await page.waitForTimeout(10_000);
  await openGroupDetail(page, groupName);
  await page.waitForTimeout(5_000);
}

/** Wait until `observer`'s member list shows `pubkeyHex` as a confirmed (non-pending) member. */
async function waitConfirmed(observer: Page, pubkeyHex: string): Promise<void> {
  const short = pubkeyHex.slice(0, 8);
  await expect(observer.getByTestId(`member-item-${short}`)).toBeVisible({ timeout: 60_000 });
  await expect(observer.getByTestId(`member-pending-${short}`)).not.toBeVisible({ timeout: 120_000 });
}

async function grantAdmin(adminPage: Page, targetPubkeyHex: string): Promise<void> {
  const short = targetPubkeyHex.slice(0, 8);
  await expect(adminPage.getByTestId(`member-item-${short}`)).toBeVisible({ timeout: 60_000 });
  await expect(adminPage.getByTestId(`member-pending-${short}`)).not.toBeVisible({ timeout: 90_000 });
  const makeAdmin = adminPage.getByTestId(`make-admin-${short}`);
  await expect(makeAdmin).toBeVisible({ timeout: 30_000 });
  await makeAdmin.click();
  const confirm = adminPage.getByTestId(`make-admin-confirm-${short}`);
  await expect(confirm).toBeVisible({ timeout: 10_000 });
  await confirm.click();
  await expect(confirm).not.toBeVisible({ timeout: 15_000 });
  await adminPage.waitForTimeout(5_000);
}

async function sendChat(page: Page, text: string): Promise<void> {
  const input = page.getByTestId('chat-input');
  await expect(input).toBeVisible({ timeout: 30_000 });
  await input.fill(text);
  await page.getByTestId('chat-send-btn').click();
  await expect(page.getByText(text).first()).toBeVisible({ timeout: 30_000 });
}

/**
 * Serialise every IndexedDB database (version, per-store keyPath/autoIncrement, rows) of the page into a tagged-JSON structure
 * that preserves the stored SHAPE of each value (raw Uint8Array vs an object
 * with a `bytes` field etc.): {$t:'u8',hex} for typed arrays, {$t:'ab',hex} for
 * ArrayBuffers, {$t:'bigint'|'date'|'map'|'set'|'undef'} for the rest; plain
 * objects/arrays recurse unchanged.
 */
async function dumpIndexedDb(page: Page): Promise<unknown> {
  return page.evaluate(async () => {
    const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
    const enc = (v: unknown): unknown => {
      if (v === undefined) return { $t: 'undef' };
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
      if (typeof v === 'bigint') return { $t: 'bigint', v: v.toString() };
      if (v instanceof Date) return { $t: 'date', iso: v.toISOString() };
      if (v instanceof ArrayBuffer) return { $t: 'ab', hex: hex(new Uint8Array(v)) };
      if (ArrayBuffer.isView(v)) {
        const u = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        return { $t: 'u8', ctor: v.constructor.name, hex: hex(u) };
      }
      if (v instanceof Map) return { $t: 'map', entries: Array.from(v.entries()).map(([k, x]) => [enc(k), enc(x)]) };
      if (v instanceof Set) return { $t: 'set', values: Array.from(v.values()).map(enc) };
      if (Array.isArray(v)) return v.map(enc);
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = enc(x);
      return out;
    };
    const dbs = (await indexedDB.databases()).map((d) => d.name).filter((n): n is string => !!n);
    const result: Record<string, { version: number; stores: Record<string, { keyPath: unknown; autoIncrement: boolean; rows: Array<[unknown, unknown]> }> }> = {};
    for (const name of dbs.sort()) {
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const stores: Record<string, { keyPath: unknown; autoIncrement: boolean; rows: Array<[unknown, unknown]> }> = {};
      for (const store of Array.from(db.objectStoreNames).sort()) {
        const tx = db.transaction(store, 'readonly');
        const os = tx.objectStore(store);
        const keys = await new Promise<IDBValidKey[]>((res, rej) => {
          const r = os.getAllKeys();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        const vals = await new Promise<unknown[]>((res, rej) => {
          const r = os.getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        stores[store] = {
          keyPath: os.keyPath,
          autoIncrement: os.autoIncrement,
          rows: keys.map((k, i) => [enc(k), enc(vals[i])] as [unknown, unknown]),
        };
      }
      db.close();
      result[name] = { version: db.version, stores };
    }
    return result;
  });
}

/** The group-detail member list exactly as the legacy build renders it. */
async function readReportedMembers(page: Page, groupName: string, known: User[]) {
  await openGroupDetail(page, groupName);
  // Wait for the member list and for the admin badges to settle.
  await expect(page.locator('[data-testid^="member-item-"]').first()).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(4_000);
  const rows = await page.evaluate(() => ({
    members: Array.from(document.querySelectorAll('[data-testid^="member-item-"]')).map((e) =>
      (e.getAttribute('data-testid') as string).slice('member-item-'.length),
    ),
    pending: Array.from(document.querySelectorAll('[data-testid^="member-pending-"]')).map((e) =>
      (e.getAttribute('data-testid') as string).slice('member-pending-'.length),
    ),
    admins: Array.from(document.querySelectorAll('[data-testid^="admin-badge-"]')).map((e) =>
      (e.getAttribute('data-testid') as string).slice('admin-badge-'.length),
    ),
  }));
  const full = (short: string): string => {
    const hit = known.filter((u) => u.pubkeyHex.startsWith(short));
    if (hit.length !== 1) throw new Error(`cannot resolve member prefix ${short} to exactly one fixture identity`);
    return hit[0].pubkeyHex;
  };
  const uniq = (xs: string[]) => Array.from(new Set(xs.map(full))).sort();
  return {
    members: uniq(rows.members.filter((m) => !rows.pending.includes(m))),
    pendingMembers: uniq(rows.pending),
    admins: uniq(rows.admins),
  };
}

test.describe.serial('legacy fixture capture', () => {
  let A: Booted;
  let B: Booted;
  let C: Booted;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(600_000);
    if (!OUT_DIR) throw new Error('LEGACY_FIXTURE_OUT is not set — run via scripts/legacy-fixture/capture.mjs');
    await computeTestKeypairs();
    A = await bootUser(browser, USER_A, 'a', 'alice');
    B = await bootUser(browser, USER_B, 'b', 'bob');
    C = await bootUser(browser, USER_C, 'c', 'carol');
  });

  test.afterAll(async () => {
    await A?.context.close();
    await B?.context.close();
    await C?.context.close();
  });

  test('key packages are published by all three profiles', async () => {
    test.setTimeout(300_000);
    await waitForKeyPackages(A.page, A.user.pubkeyHex);
    await waitForKeyPackages(B.page, B.user.pubkeyHex);
    await waitForKeyPackages(C.page, C.user.pubkeyHex);
  });

  test('G1: A creates, B and C join by Welcome, A grants B admin', async () => {
    test.setTimeout(600_000);
    await createGroup(A.page, G1);
    await openGroupDetail(A.page, G1);
    await inviteMember(A.page, B.user);
    await acceptInvitationAndOpen(B.page, G1);
    await openGroupDetail(A.page, G1);
    await waitConfirmed(A.page, B.user.pubkeyHex);
    await inviteMember(A.page, C.user);
    await acceptInvitationAndOpen(C.page, G1);
    await openGroupDetail(A.page, G1);
    await waitConfirmed(A.page, C.user.pubkeyHex);
    await grantAdmin(A.page, B.user.pubkeyHex);
    // B observes the UpdateMetadata commit (it can now invite).
    await openGroupDetail(B.page, G1);
    await expect(B.page.getByTestId('invite-member-btn')).toBeEnabled({ timeout: 60_000 });
    await sendChat(A.page, 'alpha from alice');
    await sendChat(B.page, 'alpha from bob');
    await openGroupDetail(C.page, G1);
    await sendChat(C.page, 'alpha from carol');
  });

  test('G2: B creates and invites A, who joins by Welcome', async () => {
    test.setTimeout(400_000);
    await createGroup(B.page, G2);
    await openGroupDetail(B.page, G2);
    await inviteMember(B.page, A.user);
    await acceptInvitationAndOpen(A.page, G2);
    await openGroupDetail(B.page, G2);
    await waitConfirmed(B.page, A.user.pubkeyHex);
    await sendChat(A.page, 'beta from alice');
    await openGroupDetail(B.page, G2);
    await sendChat(B.page, 'beta from bob');
  });

  test('G3: A creates a group and never invites', async () => {
    await createGroup(A.page, G3);
    await openGroupDetail(A.page, G3);
    await sendChat(A.page, 'gamma from alice');
  });

  test('dump profiles, manifest and the key-package event', async () => {
    test.setTimeout(400_000);
    const outDir = OUT_DIR as string;
    mkdirSync(outDir, { recursive: true });
    const known = [USER_A, USER_B, USER_C];

    // Let in-flight commits / profile rumors settle before reading state.
    await A.page.waitForTimeout(10_000);

    const plan: Array<{ who: Booted; groups: string[] }> = [
      { who: A, groups: [G1, G2, G3] },
      { who: B, groups: [G1, G2] },
      { who: C, groups: [G1] },
    ];

    const manifest: {
      build: string;
      capturedAt: string;
      note: string;
      profiles: Record<string, { pubkey: string; file: string; groups: Array<Record<string, unknown>> }>;
    } = {
      build: BUILD,
      capturedAt: new Date().toISOString(),
      note:
        'admins/members are what the legacy build reported in its group-detail member list at capture time ' +
        '(member rows minus pending rows; admin badges). Pubkeys are hex, sorted.',
      profiles: {},
    };

    // Read the reported lists first (navigates), then dump storage.
    const reported: Record<string, Record<string, Awaited<ReturnType<typeof readReportedMembers>>>> = {};
    for (const { who, groups } of plan) {
      reported[who.label] = {};
      for (const g of groups) reported[who.label][g] = await readReportedMembers(who.page, g, known);
    }
    await A.page.waitForTimeout(3_000);

    for (const { who } of plan) {
      const idb = (await dumpIndexedDb(who.page)) as Record<string, { stores: Record<string, { rows: Array<[string, any]> }> }>;
      const ls = await who.page.evaluate(() => {
        const out: Record<string, string> = {};
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i) as string;
          if (k.startsWith('lp_')) out[k] = localStorage.getItem(k) as string;
        }
        return out;
      });
      const file = `profile-${who.label}.json`;
      writeFileSync(
        join(outDir, file),
        JSON.stringify({ build: BUILD, label: who.label, nickname: who.nickname, pubkey: who.user.pubkeyHex, localStorage: ls, indexedDB: idb }, null, 1) + '\n',
      );

      // Resolve group name -> overlay id (== key of the MLS client state row).
      const metaRows = (idb['few-groups-meta']?.stores['groups']?.rows ?? []) as Array<[string, any]>;
      const stateKeys = new Set(((idb['few-groups-state']?.stores['state']?.rows ?? []) as Array<[string, unknown]>).map(([k]) => k));
      const groups = plan.find((p) => p.who === who)!.groups.map((name) => {
        const row = metaRows.find(([, v]) => v && v.name === name);
        if (!row) throw new Error(`profile ${who.label}: no overlay row for ${name}`);
        const id = row[0];
        if (!stateKeys.has(id)) throw new Error(`profile ${who.label}: no few-groups-state row for ${name} (${id})`);
        // Scenario facts (what the test drove), recorded next to what the build reported.
        const facts = SCENARIO[name];
        return {
          id,
          name,
          creator: facts.creator.pubkeyHex,
          joinedByWelcome: facts.creator !== who.user,
          initialAdmins: [facts.creator.pubkeyHex],
          adminSetChangedAfterCreation: facts.adminGrants.length > 0,
          ...reported[who.label][name],
        };
      });
      manifest.profiles[who.label] = { pubkey: who.user.pubkeyHex, file, groups };
    }

    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');

    const kp = await queryRelayForEvents(A.page, { kinds: [30443], authors: [A.user.pubkeyHex], limit: 1 });
    if (kp.length < 1) throw new Error('no kind-30443 key-package event published by the legacy build');
    writeFileSync(join(outDir, 'keypackage-30443.json'), JSON.stringify(kp[0], null, 1) + '\n');
  });
});
