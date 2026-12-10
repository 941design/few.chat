import { acceptErrorKind } from '@/src/lib/marmot/inviteAcceptError';
import React, { useState } from 'react';
import {
  Text,
  Button,
  Alert,
  AlertDescription,
} from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import { useNostrIdentity } from '@/src/context/NostrIdentityContext';
import { resolveInviterLabel } from '@/src/lib/pubkeyDisplay';
import ThumbnailCard from '@/src/components/ThumbnailCard';
import GroupThumbnail from '@/src/components/groups/GroupThumbnail';
import type { InvitationView } from '@/src/context/MarmotContext';
import type { InvitationCardViewModel } from '@/src/lib/marmot/invitations';

/**
 * Pure selection of the display name for an invitation card: the decoded
 * group name when present and non-empty, otherwise the fallback copy. Both
 * the "still pending" (groupData === null) and "resolved but undecodable"
 * (groupData.name === '') cases resolve to the same fallback — a blank name
 * must never render (AC-DATA-2).
 */
export function selectInvitationDisplayName(
  groupData: { name: string } | null,
  fallback: string,
): string {
  return groupData?.name ? groupData.name : fallback;
}

/**
 * The view model that may be used for `invitationId`: the supplied one only when it was built for THIS invitation
 * (a model of another invitation, e.g. a stale or mismatched list index, is ignored).
 */
export function selectCardViewModel(
  invitationId: string,
  viewModel: InvitationCardViewModel | undefined,
): InvitationCardViewModel | undefined {
  return viewModel && viewModel.invitationId === invitationId ? viewModel : undefined;
}

type InvitationCardProps = {
  invitation: InvitationView;
  viewModel?: InvitationCardViewModel;
};

export default function InvitationCard({ invitation, viewModel }: InvitationCardProps) {
  const copy = useCopy();
  const { acceptPendingInvitation, declinePendingInvitation } = useMarmot();
  const { pubkeyHex } = useNostrIdentity();
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const model = selectCardViewModel(invitation.id, viewModel);
  const displayName = model?.displayName ?? invitation.displayName ?? copy.groups.pendingInvitations.unknownGroupFallback;
  const inviterLabel = resolveInviterLabel(invitation.sponsorAccount, pubkeyHex);

  async function handleAccept() {
    setAccepting(true);
    setError(undefined);
    try {
      await acceptPendingInvitation(invitation.id);
    } catch (err) {
      setError(acceptErrorKind(err));
    } finally {
      setAccepting(false);
    }
  }

  function handleDecline() {
    void declinePendingInvitation(invitation.id).catch((err) => setError(acceptErrorKind(err)));
  }

  return (
    <ThumbnailCard
      thumbnail={<GroupThumbnail />}
      title={displayName}
      href={`/groups?invite=${invitation.id}`}
      cardTestId={`invitation-card-${invitation.id}`}
      // Older invitation flows wait on this hook before clicking the card.
      headingTestId={`pending-invitation-row-${invitation.id}`}
      subline={<Text overflowWrap="anywhere">{copy.groups.pendingInvitations.invitedBy(inviterLabel)}</Text>}
      stackActions
      actions={(
        <>
          <Button
            size="sm"
            variant="ghost"
            onClick={handleDecline}
            isDisabled={accepting}
            data-testid={`decline-invitation-${invitation.id}`}
          >
            {copy.groups.pendingInvitations.declineBtn}
          </Button>
          <Button
            size="sm"
            colorScheme="success"
            onClick={() => void handleAccept()}
            isLoading={accepting}
            data-testid={`accept-invitation-${invitation.id}`}
          >
            {copy.groups.pendingInvitations.acceptBtn}
          </Button>
        </>
      )}
      footer={error ? (
        <Alert status="error" mt={1} borderRadius="md" py={1} px={3}>
          <AlertDescription fontSize="xs">
            {error === 'retry'
              ? copy.groups.pendingInvitations.acceptRetryError
              : copy.groups.pendingInvitations.acceptError}
          </AlertDescription>
        </Alert>
      ) : undefined}
    />
  );
}
