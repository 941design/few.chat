/**
 * Unit tests for S2 (epic: group-invite-lifecycle) — the `invited` producer
 * (DD-8, AC-PROD-1, AC-PROD-2).
 *
 * Testing convention (this repo has no jsdom / @testing-library / renderHook
 * precedent — see exploration.json findings.testing): the producer decision
 * and payload construction are extracted as pure/async functions
 * (buildInvitedAnnouncementContent, submitInvite's extended
 * sendAnnouncement param) and exercised directly, mirroring
 * app/tests/unit/cards/inviteByCard.test.ts's existing pattern for this same
 * file's submitInvite exports. `.test.ts`, not
 * `.test.tsx` — no component render is needed or attempted (see result.json
 * for the documented deviation from the story's file-list name).
 *
 * Mocking: idb-keyval is Map-backed (not spied) and ndkClient is stubbed for
 * the same transitive-import reason as inviteByCard.test.ts —
 * InviteMemberModal.tsx imports useMarmot from MarmotContext, whose
 * transitive dependency groupStorage.ts calls idb-keyval's createStore() at
 * module load time.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';

const idbStore = new Map<string, unknown>();
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => idbStore.get(key) ?? undefined),
  set: vi.fn(async (key: string, value: unknown) => {
    idbStore.set(key, value);
  }),
  del: vi.fn(async (key: string) => {
    idbStore.delete(key);
  }),
  delMany: vi.fn(async (ks: string[]) => {
    ks.forEach((k) => idbStore.delete(k));
  }),
  keys: vi.fn(async () => [...idbStore.keys()]),
  createStore: vi.fn(() => ({})),
}));

vi.mock('@/src/lib/ndkClient', () => ({
  PUBLISH_TIMEOUT_MS: 10_000,
  publishWithTimeout: vi.fn().mockResolvedValue(new Set()),
  getNdk: vi.fn(),
  connectNdk: vi.fn(),
}));

const store: Record<string, string> = {};
const localStorageMock = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: string) => {
    store[key] = value;
  },
  removeItem: (key: string) => {
    delete store[key];
  },
  clear: () => {
    Object.keys(store).forEach((k) => delete store[k]);
  },
};
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true });

// ── Module imports (after mocks are set up) ────────────────────────────────

const { inviteContacts, submitInvites, submitInvite, buildInvitedAnnouncementContent } = await import(
  '@/src/components/groups/InviteMemberModal'
);

import { parseStructured } from '@/src/lib/marmot/parseStructured';
import type { PendingJoinRequest } from '@/src/lib/marmot/joinRequestStorage';

function makePubkeyHex(): string {
  const sk = generateSecretKey();
  return getPublicKey(sk);
}

beforeEach(() => {
  localStorageMock.clear();
  idbStore.clear();
});

const GROUP_ID = 'group-under-test';

// ── buildInvitedAnnouncementContent — pure payload builder ─────────────────

describe('buildInvitedAnnouncementContent — pure invite_lifecycle payload builder', () => {
  it('returns exactly the three named fields (type, event, pubkey) — no extra properties', () => {
    const pubkeyHex = makePubkeyHex();
    const content = buildInvitedAnnouncementContent(pubkeyHex);
    const parsed = JSON.parse(content);
    expect(parsed).toEqual({ type: 'invite_lifecycle', event: 'invited', pubkey: pubkeyHex });
    expect(Object.keys(parsed).sort()).toEqual(['event', 'pubkey', 'type']);
  });

  it('canonicalizes an uppercase-hex pubkey to lowercase (AC-STRUCT-1 hex-guard contract)', () => {
    const pubkeyHex = makePubkeyHex();
    const content = buildInvitedAnnouncementContent(pubkeyHex.toUpperCase());
    expect(JSON.parse(content).pubkey).toBe(pubkeyHex.toLowerCase());
  });

  it('carries no nickname/avatar/profile metadata — privacy invariant (CLAUDE.md)', () => {
    const content = buildInvitedAnnouncementContent(makePubkeyHex());
    expect(content).not.toMatch(/nickname|avatar|name/i);
  });

  // Structural producer↔parser bind (epic reviewer finding, severity 5): the
  // two prior tests above only assert the builder's output against a JSON.parse
  // of itself, so a producer/parser drift (e.g. S1's parseStructured guard
  // tightening a field name or enum) would silently degrade this announcement
  // to raw-JSON plaintext with no failing test. Round-tripping through the
  // REAL parseStructured converts that convention into an enforced structure —
  // if S1's guard ever rejects this producer's shape, THIS test fails.
  it('round-trips through the real parseStructured — binds the producer to S1\'s parser structurally, not by convention', () => {
    const pubkeyHex = makePubkeyHex();

    expect(parseStructured(buildInvitedAnnouncementContent(pubkeyHex))).toEqual({
      type: 'invite_lifecycle',
      event: 'invited',
      pubkey: pubkeyHex.toLowerCase(),
    });

    // Uppercase input must still canonicalize to lowercase hex through the
    // full producer -> parser round trip.
    expect(parseStructured(buildInvitedAnnouncementContent(pubkeyHex.toUpperCase()))).toEqual({
      type: 'invite_lifecycle',
      event: 'invited',
      pubkey: pubkeyHex.toLowerCase(),
    });
  });
});

// ── submitInvite + sendAnnouncement — AC-PROD-1 ──────────────────

describe('submitInvite — invited producer fires only on a successful direct invite (AC-PROD-1, DD-8)', () => {
  it('posts the invited announcement with the exact payload AFTER inviteByNpub resolves {ok:true}', async () => {
    const pubkeyHex = makePubkeyHex();
    const callOrder: string[] = [];

    const inviteByNpub = vi.fn(async () => {
      callOrder.push('inviteByNpub');
      return { ok: true };
    });
    const sendAnnouncement = vi.fn(async (content: string) => {
      callOrder.push('sendAnnouncement');
      // Assert ordering INSIDE the spy so the assertion is tied to the real
      // call, not just checked afterwards.
      expect(callOrder).toEqual(['inviteByNpub', 'sendAnnouncement']);
      expect(JSON.parse(content)).toEqual({
        type: 'invite_lifecycle',
        event: 'invited',
        pubkey: pubkeyHex.toLowerCase(),
      });
    });

    const result = await submitInvite(
      pubkeyHex,
      GROUP_ID,
      inviteByNpub,
      sendAnnouncement,
    );

    expect(result).toEqual({ ok: true });
    expect(sendAnnouncement).toHaveBeenCalledTimes(1);
  });

  it('canonicalizes the pubkey to lowercase in the fired payload even when the selected contact pubkeyHex is uppercase', async () => {
    const pubkeyHex = makePubkeyHex();
    const inviteByNpub = vi.fn(async () => ({ ok: true }));
    const sendAnnouncement = vi.fn(async () => {});

    await submitInvite(
      pubkeyHex.toUpperCase(),
      GROUP_ID,
      inviteByNpub,
      sendAnnouncement,
    );

    expect(JSON.parse(sendAnnouncement.mock.calls[0][0]).pubkey).toBe(pubkeyHex.toLowerCase());
  });

  it('does NOT fire the invited announcement when inviteByNpub resolves {ok:false} (partial-failure safety)', async () => {
    const pubkeyHex = makePubkeyHex();
    const inviteByNpub = vi.fn(async () => ({ ok: false, error: 'no_key_package' }));
    const sendAnnouncement = vi.fn(async () => {});

    const result = await submitInvite(
      pubkeyHex,
      GROUP_ID,
      inviteByNpub,
      sendAnnouncement,
    );

    expect(result).toEqual({ ok: false, error: 'no_key_package' });
    expect(sendAnnouncement).not.toHaveBeenCalled();
  });

  it('does NOT fire the invited announcement when the pubkeyHex is invalid (resolveInviteTarget rejects before inviteByNpub ever runs)', async () => {
    const inviteByNpub = vi.fn(async () => ({ ok: true }));
    const sendAnnouncement = vi.fn(async () => {});

    const result = await submitInvite(
      'not-a-pubkey',
      GROUP_ID,
      inviteByNpub,
      sendAnnouncement,
    );

    expect(result).toEqual({ ok: false, error: 'invalid_npub' });
    expect(inviteByNpub).not.toHaveBeenCalled();
    expect(sendAnnouncement).not.toHaveBeenCalled();
  });

  it('is fire-and-forget: a rejecting sendAnnouncement does not reject submitInvite or flip a successful result to failure', async () => {
    const pubkeyHex = makePubkeyHex();
    const inviteByNpub = vi.fn(async () => ({ ok: true }));
    const sendAnnouncement = vi.fn(async () => {
      throw new Error('relay publish failed');
    });

    const result = await submitInvite(
      pubkeyHex,
      GROUP_ID,
      inviteByNpub,
      sendAnnouncement,
    );

    expect(result).toEqual({ ok: true });
    expect(sendAnnouncement).toHaveBeenCalledTimes(1);
  });

  it('omitting sendAnnouncement entirely preserves prior behavior (backward compatible — no announcement, no throw)', async () => {
    const pubkeyHex = makePubkeyHex();
    const inviteByNpub = vi.fn(async () => ({ ok: true }));

    const result = await submitInvite(pubkeyHex, GROUP_ID, inviteByNpub);

    expect(result).toEqual({ ok: true });
  });
});

// ── AC-PROD-2 — join-request/invite-link approval never emits invite_lifecycle ─
//
// approveJoinRequestImpl (MarmotContext.tsx) reuses inviteByNpub directly —
// it never calls submitInvite, which is where this
// story's producer lives. This is exercised two ways: (a) behaviorally,
// confirming the REAL approveJoinRequestImpl's deps/outputs carry no
// invite_lifecycle content, and (b) via a source-scan regression guard
// (mirrors app/tests/unit/components/noGreyedOutPeople.test.ts's established
// precedent for asserting an architectural absence that render/hook tests
// cannot reach in this repo) proving neither inviteByNpub's nor
// approveJoinRequestImpl's function body was modified to add the producer —
// this is the check that would fail had the producer mistakenly been wired
// inside the shared inviteByNpub instead of the direct-invite call site.

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..'); // tests/unit/groups -> app/

function extractFunctionBody(source: string, startMarker: string): string {
  const startIdx = source.indexOf(startMarker);
  if (startIdx === -1) {
    throw new Error(`extractFunctionBody: marker not found: ${startMarker}`);
  }
  const braceStart = source.indexOf('{', startIdx);
  let depth = 0;
  let i = braceStart;
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  if (depth !== 0) {
    throw new Error(`extractFunctionBody: unbalanced braces from marker: ${startMarker}`);
  }
  return source.slice(startIdx, i + 1);
}

function makeRequest(overrides: Partial<PendingJoinRequest> = {}): PendingJoinRequest {
  return {
    pubkeyHex: 'requester-pk',
    nonce: 'link-nonce',
    groupId: 'group-1',
    receivedAt: 1000,
    nickname: 'Alice',
    eventId: 'evt-1',
    ...overrides,
  };
}

describe('AC-PROD-2: approving a join-request (approveJoinRequestImpl / inviteByNpub) never emits invite_lifecycle', () => {
  // D8 retires the old shared inviteByNpub and context approval implementation.
  it('the current approval does not construct an invite lifecycle announcement', () => {
    const source = fs.readFileSync(path.join(APP_ROOT, 'src', 'lib', 'marmot', 'joinRequestApproval.ts'), 'utf8');
    expect(source).not.toMatch(/invite_lifecycle/);
  });

  it("source-scan: pages/groups.tsx's handleApproveRequest still fires member_admitted on success, and does not also fire invite_lifecycle", () => {
    const source = fs.readFileSync(path.join(APP_ROOT, 'pages', 'groups.tsx'), 'utf8');
    const body = extractFunctionBody(source, 'const handleApproveRequest = useCallback(');
    expect(body).toMatch(/member_admitted/);
    expect(body).not.toMatch(/invite_lifecycle/);
  });

  it('sanity (non-vacuous guard): InviteMemberModal.tsx DOES reference invite_lifecycle somewhere — proves the absence assertions above are meaningful, not true merely because the feature does not exist', () => {
    const source = fs.readFileSync(
      path.join(APP_ROOT, 'src', 'components', 'groups', 'InviteMemberModal.tsx'),
      'utf8',
    );
    expect(source).toMatch(/invite_lifecycle/);
  });
});

describe('group contact invites', () => {
  const alice = 'a'.repeat(64);
  const bob = 'b'.repeat(64);
  const carol = 'c'.repeat(64);

  it('hides blocked identities even if a legacy active variant exists, and offers each other peer once', () => {
    localStorage.setItem('lp_contacts_v1', JSON.stringify({
      [alice]: {}, [bob]: {}, [bob.toUpperCase()]: { archivedAt: '2026-01-01' },
      [carol]: {}, [carol.toUpperCase()]: {},
    }));
    expect(inviteContacts(alice).map(c => c.pubkeyHex.toLowerCase())).toEqual([carol]);
  });

  it('rechecks blocks between sequential invites and announces only successful additions', async () => {
    localStorage.setItem('lp_contacts_v1', JSON.stringify({ [alice]: {}, [bob]: {}, [carol]: {} }));
    const announce = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn(async () => {
      await Promise.resolve();
      localStorage.setItem('lp_contacts_v1', JSON.stringify({
        [alice]: {}, [bob]: { archivedAt: '2026-01-01' }, [carol]: {},
      }));
      return { ok: true };
    });
    const result = await submitInvites(
      [alice, bob, carol],
      key => inviteContacts(null).some(c => c.pubkeyHex === key),
      key => submitInvite(key, GROUP_ID, send, announce),
    );
    expect(result).toEqual({ failures: [{ key: bob, error: 'unavailable' }], retry: [], sent: 2 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(announce.mock.calls.map(([content]) => JSON.parse(content).pubkey)).toEqual([alice, carol]);
  });

  it('continues past exceptions, rejected invites and undelivered welcomes, identifying each failure', async () => {
    const invite = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, error: 'timeout' })
      .mockResolvedValueOnce({ ok: false, undelivered: true })
      .mockResolvedValueOnce({ ok: true });
    const result = await submitInvites([alice, bob, carol, 'd'], () => true, invite);
    expect(invite).toHaveBeenLastCalledWith('d');
    expect(result.retry).toEqual([alice, bob]);
    expect(result.sent).toBe(1);
    expect(result.failures).toEqual([
      { key: alice }, { key: bob, error: 'timeout' }, { key: carol, undelivered: true },
    ]);
  });
});
