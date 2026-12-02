/**
 * AC-KEY-5 deletion clause: deleting a link removes the record locally FIRST (never waiting on a relay), then
 * publishes the link-key-signed NIP-09 request for the link's 10050 from the in-memory copy of the record.
 * Runs the REAL store over fake-indexeddb and the real signing; only the relay publish port is scripted.
 */
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyEvent } from 'nostr-tools/pure';
import type { NostrEvent } from '@941design/nostr-events/event';
import { deleteMakerLink } from '@/src/lib/marmot/linkAdmission/deleteMakerLink';
import { generateLinkKeyPair, type LinkKeyPublish } from '@/src/lib/marmot/linkAdmission/linkKey';
import * as store from '@/src/lib/marmot/inviteLinkStorage';

const NONCE = 'c'.repeat(32);
const RELAYS = ['wss://r1.example', 'wss://r2.example'];
const noSleep = { sleep: async () => undefined, retryDelayMs: 0 };

beforeEach(async () => { await store.clearAllInviteLinks(); });

async function seed(over: Partial<store.InviteLink> = {}) {
  const keyPair = generateLinkKeyPair();
  const link = store.buildNewInviteLink({
    nonce: NONCE, groupId: 'g1', createdAt: 1_700_000_000_000, ownerPubkey: 'ab'.repeat(32),
    privateKey: keyPair.privateKey, relays: RELAYS, ...over,
  });
  await store.saveInviteLink(link);
  return { keyPair, link };
}

function relay(ok = true) {
  const published: Array<{ relays: string[]; event: NostrEvent; recordPresent: boolean }> = [];
  const publish: LinkKeyPublish = async (relays, event) => {
    // Observed at publish time: the record is already gone, the key lives only in memory.
    published.push({ relays, event, recordPresent: (await store.getInviteLink(NONCE)) !== undefined });
    return Object.fromEntries(relays.map((r) => [r, { ok }]));
  };
  return { publish, published };
}

