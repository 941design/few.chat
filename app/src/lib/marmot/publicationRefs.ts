export const DECLINE_PUBLICATION_PREFIX = 'few:decline:';
const ORDINARY_PUBLICATION_PREFIX = 'few:send:';
const CANDIDATE_ID = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isDeclinePublicationRef(ref: string | undefined): boolean {
  return ref?.startsWith(DECLINE_PUBLICATION_PREFIX) === true;
}

export function declinePublicationCandidateId(ref: string): string | undefined {
  if (!ref.startsWith(DECLINE_PUBLICATION_PREFIX)) return undefined;
  const [candidateId, uuid, extra] = ref.slice(DECLINE_PUBLICATION_PREFIX.length).split(':');
  if (extra !== undefined || candidateId.length !== 64 || uuid?.length !== 36 ||
      !CANDIDATE_ID.test(candidateId) || !UUID.test(uuid)) return undefined;
  return candidateId;
}

export function newOrdinaryPublicationRef(): string {
  return ORDINARY_PUBLICATION_PREFIX + globalThis.crypto.randomUUID();
}

export function isOrdinaryPublicationRef(ref: string | undefined): boolean {
  return ref?.length === ORDINARY_PUBLICATION_PREFIX.length + 36 &&
    ref.startsWith(ORDINARY_PUBLICATION_PREFIX) &&
    UUID.test(ref.slice(ORDINARY_PUBLICATION_PREFIX.length));
}
