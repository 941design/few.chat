/**
 * Bug: contact-added-banner-premature-dismiss. The banner must be dismissed only by a
 * genuine reply (a peer message that was NOT already present when the thread finished
 * loading with the banner showing), and the dismissal route must never pull a user back
 * to a contact view they have already left.
 */
import { describe, expect, it } from 'vitest';
import {
  INITIAL_PEER_REPLY_STATE,
  clearedBannerRoute,
  evaluatePeerReply,
  markPeerReplyDismissed,
  navigationInFlightAfter,
  peerReplyEntryForThread,
  type PeerReplyState,
} from '../../src/components/contacts/addedBanner';

/** Mirrors the effect's wiring; `performed` = what onPeerMessageVisible returns. */
function run(steps: Array<{ loading: boolean; ids: string[] }>, performed: (i: number) => boolean = () => true) {
  let state: PeerReplyState = INITIAL_PEER_REPLY_STATE;
  const dismissals: boolean[] = [];
  steps.forEach((s, i) => {
    const r = evaluatePeerReply(state, { loading: s.loading, peerMessageIds: s.ids });
    state = r.state;
    if (r.dismiss && performed(i)) state = markPeerReplyDismissed(state);
    dismissals.push(r.dismiss);
  });
  return dismissals;
}

describe('evaluatePeerReply', () => {
  it('does not dismiss for peer messages stored before the contact was added', () => {
    expect(run([
      { loading: true, ids: [] },
      { loading: false, ids: ['old1', 'old2'] },
      { loading: false, ids: ['old1', 'old2'] },
    ])).toEqual([false, false, false]);
  });

  it('does not dismiss for peer messages that arrive while the thread is still loading', () => {
    expect(run([
      { loading: true, ids: ['old1'] },
      { loading: true, ids: ['old1', 'old2'] },
      { loading: false, ids: ['old1', 'old2'] },
    ])).toEqual([false, false, false]);
  });

  it('dismisses on a peer message that appears after the loaded baseline', () => {
    expect(run([
      { loading: false, ids: ['old1'] },
      { loading: false, ids: ['old1', 'new1'] },
    ])).toEqual([false, true]);
  });

  it('dismisses on a first reply in an empty thread', () => {
    expect(run([
      { loading: false, ids: [] },
      { loading: false, ids: ['new1'] },
    ])).toEqual([false, true]);
  });

  it('fires at most once once performed', () => {
    expect(run([
      { loading: false, ids: [] },
      { loading: false, ids: ['a'] },
      { loading: false, ids: ['a', 'b'] },
    ])).toEqual([false, true, false]);
  });
});

describe('bailed dismissal', () => {
  it('is retried on the next run instead of being consumed', () => {
    const steps = [
      { loading: false, ids: [] as string[] },
      { loading: false, ids: ['a'] },
      { loading: false, ids: ['a'] },
      { loading: false, ids: ['a'] },
    ];
    expect(run(steps, (i) => i >= 2)).toEqual([false, true, true, false]);
  });
});

describe('peerReplyEntryForThread', () => {
  it('keeps the entry for the same thread', () => {
    const entry = { threadId: 't1', state: INITIAL_PEER_REPLY_STATE };
    expect(peerReplyEntryForThread(entry, 't1')).toEqual({ entry, reset: false });
  });

  it('resets and flags the render for skipping on a thread change', () => {
    const entry = { threadId: 't1', state: { baseline: new Set(['x']), fired: true } };
    const r = peerReplyEntryForThread(entry, 't2');
    expect(r.reset).toBe(true);
    expect(r.entry).toEqual({ threadId: 't2', state: INITIAL_PEER_REPLY_STATE });
  });

  it('a new thread seeded while loading is stale does not count as a reply', () => {
    // Render after the switch: reset => evaluation skipped; then loading=true; then loaded.
    let entry = { threadId: 't1', state: INITIAL_PEER_REPLY_STATE };
    const r = peerReplyEntryForThread(entry, 't2');
    entry = r.entry; // evaluation skipped for this render
    for (const step of [{ loading: true, ids: ['seeded'] }, { loading: false, ids: ['seeded'] }]) {
      const e = evaluatePeerReply(entry.state, { loading: step.loading, peerMessageIds: step.ids });
      entry.state = e.state;
      expect(e.dismiss).toBe(false);
    }
  });
});

describe('navigationInFlightAfter', () => {
  it('is true from start until complete or error', () => {
    expect(navigationInFlightAfter(false, 'start')).toBe(true);
    expect(navigationInFlightAfter(true, 'complete')).toBe(false);
    expect(navigationInFlightAfter(true, 'error')).toBe(false);
  });
});

describe('clearedBannerRoute', () => {
  it('strips the banner params and keeps the rest', () => {
    expect(clearedBannerRoute({ id: 'peer', added: '1', pairing: 'sent' }, 'peer', false))
      .toEqual({ id: 'peer' });
  });

  it('returns null when the router is no longer on that contact view', () => {
    expect(clearedBannerRoute({ id: 'other', added: '1' }, 'peer', false)).toBeNull();
    expect(clearedBannerRoute({}, 'peer', false)).toBeNull();
  });

  it('returns null when the banner params are already gone', () => {
    expect(clearedBannerRoute({ id: 'peer' }, 'peer', false)).toBeNull();
  });

  it('returns null while a navigation is in flight (Router.query is still the old route)', () => {
    expect(clearedBannerRoute({ id: 'peer', added: '1' }, 'peer', true)).toBeNull();
  });
});
