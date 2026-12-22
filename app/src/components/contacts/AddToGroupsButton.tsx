import React, { useEffect, useState } from 'react';
import { Button, HStack, Text, useDisclosure } from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';
import { useMarmot } from '@/src/context/MarmotContext';
import {
  addableGroupsForContact, eligibleGroupsForContact, getContact, type ContactListItem,
} from '@/src/lib/contacts';
import { pubkeyToNpub } from '@/src/lib/nostrKeys';
import GroupThumbnail from '../groups/GroupThumbnail';
import InvitePicker from '../groups/InvitePicker';
import ThemeIcon from '../ThemeIcon';

export function canAddContactToGroup(
  contact: Pick<ContactListItem, 'isArchived' | 'isPendingConfirmation'> | null,
): boolean {
  return !!contact && !contact.isArchived && !contact.isPendingConfirmation;
}

export async function resolveAdminGroupIds(
  candidates: readonly { id: string }[],
  ownPubkeyHex: string,
  getGroup: (id: string) => Promise<Pick<import('@941design/marmot').MarmotGroup, 'activeAdmins'> | null>,
): Promise<Set<string>> {
  const own = ownPubkeyHex.toLowerCase();
  const ids = await Promise.all(candidates.map(async ({ id }) => {
    try {
      const group = await getGroup(id);
      return group?.activeAdmins().some((pubkey) => pubkey.toLowerCase() === own) ? id : null;
    } catch {
      // An abandoned handle must not discard valid results for other groups.
      return null;
    }
  }));
  return new Set(ids.filter((id): id is string => id !== null));
}

type Props = {
  ownPubkeyHex: string;
  contact: ContactListItem;
  displayName: string;
  fallbackFocusRef: React.RefObject<HTMLButtonElement>;
};

export default function AddToGroupsButton({ ownPubkeyHex, contact, displayName, fallbackFocusRef }: Props) {
  const copy = useCopy();
  const { activeGroups: groups, ready, inviteByNpub, getGroup, groupDataVersion } = useMarmot();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const [adminGroupIds, setAdminGroupIds] = useState<Set<string>>(new Set());
  const pubkeyHex = contact.pubkeyHex;

  // Resolve admin groups only when viewing another user's profile
  useEffect(() => {
    if (!ready) {
      setAdminGroupIds(new Set());
      return;
    }
    let cancelled = false;
    const candidates = eligibleGroupsForContact(groups, pubkeyHex);
    void resolveAdminGroupIds(candidates, ownPubkeyHex, getGroup).then((ids) => {
      if (!cancelled) setAdminGroupIds(ids);
    });
    return () => {
      cancelled = true;
    };
  }, [ready, groups, pubkeyHex, ownPubkeyHex, getGroup, groupDataVersion]);

  const addable = ready ? addableGroupsForContact(groups, pubkeyHex, adminGroupIds) : [];

  function isEligible(id: string) {
    const current = getContact(pubkeyHex, ownPubkeyHex, { includeArchived: true });
    return canAddContactToGroup(current) && addable.some(group => group.id === id);
  }

  return (
    <>
      {addable.length > 0 && (
        <Button
          variant="outline"
          leftIcon={<ThemeIcon name="plus" size={18} aria-hidden />}
          onClick={onOpen}
          isDisabled={!canAddContactToGroup(contact)}
          data-testid="profile-add-to-group-btn"
        >
          {copy.profile.addToGroupBtn}
        </Button>
      )}
      {isOpen && (
        <InvitePicker
          kind="group"
          finalFocusRef={addable.length ? undefined : fallbackFocusRef}
          title={copy.profile.addToGroupLabel(displayName)}
          prompt={copy.profile.addToGroupSelect}
          unavailable={copy.profile.groupUnavailable}
          guidance={<Text color="textMuted">{copy.profile.noGroupsAvailable}</Text>}
          candidates={addable.map(group => ({
            key: group.id,
            label: group.name,
            selectable: canAddContactToGroup(contact),
            content: (
              <HStack spacing={3} minW={0}>
                <GroupThumbnail size="44px" />
                <Text fontWeight="semibold" overflowWrap="anywhere">{group.name}</Text>
              </HStack>
            ),
          }))}
          isEligible={isEligible}
          invite={id => inviteByNpub(id, pubkeyToNpub(pubkeyHex))}
          onClose={onClose}
        />
      )}
    </>
  );
}
