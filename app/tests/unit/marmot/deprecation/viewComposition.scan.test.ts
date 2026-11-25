// @vitest-environment node
/**
 * Residual source scan of the deprecated-group view wiring that has no extractable behaviour (no jsdom): the
 * composition root injects the sync deprecation view into the sender, unread and join-request paths and routes the
 * delete through the lease-gated session, and the page renders the read-only view in every availability state.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relative: string) => readFileSync(path.resolve(__dirname, '../../../../', relative), 'utf8');
const context = read('src/context/MarmotContext.tsx');
const page = read('pages/groups.tsx');
const detail = read('src/components/groups/DeprecatedGroupDetail.tsx');
const card = read('src/components/groups/GroupCard.tsx');
const chatBox = read('src/components/chat/ChatBox.tsx');
const i18n = read('src/lib/i18n.ts');

describe('composition root', () => {
  it('feeds the deprecated ids of every overlay read to the sync predicate', () => {
    expect(context).toContain('deprecatedIds.current = retireDeprecatedCounters(rows, deprecatedIds.current);');
    expect(context.match(/noteDeprecated\(/g)?.length ?? 0).toBe(2);
  });

  it('injects the predicate into the history (sender, unread) and the membership (join requests)', () => {
    expect(context).toMatch(/createGroupSessionHistory\(\{[\s\S]*?isGroupDeprecated,[\s\S]*?\}\);/);
    expect(context).toMatch(/createGroupSessionMembership\(\{[\s\S]*?isGroupDeprecated,[\s\S]*?\}\);/);
  });

  it('remembers the deprecated groups\' former members as known peers before the stranger sweeps run', () => {
    const remember = context.indexOf('...deprecatedGroupPeers(groups, active.pubkey)');
    expect(remember).toBeGreaterThan(0);
    expect(remember).toBeLessThan(context.indexOf('purgeStrangerDmCounters(whitelist)'));
  });

  it('disposes the session through disposeSessionParts, membership included, so a failed drain cannot leave it live', () => {
    const dispose = context.slice(context.indexOf('await disposeSessionParts('));
    expect(dispose.slice(0, 400)).toMatch(/disposeSessionParts\(drainExpiry, \[[\s\S]*?session\.membership\.dispose\(\)[\s\S]*?\]\)/);
  });

  it('reads one account rule for the overlay and the exposed account', () => {
    expect(context).toContain('accountOwnerOf({ session: source?.handle.pubkey, resolved: resolvedPubkey, listOwner })');
    expect(context).toMatch(/const accountPubkey = accountOwnerOf\(\{\s+session: session\?\.handle\.pubkey, resolved: resolvedAccountState,/);
  });

  it('routes the delete through the session membership, which asserts the lease', () => {
    expect(context).toContain('active.membership.deleteDeprecated(groupId)');
    expect(context).toMatch(/const active = liveSession\(\);\s+if \(!active\) return 'failed';/);
  });
});

describe('page and components', () => {
  it('renders the deprecated detail before any availability state and offers delete by lease only', () => {
    const detailAt = page.indexOf('<DeprecatedGroupDetail group={group} view={deprecatedView} />');
    expect(detailAt).toBeGreaterThan(0);
    expect(detailAt).toBeLessThan(page.indexOf('if (waitingForLease) {'));
    expect(page).toContain('deprecatedGroupView(group, accountPubkey, ready, {');
    expect(detail).toContain('{view.deleteOffered && <DeleteDeprecatedGroupButton groupId={group.id} />}');
  });

  it('lists deprecated groups on their own while no client runs (unsupported, loading)', () => {
    expect(page).toContain('ready || waitingForLease ? [] : groups.filter((group) => isDeprecated(group))');
    expect(page).toContain('listedWithoutClient.map((group) => (');
  });

  it('shows the read-only chat and poll history without composer, reactions or poll controls', () => {
    expect(detail).toContain('<GroupChat threadId={group.id} pubkey={accountPubkey ?? \'\'} profileMap={profileMap} readOnly />');
    expect(detail).toContain('<PollPanel pubkey={accountPubkey ?? \'\'} profileMap={profileMap} readOnly />');
    expect(detail).not.toMatch(/CreatePollModal|InviteMemberModal|LeaveGroupButton|MemberList/);
    expect(chatBox).toContain('{!readOnly && <Box');
    // Existing reaction badges stay visible read-only: only the toggle depends on onReact.
    expect(chatBox).toContain('{aggregates.length > 0 && (readOnly ? canReactToMessage(msg) : reactable) && (');
    const chat = read('src/components/groups/GroupChat.tsx');
    expect(chat).toContain('onReact={readOnly ? undefined : handleReact}');
    expect(chat).toContain('allowMessageActions={!readOnly}');
    expect(chat).toContain('retryMessage={readOnly ? undefined : retryMessage}');
  });

  it('marks the list card unavailable and gives it no unread badge', () => {
    expect(card).toContain('const unreadCount = deprecated ? 0 : groupCardTotal(slices, group.id);');
    expect(card).toContain('copy.groups.deprecatedBadge');
  });

  it('translates the notice, badge and delete in en and de', () => {
    for (const key of ['deprecatedBadge', 'deprecatedNotice', 'deprecatedNoticeRecreatable', 'deprecatedDelete', 'deprecatedDeleteBody', 'deprecatedDeleteConfirm', 'deprecatedDeleteFailed']) {
      expect(i18n.match(new RegExp(`\\b${key}:`, 'g'))?.length, key).toBe(3); // Copy type + en + de
    }
  });

  it('styles the delete as a danger outline', () => {
    expect(read('src/components/groups/DeleteDeprecatedGroupButton.tsx')).toMatch(/colorScheme="danger" variant="outline"[^>]*data-testid="delete-deprecated-group-btn"/);
  });
});
