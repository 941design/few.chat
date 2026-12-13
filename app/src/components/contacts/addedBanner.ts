/**
 * Pure decision logic for the contact-added / pairing-in-flight banner on the
 * contact detail view (`?added=1`, `?pairing=sent|pending`).
 */

export interface PeerReplyState {
  /** Peer message ids present at the first loaded render; null until the thread has loaded. */
  baseline: ReadonlySet<string> | null;
  /** True once a dismissal was actually performed (see markPeerReplyDismissed). */
  fired: boolean;
}

export const INITIAL_PEER_REPLY_STATE: PeerReplyState = { baseline: null, fired: false };

/**
 * A "genuine reply" is a peer message that was not already present when the thread
 * finished loading with the banner showing. Comparing ids against that snapshot (instead
 * of createdAt against the add time) avoids trusting peer-supplied clocks: gift wraps are
 * backdated and a peer's rumor timestamp is under the peer's control.
 */
export function evaluatePeerReply(
  state: PeerReplyState,
  input: { loading: boolean; peerMessageIds: readonly string[] },
): { state: PeerReplyState; dismiss: boolean } {
  if (state.fired || input.loading) return { state, dismiss: false };
  if (state.baseline === null) {
    return { state: { ...state, baseline: new Set(input.peerMessageIds) }, dismiss: false };
  }
  const baseline = state.baseline;
  if (input.peerMessageIds.some((id) => !baseline.has(id))) {
    // Not latched here: the caller latches only when the dismissal was really
    // performed, so a bailed attempt (navigation in flight) is retried on the next run.
    return { state, dismiss: true };
  }
  return { state, dismiss: false };
}

/** Latch the once-only dismissal after the caller confirms it was performed. */
export function markPeerReplyDismissed(state: PeerReplyState): PeerReplyState {
  return { ...state, fired: true };
}

/**
 * Per-thread bookkeeping for the reply state. On a thread change the state is reset and
 * the caller must SKIP evaluation in that render: `loading` is still false from the
 * previous thread there, so a baseline captured now would be empty and the new thread's
 * seeded rows would count as a reply.
 */
export function peerReplyEntryForThread(
  entry: { threadId: string; state: PeerReplyState },
  threadId: string,
): { entry: { threadId: string; state: PeerReplyState }; reset: boolean } {
  if (entry.threadId === threadId) return { entry, reset: false };
  return { entry: { threadId, state: INITIAL_PEER_REPLY_STATE }, reset: true };
}

export type NavigationEvent = 'start' | 'complete' | 'error';

/** Next value of the "route change in flight" flag driven by Router.events. */
export function navigationInFlightAfter(current: boolean, event: NavigationEvent): boolean {
  return event === 'start' ? true : event === 'complete' || event === 'error' ? false : current;
}

/**
 * Route query for dropping the banner params, or null when there is nothing to do:
 * a navigation is in flight (router.replace would cancel it and pull the user back;
 * Router.query only updates once a navigation completes, so it cannot reveal this),
 * the router is on another contact's view, or the params are already gone.
 */
export function clearedBannerRoute(
  query: Record<string, string | string[] | undefined>,
  contactPubkeyHex: string,
  navigationInFlight: boolean,
): Record<string, string | string[] | undefined> | null {
  if (navigationInFlight) return null;
  if (query.id !== contactPubkeyHex) return null;
  if (query.added === undefined && query.pairing === undefined) return null;
  const next = { ...query };
  delete next.added;
  delete next.pairing;
  return next;
}
