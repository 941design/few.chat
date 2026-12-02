// @vitest-environment node
/**
 * AC-KEY-3 (end to end through the requester-side parse surface): a link URL carrying key= survives
 * scan (resolveScanDestination) -> banner/landing (resolveInviteLinkKey, computeGroupsPathAfterJoinSend) ->
 * send (createJoinRequestSender). A malformed key= never rejects the invite; it degrades to admin=.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { npubEncode } from 'nostr-tools/nip19';
import { resolveScanDestination } from '@/src/lib/qr';
import { computeGroupsPathAfterJoinSend, resolveInviteLinkKey } from '@/src/lib/inviteBannerState';
import { buildInviteUrl, generateNonce } from '@/src/lib/marmot/inviteLinkGeneration';
import { generateLinkKeyPair } from '@/src/lib/marmot/linkAdmission/linkKey';
import { createJoinRequestSender } from '@/src/lib/marmot/joinRequestSender';
import { pubkeyToNpub } from '@/src/lib/nostrKeys';
import type { OutboundJoinRequestRecord } from '@/src/lib/marmot/outboundJoinRequests';

const ADMIN_HEX = 'cd'.repeat(32);
const ADMIN_NPUB = pubkeyToNpub(ADMIN_HEX);
const OWN = 'ab'.repeat(32);

function inviteUrl(linkKeyNpub?: string) {
  return buildInviteUrl({ nonce: generateNonce(), adminNpub: ADMIN_NPUB, groupName: 'Club', linkKeyNpub });
}

/**
 * Runs the real requester chain for one scanned URL: resolveScanDestination (scan) -> resolveInviteLinkKey (the
 * banner/landing read of the `key` query value) -> createJoinRequestSender (send). Only the URL parse between the
 * first two is test-side; the page-to-component hand-off is pinned by the source scan below.
 */
async function scanToSend(scanned: string) {
  const destination = resolveScanDestination(scanned);
  if (!destination) return { destination, to: undefined, saved: [] as OutboundJoinRequestRecord[] };
  const query = new URL(destination, 'https://few.chat').searchParams;
  const sent: string[] = [];
  const saved: OutboundJoinRequestRecord[] = [];
  const sender = createJoinRequestSender({
    inbox: { sendInboxRumor: async ({ to }) => { sent.push(to); return { status: 'delivered' } as never; } },
    ownPubkey: OWN, now: () => 1_700_000_000_000, saveOutbound: async (r) => void saved.push(r),
  });
  await sender.send({
    adminPubkeyHex: ADMIN_HEX, nonce: query.get('join')!, groupName: query.get('name')!,
    linkKey: resolveInviteLinkKey(query.get('key') ?? undefined),
  });
  return { destination, to: sent[0], saved };
}

describe('key= is preserved from scan to send', () => {
  it('buildInviteUrl puts key=<npub> beside join, admin and name', () => {
    const pair = generateLinkKeyPair();
    const q = new URL(inviteUrl(pair.npub)).searchParams;
    expect([...q.keys()].sort()).toEqual(['admin', 'join', 'key', 'name']);
    expect(q.get('key')).toBe(pair.npub);
  });

  it('scan -> destination keeps key= -> the request is sent to the link key and the record stores it', async () => {
    const pair = generateLinkKeyPair();
    const { destination, to, saved } = await scanToSend(inviteUrl(pair.npub));
    expect(new URL(destination!, 'https://few.chat').searchParams.get('key')).toBe(pair.npub);
    expect(to).toBe(pair.publicKey);
    expect(to).not.toBe(ADMIN_HEX);
    expect(saved[0]).toMatchObject({ adminPubkeyHex: ADMIN_HEX, linkPubkey: pair.publicKey });
  });

  it('old-format link (no key=): destination has no key and the request goes to admin=', async () => {
    const { destination, to, saved } = await scanToSend(inviteUrl());
    expect(new URL(destination!, 'https://few.chat').searchParams.has('key')).toBe(false);
    expect(to).toBe(ADMIN_HEX);
    expect(saved[0]).not.toHaveProperty('linkPubkey');
  });

  it.each([
    ['hex', 'ab'.repeat(32)],
    ['garbage', 'npub1garbage'],
    ['off-curve npub', npubEncode('00'.repeat(31) + '05')],
  ])('malformed key= (%s): the scan still resolves, key= is dropped and the request goes to admin=', async (_l, bad) => {
    const url = new URL(inviteUrl());
    url.searchParams.set('key', bad);
    const { destination, to } = await scanToSend(url.toString());
    expect(destination).not.toBeNull();
    expect(new URL(destination!, 'https://few.chat').searchParams.has('key')).toBe(false);
    expect(to).toBe(ADMIN_HEX);
  });
});

