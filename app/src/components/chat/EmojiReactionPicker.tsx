import React, { useRef, useState } from 'react';
import {
  Box, Button, Grid, IconButton, Modal, ModalBody, ModalContent,
  ModalHeader, ModalOverlay, Text, useDisclosure,
} from '@chakra-ui/react';
import { useCopy } from '@/src/context/LanguageContext';
import { CURATED_EMOJI } from '@/src/lib/reactions/types';
import type { ReactionAggregate } from '@/src/lib/reactions/api';
import type { ChatMessage } from '@/src/lib/marmot/chatPersistence';
import { computeReactOp } from '@/src/lib/reactions/reactionUiHelpers';
import { LocalizedModalCloseButton } from '@/src/components/LocalizedModalCloseButton';

const GRID_COLS = 6;
const EMOJI_ROWS = Array.from({ length: Math.ceil(CURATED_EMOJI.length / GRID_COLS) }, (_, row) =>
  CURATED_EMOJI.slice(row * GRID_COLS, (row + 1) * GRID_COLS),
);

const ARROW_OFFSETS: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowLeft: -1,
  ArrowDown: GRID_COLS,
  ArrowUp: -GRID_COLS,
};

type Props = {
  messageId: string;
  message: ChatMessage;
  messagePreview?: string;
  aggregates: ReactionAggregate[];
  onReact: (emoji: string, message: ChatMessage, op: 'add' | 'remove') => Promise<void>;
};

export default function EmojiReactionPicker({ messageId, message, messagePreview, aggregates, onReact }: Props) {
  const copy = useCopy();
  const { isOpen, onOpen, onClose } = useDisclosure();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstGlyphRef = useRef<HTMLButtonElement | null>(null);
  const cellsRef = useRef<(HTMLButtonElement | null)[]>([]);
  const [focusedIndex, setFocusedIndex] = useState(0);

  function openPicker() {
    setFocusedIndex(0);
    onOpen();
  }

  function navigateGrid(event: React.KeyboardEvent) {
    const offset = ARROW_OFFSETS[event.key];
    if (!offset) return;
    event.preventDefault();
    const total = CURATED_EMOJI.length;
    cellsRef.current[(focusedIndex + offset + total) % total]?.focus();
  }

  function selectReaction(emoji: string) {
    const op = computeReactOp(aggregates, emoji);
    void onReact(emoji, message, op).catch(() => {
      // The reaction owner rolls back a failed optimistic update.
    });
    onClose();
  }

  return (
    <>
      <IconButton
        ref={triggerRef}
        data-testid={`reaction-trigger-${messageId}`}
        aria-label={copy.emoji.reactWith}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        icon={<PlusSmileIcon />}
        size="xs"
        variant="ghost"
        opacity={0}
        _groupHover={{ opacity: 1 }}
        _focusVisible={{ opacity: 1 }}
        sx={{ '@media (hover: none)': { opacity: 1 } }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          openPicker();
        }}
      />
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        initialFocusRef={firstGlyphRef}
        finalFocusRef={triggerRef}
        isCentered
        size="md"
        scrollBehavior="inside"
        motionPreset="none"
      >
        <ModalOverlay />
        <ModalContent
          data-testid={`reaction-picker-${messageId}`}
          mx={2}
          maxH="calc(100dvh - 2rem)"
        >
          <ModalHeader>{copy.emoji.reactWith}</ModalHeader>
          <LocalizedModalCloseButton />
          <ModalBody px={{ base: 2, sm: 6 }} pb={6}>
            {messagePreview && (
              <Text noOfLines={2} overflowWrap="anywhere" fontSize="sm" color="textMuted" mx={1} mb={3}>
                {messagePreview}
              </Text>
            )}
            <Grid role="grid" aria-label={copy.emoji.reactWith} gap={1} onKeyDown={navigateGrid}>
              {EMOJI_ROWS.map((row, rowIndex) => (
                <Grid key={row[0]} role="row" templateColumns={`repeat(${GRID_COLS}, minmax(0, 1fr))`} gap={1}>
                  {row.map((emoji, columnIndex) => {
                    const index = rowIndex * GRID_COLS + columnIndex;
                    return (
                      <Box key={emoji} role="gridcell">
                        <Button
                          ref={(element) => {
                            cellsRef.current[index] = element;
                            if (index === 0) firstGlyphRef.current = element;
                          }}
                          data-testid={`reaction-picker-glyph-${emoji}`}
                          aria-label={`${copy.emoji.reactWith} ${emoji}`}
                          tabIndex={index === focusedIndex ? 0 : -1}
                          variant="ghost"
                          w="100%"
                          h="48px"
                          minW={0}
                          p={0}
                          fontSize="24px"
                          onFocus={() => setFocusedIndex(index)}
                          onClick={() => selectReaction(emoji)}
                        >
                          {emoji}
                        </Button>
                      </Box>
                    );
                  })}
                </Grid>
              ))}
            </Grid>
          </ModalBody>
        </ModalContent>
      </Modal>
    </>
  );
}

function PlusSmileIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M8 13s1.5 2 4 2 4-2 4-2" />
      <line x1="9" y1="9" x2="9.01" y2="9" />
      <line x1="15" y1="9" x2="15.01" y2="9" />
      <line x1="18" y1="6" x2="18" y2="10" />
      <line x1="16" y1="8" x2="20" y2="8" />
    </svg>
  );
}
