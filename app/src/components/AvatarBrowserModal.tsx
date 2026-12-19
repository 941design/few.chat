import AvatarThumbnail from '@/src/components/AvatarThumbnail';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalHeader,
  ModalOverlay,
  SimpleGrid,
  Text,
  VStack,
  Wrap,
  WrapItem,
} from '@chakra-ui/react';
import avatarManifest from '@/src/data/avatarManifest.json';
import { AVATAR_BROWSER_CONFIG } from '@/src/config/profile';
import type { ProfileAvatar } from '@/src/types';
import { useCopy, useLanguage } from '@/src/context/LanguageContext';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

type AvatarBrowserModalProps = {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (avatar: ProfileAvatar) => void;
  initialAvatar: ProfileAvatar | null;
};

/**
 * Catalog item shape from avatarManifest.json. `subject`/`accessories` exist
 * only to power the browse filters here — they are not persisted on the
 * selected {@link ProfileAvatar}, which carries just `imageUrl`.
 */
type AvatarCatalogItem = {
  id: string;
  imageUrl: string;
  subject: string;
  accessories: string[];
  sortOrder: number;
};

type AvatarManifest = {
  subjects: string[];
  accessories: string[];
  items: AvatarCatalogItem[];
};

const manifest = avatarManifest as AvatarManifest;

export default function AvatarBrowserModal({
  isOpen,
  onClose,
  onSelect,
  initialAvatar,
}: AvatarBrowserModalProps) {
  const copy = useCopy();
  const { language } = useLanguage();
  const [selectedSubject, setSelectedSubject] = useState<string>(AVATAR_BROWSER_CONFIG.defaultSubject);

  // Fruit labels are ordered alphabetically by their *localized* name, so the
  // list re-sorts when the language changes (e.g. "Apple" vs "Ananas").
  const sortedSubjects = useMemo(() => {
    const label = (subject: string) => copy.settings.fruitNames[subject] ?? subject;
    return [...manifest.subjects].sort((left, right) =>
      label(left).localeCompare(label(right), language)
    );
  }, [copy, language]);

  // The fruit of the avatar currently in use, derived from its imageUrl — that
  // fruit is pre-selected when the browser opens. Falls back to the default
  // fruit when there is no current avatar (or it isn't in the catalog).
  const currentAvatarSubject = useMemo(() => {
    if (!initialAvatar) return AVATAR_BROWSER_CONFIG.defaultSubject;
    const match = manifest.items.find((item) => item.imageUrl === initialAvatar.imageUrl);
    return match?.subject ?? AVATAR_BROWSER_CONFIG.defaultSubject;
  }, [initialAvatar]);

  useEffect(() => {
    if (!isOpen) return;

    setSelectedSubject(currentAvatarSubject);
  }, [isOpen, currentAvatarSubject]);

  const matchingAvatars = useMemo(() => {
    const filtered = manifest.items.filter((item) => item.subject === selectedSubject);

    return filtered.sort((left, right) => left.sortOrder - right.sortOrder);
  }, [selectedSubject]);

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="6xl" scrollBehavior="inside">
      <ModalOverlay />
      <ModalContent data-testid="avatar-browser-modal">
        <ModalHeader>{copy.settings.avatarModalTitle}</ModalHeader>
        <LocalizedModalCloseButton />
        <ModalBody>
          <VStack spacing={6} align="stretch">
            {/* Single-select fruit filter (radio behaviour): exactly one fruit is
                active at a time, and clicking a label swaps the active fruit. */}
            <Wrap spacing={2}>
              {sortedSubjects.map((subject) => (
                <WrapItem key={subject}>
                  <Button
                    size="sm"
                    variant={selectedSubject === subject ? 'solid' : 'outline'}
                    onClick={() => setSelectedSubject(subject)}
                  >
                    {copy.settings.fruitNames[subject] ?? subject}
                  </Button>
                </WrapItem>
              ))}
            </Wrap>

            <Box
              p={4}
              borderWidth="1px"
              borderRadius="lg"
              borderColor="borderSubtle"
              bg="surfaceMutedBg"
            >
              {matchingAvatars.length === 0 ? (
                <Text color="textMuted">{copy.settings.avatarNoResults}</Text>
              ) : (
                <SimpleGrid columns={{ base: 2, md: 3, xl: 6 }} spacing={4}>
                  {matchingAvatars.map((avatar) => (
                      <Box
                        key={avatar.id}
                        borderWidth="1px"
                        borderRadius="xl"
                        overflow="hidden"
                        bg="surfaceBg"
                        borderColor={
                          initialAvatar?.imageUrl === avatar.imageUrl ? 'brand.500' : 'borderSubtle'
                        }
                        cursor="pointer"
                        _hover={{ borderColor: 'brand.400' }}
                        onClick={() => onSelect({ imageUrl: avatar.imageUrl })}
                        data-testid={`avatar-card-${avatar.id}`}
                      >
                        <Box p={3}>
                          <AvatarThumbnail
                            src={avatar.imageUrl}
                            // Follows the grid: six columns in the full-width dialog, else three or two.
                            sizes="(min-width: 80em) 150px, (min-width: 48em) 30vw, 45vw"
                            alt={copy.settings.avatarOptionAlt}
                            w="100%"
                            aspectRatio={1}
                            objectFit="contain"
                            bg="white"
                            borderRadius="lg"
                            loading="lazy"
                          />
                        </Box>
                      </Box>
                  ))}
                </SimpleGrid>
              )}
            </Box>
          </VStack>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
