import type { DeclineCandidate, MarmotGroup, PublicationOutcome } from '@941design/marmot';
import type { AdmissionDeclineReceiptStore, NoticePublication } from '../pendingDirectInviteStorage';
import { DECLINE_PUBLICATION_PREFIX } from '../publicationRefs';
import type { GroupRumorSender } from '../send';

function prepareNotice(candidateId: string, previous?: NoticePublication): NoticePublication {
  return {
    operationRef: `${DECLINE_PUBLICATION_PREFIX}${candidateId}:${crypto.randomUUID()}`,
    createdAt: Math.max(Math.floor(Date.now() / 1_000), (previous?.createdAt ?? -1) + 1),
  };
}

export function createDeclinePublication(sender: Pick<GroupRumorSender, 'sendGroupRumor'>, store: AdmissionDeclineReceiptStore) {
  const matches = (outcome: PublicationOutcome, notice: NoticePublication) => outcome.operationRef === notice.operationRef;
  const save = (candidate: DeclineCandidate, notice: NoticePublication) =>
    store.recordNoticePublication(candidate.groupId, candidate.candidateId, notice);

  return {
    async publish(group: MarmotGroup, candidate: DeclineCandidate, cleanupDigest: string, assertActive: () => void): Promise<boolean> {
      const { groupId, candidateId, recipient, cleanupRef } = candidate;
      let notice = await store.getNoticePublication(groupId, candidateId);
      assertActive();
      if (!notice && await store.getAnnouncementDigest(groupId, candidateId) === cleanupDigest) return true;

      if (notice) {
        const existing = notice;
        const pending = await group.pendingIntents();
        assertActive();
        const inFlight = pending.find((intent) => intent.operationRef === existing.operationRef);
        if (inFlight) {
          if (inFlight.hold?.reason === 'cleanup-unproven') await group.reconsiderPublication();
          return false;
        }

        const prefix = `${DECLINE_PUBLICATION_PREFIX}${candidateId}:`;
        const allOutcomes = await group.publicationOutcomes();
        assertActive();
        const obsolete = allOutcomes.filter((outcome) => outcome.operationRef?.startsWith(prefix) && !matches(outcome, existing));
        if (obsolete.length) await group.acknowledgePublicationOutcomes(obsolete.map((outcome) => outcome.intentId));
        const outcomes = allOutcomes.filter((outcome) => matches(outcome, existing));
        const outcome = outcomes.find((item) => item.outcome === 'confirmed' && item.eventId) ?? outcomes.at(-1);
        if (outcome?.outcome === 'confirmed' && outcome.eventId && notice.eventId !== outcome.eventId) {
          notice = { ...notice, eventId: outcome.eventId };
          assertActive();
          await save(candidate, notice);
        }
        if (notice.eventId) {
          const history = await group.ownMessageStatus(notice.eventId);
          assertActive();
          if (history.lastKnown) return false;
          // Unknown includes carriers outside retention. A durable confirmation
          // is discarded only with positive evidence of withdrawal.
          if (history.status !== 'withdrawn' || history.operationRef !== notice.operationRef) {
            if (outcomes.length) await group.acknowledgePublicationOutcomes(outcomes.map((item) => item.intentId));
            return true;
          }
        }
        if (outcome || notice.eventId) {
          // Persist the next generation before acknowledging evidence for this
          // one. An interrupted handoff can be recovered by the same reference.
          notice = prepareNotice(candidateId, notice);
          assertActive();
          await save(candidate, notice);
          assertActive();
          if (outcomes.length) await group.acknowledgePublicationOutcomes(outcomes.map((item) => item.intentId));
        }
      } else {
        notice = prepareNotice(candidateId);
        assertActive();
        await save(candidate, notice);
      }

      const content = JSON.stringify({ type: 'invite_lifecycle', event: 'declined', pubkey: recipient, id: `${groupId}:${candidateId}` });
      assertActive();
      try {
        await sender.sendGroupRumor(group, 9, content, [], {
          createdAt: notice.createdAt,
          publication: { operationRef: notice.operationRef, requiresCleanup: cleanupRef },
        });
      } catch (error) {
        const failure = error as { code?: string; details?: { reason?: string } } | undefined;
        if (failure?.code !== 'publish-failed' || failure.details?.reason !== 'publication-held') throw error;
      }
      return false;
    },
    async stop(candidate: DeclineCandidate, getGroup: () => Promise<MarmotGroup | undefined>, assertActive: () => void): Promise<void> {
      const notice = await store.getNoticePublication(candidate.groupId, candidate.candidateId);
      if (!notice) return;
      assertActive();
      const group = await getGroup();
      if (!group) return;
      for (const intent of await group.pendingIntents()) {
        assertActive();
        if (intent.operationRef === notice.operationRef) await group.revokeIntent(intent.intentId, 'decline cleanup ended');
      }
      const outcomes = (await group.publicationOutcomes()).filter((outcome) => matches(outcome, notice));
      assertActive();
      const confirmed = outcomes.find((outcome) => outcome.outcome === 'confirmed' && outcome.eventId);
      if (confirmed?.eventId && notice.eventId !== confirmed.eventId) {
        await save(candidate, { ...notice, eventId: confirmed.eventId });
        assertActive();
      }
      if (outcomes.length) await group.acknowledgePublicationOutcomes(outcomes.map((outcome) => outcome.intentId));
    },
  };
}