describe('resolveInviteLinkKey (banner / landing read of the router query)', () => {
  const pair = generateLinkKeyPair();
  it('returns a valid npub unchanged', () => expect(resolveInviteLinkKey(pair.npub)).toBe(pair.npub));
  it.each([undefined, '', 'npub1garbage', 'ab'.repeat(32)])('returns undefined for %s', (v) => {
    expect(resolveInviteLinkKey(v)).toBeUndefined();
  });
  it('returns undefined for a repeated parameter (Next gives an array), so the request falls back to admin=', () => {
    expect(resolveInviteLinkKey([pair.npub, pair.npub])).toBeUndefined();
  });
});

describe('computeGroupsPathAfterJoinSend strips the consumed invite including key=', () => {
  it('removes join, admin, name and key, keeping unrelated params', () => {
    const pair = generateLinkKeyPair();
    expect(computeGroupsPathAfterJoinSend(`/groups?join=abc&admin=npub1x&name=G&key=${pair.npub}&foo=bar`)).toBe('/groups?foo=bar');
    expect(computeGroupsPathAfterJoinSend(`/groups/?join=abc&admin=npub1x&name=G&key=${pair.npub}`)).toBe('/groups/');
  });
});

/**
 * VQ-S1-010 / AC-KEY-3: the hops page -> component -> sendJoinRequest. No DOM here, so these are position-aware
 * scans: each asserts the key is passed at the call/JSX site itself (inside the right tag or call body), not
 * merely that the identifier appears somewhere in the file. Removing any one hop silently degrades to admin=.
 */
describe('key= reaches sendJoinRequest through every component hop (source scan)', () => {
  const read = (rel: string) => readFileSync(resolve(__dirname, '../../..', rel), 'utf8');
  const page = read('pages/groups.tsx');
  const card = read('src/components/groups/JoinRequestCard.tsx');
  const banner = read('src/components/groups/InviteAwaitingBanner.tsx');
  const sendBody = (source: string) => /await sendJoinRequest\(\{([^}]*)\}\)/.exec(source)?.[1] ?? '';

  it('the page resolves router.query.key through resolveInviteLinkKey', () => {
    expect(page).toMatch(/const joinLinkKeyQuery = router\.query\.key;/);
    expect(page).toMatch(/const joinLinkKey = useMemo\(\(\) => resolveInviteLinkKey\(joinLinkKeyQuery\), \[joinLinkKeyQuery\]\);/);
  });

  it('the page passes linkKey={joinLinkKey} inside the <JoinRequestCard> tag', () => {
    const tag = /<JoinRequestCard\b[\s\S]*?\n\s*(?:startupAlert|\/>)/.exec(page)?.[0] ?? '';
    expect(tag).toMatch(/\blinkKey=\{joinLinkKey\}/);
  });

  it('the page passes linkKey={joinLinkKey} inside the <InviteAwaitingBanner> tag', () => {
    const tag = /<InviteAwaitingBanner\b[^>]*\/>/.exec(page)?.[0] ?? '';
    expect(tag).toMatch(/\blinkKey=\{joinLinkKey\}/);
  });

  it.each([['JoinRequestCard', card, /function JoinRequestCard\(\{[^}]*\blinkKey\b[^}]*\}/], ['InviteAwaitingBanner', banner, /function InviteAwaitingBanner\(\{[^}]*\blinkKey\b[^}]*\}/]])(
    '%s takes linkKey as a prop and forwards it in the sendJoinRequest call',
    (_name, source, signature) => {
      expect(source).toMatch(signature);
      const body = sendBody(source);
      expect(body).toMatch(/\badminPubkeyHex\b/); // the scan found the real call body
      expect(body).toMatch(/\blinkKey\b/);
    },
  );
});
