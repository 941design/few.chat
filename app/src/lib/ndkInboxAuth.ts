import { NDKEvent, type NDKRelay, type NDKSigner } from '@nostr-dev-kit/ndk';

type RelaySubscription = NDKRelay['connectivity']['openSubs'] extends Map<string, infer S> ? S : never;

interface Session {
  signer: NDKSigner;
  challenge?: string;
  generation: number;
  phase: 'idle' | 'signing' | 'waiting' | 'accepted' | 'failed';
  authId?: string;
  ackTimer?: ReturnType<typeof setTimeout>;
  failure?: Error;
  recipient?: string;
  pending: WeakSet<RelaySubscription>;
  retried: WeakSet<RelaySubscription>;
  attempts: WeakMap<RelaySubscription, number>;
}

function inboxFilters(sub: RelaySubscription) {
  return sub.executeFilters?.filter(f => f.kinds?.some((kind: number) => kind === 4 || kind === 1059 || kind === 21059) && f['#p']?.length) ?? [];
}

function isAccountRead(sub: RelaySubscription, pubkey?: string) {
  return !!pubkey && inboxFilters(sub).some(filter => filter['#p']!.includes(pubkey)
    || (filter.kinds?.includes(4) && filter.authors?.includes(pubkey)));
}

function pendingSubscriptions(relay: NDKRelay, state: Session) {
  return [...relay.connectivity.openSubs].filter(([, sub]) =>
    sub.items.size && state.pending.has(sub) && !state.retried.has(sub)
    && isAccountRead(sub, state.recipient));
}

function retryRequests(relay: NDKRelay, state: Session) {
  for (const [id, sub] of pendingSubscriptions(relay, state)) {
    state.retried.add(sub);
    void relay.connectivity.send(JSON.stringify(['REQ', id, ...sub.executeFilters!])).catch(error =>
      relay.emit('auth:failed', error instanceof Error ? error : new Error('Inbox request retry failed')));
  }
}

// NDK exposes auth:failed on the whole relay. Also notify precisely the
// logical reads that were waiting for this handshake, including grouped reads.
function reportAuthFailure(relay: NDKRelay, state: Session, error: Error) {
  state.failure = error;
  for (const [, sub] of pendingSubscriptions(relay, state)) {
    sub.onclosed?.('auth-failed: ' + error.message);
  }
  relay.emit('auth:failed', error);
}

/**
 * NDK 3.0.3 reports CLOSED to subscribers but does not retry their REQ after
 * an auth challenge. Observe the protocol on the relay's own connection so
 * that the signed AUTH and the resumed subscription share the same session.
 * Using NDK's netDebug frame observer preserves its event dispatch and grouping.
 * Its built-in sign-in policy emits authed early and retries unrelated requests.
 */