describe('deleteMakerLink', () => {
  it('removes the record first, then publishes a link-key-signed NIP-09 deletion of the link 10050 to the record relay set from the in-memory key', async () => {
    const { keyPair } = await seed();
    const r = relay();
    const result = await deleteMakerLink({ nonce: NONCE, load: store.getInviteLink, publish: r.publish, remove: store.deleteInviteLink, publishOptions: noSleep });

    expect(result).toEqual({ deletionPublished: true });
    expect(r.published).toHaveLength(1);
    const [{ relays, event, recordPresent }] = r.published;
    expect(recordPresent).toBe(false); // removal never waited for the publish
    expect(relays).toEqual(RELAYS);
    expect(event.kind).toBe(5);
    expect(event.pubkey).toBe(keyPair.publicKey);
    expect(event.tags).toContainEqual(['a', `10050:${keyPair.publicKey}:`]);
    expect(event.tags.some(([name]) => name === 'e')).toBe(false); // record without a known 10050 id
    expect(verifyEvent(event)).toBe(true);
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
  });

  it('adds an e tag for the 10050 when the record carries its id', async () => {
    const id = 'ef'.repeat(32);
    await seed({ relayListEventId: id });
    const r = relay();
    await deleteMakerLink({ nonce: NONCE, load: store.getInviteLink, publish: r.publish, remove: store.deleteInviteLink, publishOptions: noSleep });
    expect(r.published[0].event.tags).toContainEqual(['e', id]);
    expect(r.published[0].event.tags.some(([name]) => name === 'a')).toBe(true);
  });

  it('local removal does not depend on relay latency: a publish that never settles still leaves the record gone and onRemoved fired', async () => {
    await seed();
    let removedAt = -1;
    let publishStarted = false;
    const never: LinkKeyPublish = () => { publishStarted = true; return new Promise(() => undefined); };
    void deleteMakerLink({
      nonce: NONCE, load: store.getInviteLink, publish: never, remove: store.deleteInviteLink,
      onRemoved: () => { removedAt = publishStarted ? 1 : 0; },
    });
    await vi.waitFor(() => expect(publishStarted).toBe(true));
    expect(removedAt).toBe(0); // fired before the publish began
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
  });

  it('a throwing onRemoved is logged and does not stop the publish', async () => {
    await seed();
    const r = relay();
    const logError = vi.fn();
    const result = await deleteMakerLink({
      nonce: NONCE, load: store.getInviteLink, publish: r.publish, remove: store.deleteInviteLink, publishOptions: noSleep, logError,
      onRemoved: () => { throw new Error('ui gone'); },
    });
    expect(result.deletionPublished).toBe(true);
    expect(logError).toHaveBeenCalledWith(expect.any(String), 'Error');
  });

  it('a publish that no relay acks leaves the record gone, reports it, and logs the error name only', async () => {
    const { keyPair } = await seed();
    const r = relay(false);
    const logError = vi.fn();
    const result = await deleteMakerLink({ nonce: NONCE, load: store.getInviteLink, publish: r.publish, remove: store.deleteInviteLink, publishOptions: noSleep, logError });

    expect(result).toEqual({ deletionPublished: false });
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
    expect(logError).toHaveBeenCalledWith(expect.any(String), 'LinkKeyPublishError');
    expect(JSON.stringify(logError.mock.calls)).not.toContain(keyPair.privateKey);
  });

  it('a throwing publish port (no writable session) still deletes the record', async () => {
    await seed();
    const publish: LinkKeyPublish = async () => { throw new Error('no session'); };
    const result = await deleteMakerLink({ nonce: NONCE, load: store.getInviteLink, publish, remove: store.deleteInviteLink, publishOptions: noSleep, logError: () => undefined });
    expect(result.deletionPublished).toBe(false);
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
  });

  it('a legacy record without a key just deletes locally and publishes nothing', async () => {
    await seed({ privateKey: undefined, relays: undefined });
    const r = relay();
    const result = await deleteMakerLink({ nonce: NONCE, load: store.getInviteLink, publish: r.publish, remove: store.deleteInviteLink, publishOptions: noSleep });
    expect(result).toEqual({ deletionPublished: false });
    expect(r.published).toEqual([]);
    expect(await store.getInviteLink(NONCE)).toBeUndefined();
  });

  it('an unknown nonce publishes nothing and does not throw', async () => {
    const r = relay();
    await expect(deleteMakerLink({ nonce: 'missing', load: store.getInviteLink, publish: r.publish, remove: store.deleteInviteLink })).resolves.toEqual({ deletionPublished: false });
    expect(r.published).toEqual([]);
  });

  it('loads, then removes, then publishes: the key is signed from the in-memory record, never re-read after removal', async () => {
    await seed();
    const order: string[] = [];
    const r = relay();
    await deleteMakerLink({
      nonce: NONCE,
      load: async (n) => { order.push('load'); return store.getInviteLink(n); },
      publish: async (to, e) => { order.push('publish'); return r.publish(to, e); },
      remove: async (n) => { order.push('remove'); await store.deleteInviteLink(n); },
      publishOptions: noSleep,
    });
    expect(order).toEqual(['load', 'remove', 'publish']);
  });

  it('passes the record loaded before removal to onRemoved (S12/S4 link-deleted seam)', async () => {
    const { link } = await seed();
    const seen: Array<store.InviteLink | undefined> = [];
    await deleteMakerLink({
      nonce: NONCE, load: store.getInviteLink, publish: relay().publish, remove: store.deleteInviteLink, publishOptions: noSleep,
      onRemoved: (record) => { seen.push(record); },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ nonce: NONCE, groupId: 'g1' });
    expect(seen[0]).toEqual(link);

    const none: Array<store.InviteLink | undefined> = [];
    await deleteMakerLink({
      nonce: NONCE, load: store.getInviteLink, publish: relay().publish, remove: store.deleteInviteLink, publishOptions: noSleep,
      onRemoved: (record) => { none.push(record); },
    });
    expect(none).toEqual([undefined]);
  });
});

describe('the real manage UI deletes through the session action', () => {
  it('ManageInviteLinksModal calls removeInviteLink (the service runs deleteMakerLink) and keeps its double-click guards', () => {
    const source = readFileSync(resolve(__dirname, '../../../../src/components/groups/ManageInviteLinksModal.tsx'), 'utf8');
    expect(source).toMatch(/removeInviteLink\(\{\s*nonce,\s*onRemoved:\s*\(\) => dropRowLocally\(nonce\)\s*\}\)/);
    expect(source).toContain('useMarmot()');
    expect(source).not.toMatch(/\bdeleteInviteLink\(|\bdeleteMakerLink\(|publishLinkKeyEvent/);
    // The confirm button is disabled while the deletion runs, and a ref blocks a synchronous double click.
    expect(source).toMatch(/invite-link-delete-confirm-[\s\S]*?isDisabled=\{deletingNonces\.has\(link\.nonce\)\}|isDisabled=\{deletingNonces\.has\(link\.nonce\)\}[\s\S]*?invite-link-delete-confirm-/);
    expect(source).toMatch(/if \(deletingRef\.current\.has\(nonce\)\) return;/);
  });
});
