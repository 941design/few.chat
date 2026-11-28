/**
 * Unit tests for blockContactAction.ts (epic: block-contact, story S4).
 *
 * `performBlockContact`/`performUnblockContact` are pure(-ish),
 * dependency-injected orchestration functions — no React, no jsdom needed.
 * These tests exercise the REAL exported functions with spy dependencies,
 * proving the call ORDER (not just that all calls eventually happened),
 * which is the load-bearing guarantee behind AC-VIEW-14 (the post-block wipe
 * race) and AC-UNBLOCK-2/4.
 *
 * A source-string assertion (mirroring the convention established in
 * directMessageNotifications-block-suppression.test.ts / ProfileHealWatcher's
 * AC-WATCH-2 pattern) additionally proves neither this module nor
 * BlockContactButton.tsx imports any Nostr-publish-capable module — the
 * privacy invariant (AC-PRIV-1/2/3) at the unit level. The full end-to-end
 * proof (a real WebSocket-frame publish spy across the real running app,
 * covering both the block AND unblock actions) lives in the e2e suite
 * (dm-block-contact.spec.ts).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  performBlockContact,
  performUnblockContact,
  type BlockContactDeps,
  type UnblockContactDeps,
} from '@/src/lib/blockContactAction';
import type { HistoryWipeResult } from '@/src/lib/marmot/chatPersistence';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf-8');
}

const PEER = 'b'.repeat(64);

describe('performBlockContact', () => {
  it('AC-VIEW-14 / AC-CONFIRM-2: calls archiveContact, then notifyBlockedPeersChanged, then wipeSinglePeerHistory, in that exact order', async () => {
    const callOrder: string[] = [];
    const deps: BlockContactDeps = {
      archiveContact: vi.fn((peer: string) => { callOrder.push(`archiveContact:${peer}`); }),
      notifyBlockedPeersChanged: vi.fn(() => { callOrder.push('notifyBlockedPeersChanged'); }),
      wipeSinglePeerHistory: vi.fn(async (peer: string): Promise<HistoryWipeResult> => {
        callOrder.push(`wipeSinglePeerHistory:${peer}`);
        return { threadCleared: true, countersCleared: true };
      }),
    };

    const pending = performBlockContact(PEER, deps);

    expect(callOrder).toEqual([
      `archiveContact:${PEER}`,
      'notifyBlockedPeersChanged',
      `wipeSinglePeerHistory:${PEER}`,
    ]);
    const result = await pending;
    expect(deps.archiveContact).toHaveBeenCalledTimes(1);
    expect(deps.notifyBlockedPeersChanged).toHaveBeenCalledTimes(1);
    expect(deps.wipeSinglePeerHistory).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ threadCleared: true, countersCleared: true });
  });

  it('propagates wipeSinglePeerHistory partial-failure results without throwing (AC-WIPE-5) — the block still "took" per archiveContact/notifyBlockedPeersChanged having already run', async () => {
    const deps: BlockContactDeps = {
      archiveContact: vi.fn(),
      notifyBlockedPeersChanged: vi.fn(),
      wipeSinglePeerHistory: vi.fn(async (): Promise<HistoryWipeResult> => ({ threadCleared: false, countersCleared: true })),
    };

    const result = await performBlockContact(PEER, deps);

    expect(result).toEqual({ threadCleared: false, countersCleared: true });
    expect(deps.archiveContact).toHaveBeenCalledWith(PEER);
    expect(deps.notifyBlockedPeersChanged).toHaveBeenCalledTimes(1);
  });
});

describe('performUnblockContact', () => {
  it('unarchives the contact and notifies once in synchronous order (AC-UNBLOCK-2, AC-UNBLOCK-3, AC-UNBLOCK-4, VQ-S1-024)', () => {
    const callOrder: string[] = [];
    const deps: UnblockContactDeps = {
      unarchiveContact: vi.fn((peer: string) => { callOrder.push(`unarchiveContact:${peer}`); }),
      notifyBlockedPeersChanged: vi.fn(() => { callOrder.push('notifyBlockedPeersChanged'); }),
    };

    performUnblockContact(PEER, deps);

    expect(callOrder).toEqual([`unarchiveContact:${PEER}`, 'notifyBlockedPeersChanged']);
  });});

describe('AC-PRIV-1/2/3 (unit-level structural proof — full e2e proof lives in dm-block-contact.spec.ts)', () => {
  it('blockContactAction.ts never imports any Nostr-publish-capable module (ndkClient, NDKEvent, directMessages)', () => {
    const source = readSource('src/lib/blockContactAction.ts');
    expect(source).not.toMatch(/ndkClient/);
    expect(source).not.toMatch(/NDKEvent/);
    expect(source).not.toMatch(/@nostr-dev-kit\/ndk/);
    expect(source).not.toMatch(/publishDirect/);
    expect(source).not.toMatch(/\.publish\(/);
  });

  it('BlockContactButton.tsx never imports any Nostr-publish-capable module', () => {
    const source = readSource('src/components/contacts/BlockContactButton.tsx');
    expect(source).not.toMatch(/ndkClient/);
    expect(source).not.toMatch(/NDKEvent/);
    expect(source).not.toMatch(/@nostr-dev-kit\/ndk/);
    expect(source).not.toMatch(/publishDirect/);
    expect(source).not.toMatch(/\.publish\(/);
  });
});
