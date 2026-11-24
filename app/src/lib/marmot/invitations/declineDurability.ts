import type { DeclineMarkerStore, InviteOperationStore } from '../pendingDirectInviteStorage';
import type { InviteGroup, KeyPackageInviter } from './invite';

const requireFn = (value: unknown, name: string, who: string): void => {
  if (typeof value !== 'function') throw new TypeError(`${who}: required dependency "${name}" is missing`);
};

function reporter(onError: ((e: unknown) => void) | undefined) {
  const sink = onError ?? ((e: unknown) => console.error('[marmot/invitations] decline durability', e));
  return (e: unknown) => {
    try {
      sink(e);
    } catch {
      /* a failing error sink must not surface either */
    }
  };
}

interface MarkerRecordingInviterDeps {
  inviter: Pick<KeyPackageInviter, 'inviteByPubkey'>;
  store: Pick<DeclineMarkerStore, 'record'> & Partial<Pick<DeclineMarkerStore, 'get'> & InviteOperationStore>;
  /**
   * Schedules reconciliation after recording an invite with a delivery identity or prediction.
   */
  onRecordedDeclined: (groupId: string, pubkey: string, inviteeRef: string) => void;
  onError?: (error: unknown) => void;
  /** Clock (epoch ms; default `Date.now`): `invitedAt` is read from it before the invite runs. */
  now?: () => number;
}

/**
 * Reserve the operation before the SDK call so recorded deliveries can restore the marker
 * if the reply is lost. The legacy store can still record a returned Welcome.
 */
export function createMarkerRecordingInviter(deps: MarkerRecordingInviterDeps): Pick<KeyPackageInviter, 'inviteByPubkey'> {
  const who = 'createMarkerRecordingInviter';
  if (!deps || typeof deps !== 'object') throw new TypeError(`${who}: dependencies are required`);
  requireFn(deps.inviter?.inviteByPubkey, 'inviter.inviteByPubkey', who);
  requireFn(deps.store?.record, 'store.record', who);
  requireFn(deps.onRecordedDeclined, 'onRecordedDeclined', who);
  if (deps.now !== undefined) requireFn(deps.now, 'now', who);
  const { inviter, store } = deps;
  const clock = deps.now ?? Date.now;
  const report = reporter(deps.onError);
  return {
    async inviteByPubkey(group: InviteGroup, pubkey: string, opts) {
      const invitedAt = clock();
      // Bind the Add's roster evidence to the removing marker that predates it.
      // The marker is compared again inside the replacement transaction.
      let previous: Awaited<ReturnType<DeclineMarkerStore['get']>>;
      try {
        previous = await store.get?.(group.id, pubkey);
      } catch (error) {
        report(error);
      }
      let operationRef: string | undefined;
      const prepare = store.prepareInviteOperation;
      const discard = async (ref: string) => {
        try {
          await store.discardInviteOperation?.(group.id, pubkey, ref);
        } catch (error) {
          report(error);
        }
      };
      const result = await inviter.inviteByPubkey(group, pubkey, prepare ? {
        ...opts,
        discardInvite: discard,
        prepareInvite: async (leafKey) => {
          const ref = crypto.randomUUID();
          await prepare(group.id, pubkey, { operationRef: ref, invitedAt: clock(), viaJoinRequest: opts?.viaJoinRequest, leafKey });
          operationRef = ref;
          return ref;
        },
      } : opts);
      if (operationRef) {
        try {
          if ('outcome' in result) {
            await store.recordInviteOperationOutcome?.(group.id, pubkey, operationRef, result.outcome);
          } else {
            await discard(operationRef);
          }
        } catch (error) {
          report(error);
        }
        if ('outcome' in result) {
          try { deps.onRecordedDeclined(group.id, pubkey.toLowerCase(), result.outcome.inviteeRef); }
          catch (error) { report(error); }
        }
        return result;
      }
      if ('outcome' in result) {
        try {
          const { inviteeRef, candidateId, expectedCandidateId } = result.outcome;
          const removingBeforeInvite = result.inviteeAbsentBeforeAdd === true && previous?.phase === 'removing' ? previous : undefined;
          const marker = await store.record(group.id, pubkey, inviteeRef, result.invitedLeafKey, invitedAt, opts?.viaJoinRequest,
            { removingBeforeInvite, candidateId, expectedCandidateId, adoptLegacyOrphans: false });
          if (candidateId || expectedCandidateId || marker?.declined) {
            deps.onRecordedDeclined(group.id, pubkey.toLowerCase(), inviteeRef);
          }
        } catch (error) {
          report(error);
        }
      }
      return result;
    },
  };
}