export function createInboxAuthHandler(currentSigner: () => NDKSigner | undefined, allowed: (url: string) => boolean) {
  const sessions = new WeakMap<NDKRelay, Session>();
  const challenges = new WeakMap<NDKRelay, string>();

  async function signChallenge(relay: NDKRelay, state: Session) {
    const { signer, challenge, generation } = state;
    const current = () => sessions.get(relay) === state && state.generation === generation
      && currentSigner() === signer && allowed(relay.url);
    state.phase = 'signing';
    try {
      const user = await signer.user();
      if (!current()) return;
      state.recipient = user.pubkey;
      const requests = pendingSubscriptions(relay, state);
      if (!requests.length) {
        state.phase = 'idle';
        return;
      }
      // Allow one rotation while a signer prompt is outstanding. Further
      // challenges cannot keep prompting on behalf of the same rejected REQ.
      if (requests.every(([, sub]) => (state.attempts.get(sub) ?? 0) >= 2)) {
        throw new Error('Relay repeatedly challenged the inbox request');
      }
      for (const [, sub] of requests) state.attempts.set(sub, (state.attempts.get(sub) ?? 0) + 1);
      const event = new NDKEvent();
      event.kind = 22242;
      event.tags = [['relay', relay.url], ['challenge', challenge!]];
      await event.sign(signer);
      if (!current()) return;
      if (!pendingSubscriptions(relay, state).length) {
        state.phase = 'idle';
        return;
      }
      state.authId = event.id;
      state.phase = 'waiting';
      // An open socket can lose the AUTH reply. Release the handshake before
      // the history deadline so a subsequent read may use the same challenge.
      state.ackTimer = setTimeout(() => {
        if (!current() || state.phase !== 'waiting' || state.authId !== event.id) return;
        state.generation++;
        state.authId = undefined;
        state.phase = 'failed';
        reportAuthFailure(relay, state, new Error('Timed out waiting for relay authentication'));
      }, 4_000);
      await relay.connectivity.send(JSON.stringify(['AUTH', event.rawEvent()]));
    } catch (error) {
      if (current()) {
        state.phase = 'failed';
        reportAuthFailure(relay, state, error instanceof Error ? error : new Error('Inbox authentication failed'));
      }
    }
  }

  return function observe(message: string, relay: NDKRelay, direction?: 'recv' | 'send') {
    if (!direction) {
      clearTimeout(sessions.get(relay)?.ackTimer);
      sessions.delete(relay);
      challenges.delete(relay);
      return;
    }
    // EVENT frames may contain large media payloads. Only parse control frames.
    if (direction !== 'recv' || typeof message !== 'string' || !/^\s*\[\s*"(AUTH|CLOSED|OK)"/.test(message)) return;
    if (!allowed(relay.url)) return;
    let frame: unknown[];
    try { frame = JSON.parse(message); } catch { return; }
    const [command, id, result] = frame;
    if (typeof id !== 'string') return;
    if (command === 'AUTH' && id) challenges.set(relay, id);
    const signer = currentSigner();
    if (!signer) return;
    let state = sessions.get(relay);
    if (!state || state.signer !== signer) {
      clearTimeout(state?.ackTimer);
      state = {
        signer, challenge: command === 'AUTH' ? undefined : challenges.get(relay), generation: 0,
        phase: 'idle', pending: new WeakSet(), retried: new WeakSet(), attempts: new WeakMap(),
      };
      sessions.set(relay, state);
    }
    if (command === 'AUTH') {
      if (!id || state.challenge === id) return;
      clearTimeout(state.ackTimer);
      state.challenge = id;
      state.failure = undefined;
      state.generation++;
      state.phase = 'idle';
      state.authId = undefined;
    } else if (command === 'CLOSED') {
      if (typeof result !== 'string' || !/^(?:error:\s*)?auth-required:/i.test(result)) return;
      const sub = relay.connectivity.openSubs.get(id);
      if (!sub?.items.size || !inboxFilters(sub).length || state.retried.has(sub)) return;
      if (state.phase === 'failed' && !state.pending.has(sub)) {
        // A fresh read (including the user's retry) may authenticate on this
        // connection even if an earlier read failed with the same challenge.
        state.phase = 'idle';
      }
      state.pending.add(sub);
      // A new logical reader can join the same grouped subscription after
      // the relay's refusal. Re-emit the session's diagnostic after NDK
      // dispatches this CLOSED so the generic challenge cannot replace it.
      const failure = state.failure;
      if (state.phase === 'failed' && failure && isAccountRead(sub, state.recipient)) {
        queueMicrotask(() => {
          if (sessions.get(relay) === state && state.failure === failure && sub.items.size)
            sub.onclosed?.('auth-failed: ' + failure.message);
        });
      }
    } else if (command === 'OK' && state.phase === 'waiting' && state.authId === id) {
      clearTimeout(state.ackTimer);
      state.phase = result === true ? 'accepted' : 'failed';
      state.authId = undefined;
      if (result === true) state.failure = undefined;
      else reportAuthFailure(relay, state, new Error(typeof frame[3] === 'string' ? frame[3] : 'Relay rejected inbox authentication'));
    } else return;

    if (state.phase === 'accepted') retryRequests(relay, state);
    if (state.phase === 'idle' && state.challenge && [...relay.connectivity.openSubs.values()].some(s => state.pending.has(s))) {
      void signChallenge(relay, state);
    }
  };
}
