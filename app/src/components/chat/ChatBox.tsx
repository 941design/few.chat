import { holdGroupSession } from '@/src/lib/marmot/groupTabs';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import EmojiComposerPicker, { type EmojiComposerPickerHandle } from '@/src/components/chat/EmojiComposerPicker';
import EmojiReactionPicker from '@/src/components/chat/EmojiReactionPicker';
import { formatTimestamp } from './formatTimestamp';
import ReactionBadgeRow from '@/src/components/chat/ReactionBadgeRow';
import { insertAtCursor } from '@/src/lib/reactions/composeInsert';
import type { ReactionAggregate } from '@/src/lib/reactions/api';
import {
  Box,
  Button,
  Flex,
  Image,
  Link,
  Text,
  Textarea,
  IconButton,
  VStack,
  CloseButton,
  useBreakpointValue,
} from '@chakra-ui/react';
import { useCopy, useLanguage } from '@/src/context/LanguageContext';
import { useChatStore } from '@/src/context/ChatStoreContext';
import { truncateNpub, pubkeyToNpub } from '@/src/lib/nostrKeys';
import { splitLinks } from '@/src/lib/linkify';
import { filterVisibleMessages, type ChatMessage } from '@/src/lib/marmot/chatPersistence';
import {
  canEditMessage,
  canShowMessageActions,
  canReactToMessage,
  computeDeleteConfirmTransition,
  isEditSubmitBlocked,
  mergeFailedSendIntoDraft,
  nextMessageSendFailed,
  canRestoreFailedEdit,
  releaseStashForThread,
  restashComposerText,
  routeFailedSendForThread,
  shouldShowMessageSendFailed,
  shouldShowEditedMarker,
} from '@/src/lib/messageEdits/messageActionUi';
import type { StructuredContent } from '@/src/lib/marmot/parseStructured';
import { parseStructured, resolveCancellerDisplay, resolveLeaveIntentDisplay } from '@/src/lib/marmot/parseStructured';
import type { MemberProfile } from '@/src/types';
import type { ChatMediaAttachment } from '@/src/lib/media/imageMessage';
import PollChatAnnouncement from '@/src/components/groups/PollChatAnnouncement';
import PollChatResults from '@/src/components/groups/PollChatResults';
import InviteCancelledChatAnnouncement from '@/src/components/groups/InviteCancelledChatAnnouncement';
import LeaveChatAnnouncement from '@/src/components/groups/LeaveChatAnnouncement';
import GroupRenamedChatAnnouncement from '@/src/components/groups/GroupRenamedChatAnnouncement';
import MemberAdmittedChatAnnouncement from '@/src/components/groups/MemberAdmittedChatAnnouncement';
import InviteLifecycleChatAnnouncement, {
  resolveInviteLifecycleSubjectDisplay,
} from '@/src/components/groups/InviteLifecycleChatAnnouncement';
import AvatarThumbnail from '@/src/components/AvatarThumbnail';
import ImageAttachmentButton from '@/src/components/groups/ImageAttachmentButton';
import ImageMessageBubble from '@/src/components/groups/ImageMessageBubble';
import { ATTACHMENTS_ENABLED } from '@/src/config/features';

const HEADER_WINDOW_MS = 10 * 60 * 1000;
const SCROLL_NEAR_BOTTOM_PX = 100;
const CHAT_AVATAR_SIZE = '63px';

const AVATAR_COLORS = [
  'purple.500',
  'blue.500',
  'teal.500',
  'green.500',
  'orange.500',
  'pink.500',
  'red.500',
  'cyan.500',
];

function getAvatarColor(pubkey: string): string {
  let hash = 0;
  for (let i = 0; i < pubkey.length; i++) {
    hash = (hash * 31 + pubkey.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

type ChatBoxProps = {
  initialDraft?: { current: string };
  rowStatuses?: Map<string, 'sending' | 'failed' | 'confirmed'>;
  retryMessage?: (id: string) => Promise<void>;
  threadId: string;
  pubkey: string;
  messages: ChatMessage[];
  openingLastRead?: number;
  openingUnread?: ReadonlySet<string>;
  loading: boolean;
  historyError?: string;
  onRetryHistory?: () => void;
  profileMap: Record<string, MemberProfile>;
  sendMessage: (content: string) => Promise<void>;
  sendImageMessage: (file: File, caption: string) => Promise<void>;
  decryptMedia?: (attachment: ChatMediaAttachment) => Promise<{ bytes: Uint8Array; type: string }>;
  allowPollMessages?: boolean;
  /**
   * Story-08: reaction send callback. Supplied by GroupChat (sendReaction) and
   * by ContactChat (handleReact). Used by both EmojiReactionPicker and
   * ReactionBadgeRow. AC-55.
   */
  onReact?: (emoji: string, message: ChatMessage, op: 'add' | 'remove') => Promise<void>;
  /**
   * Story-08: optional pre-computed reactions map for DM surface.
   * ContactChat supplies this from useDirectReactions so that ChatBox
   * does not need to read from ChatStoreContext (which is group-only).
   * When absent, ChatBox falls back to useChatStore().reactionsByMessageId
   * (group surface). AC-55, arch §3 rule 3.
   */
  reactionsByMessageId?: Map<string, ReactionAggregate[]>;
  /**
   * Optional override for the composer placeholder. Defaults to the generic
   * group chat placeholder. The feedback surface supplies a feedback-specific
   * string (AC-I18N-1).
   */
  composerPlaceholder?: string;
  /**
   * Whether the image-attachment button is shown. Defaults to true. The
   * feedback surface sets this false: v1 feedback is text-only (spec §7), and
   * an image send would bypass the sealed feedback marker tags.
   *
   * Subordinate to the ATTACHMENTS_ENABLED feature toggle: while attachments
   * are disabled product-wide, passing true here still yields no attach
   * surface. See `imageAttachmentsAllowed` below.
   */
  allowImageAttachments?: boolean;
  /**
   * S6 (epic-feature-request-message-edit-and-delete): the MessageActionHandlers
   * seam. ContactChat (DM) and GroupChat (group, sourced from useChatStore())
   * both supply these with an IDENTICAL signature, so ChatBox never needs to
   * know which transport it is rendering for. Consumed exclusively through
   * this seam — ChatBox never imports messageEdits/api.ts or
   * messageEdits/rumor.ts directly.
   */
  handleDeleteMessage: (id: string) => Promise<void>;
  handleEditMessage: (id: string, newContent: string) => Promise<void>;
  /**
   * Gate-remediation (S6, finding 1): whether the edit/delete action menu is
   * offered at all. Defaults to true. The sealed feedback surface
   * (ContactChat `source="feedback"`) passes false: its send paths carry no
   * feedback marker tags, so an edit/delete would publish an unmarked
   * kind-14/kind-5 into the maintainer's sealed channel. Mirrors the
   * `allowImageAttachments`/`onReact`-omission precedent for that same
   * surface — gate off, never thread markers through.
   */
  allowMessageActions?: boolean;
  /**
   * S7 (epic-group-invite-lifecycle): whether the current viewer is a group
   * admin. Threaded from the group page's `adminPubkeys` single source of
   * truth (`pages/groups.tsx`'s `isAdmin`) via `GroupChat`. Defaults to
   * `false` — the DM/ContactChat surface has no admin concept and never
   * passes this. Used to grant Delete on poll and call notices only.
   */
  isCurrentUserAdmin?: boolean;
  /**
   * Gate-remediation (S7, group-vs-DM scoping): whether this ChatBox instance
   * is rendering a GROUP thread. Defaults to `false` — the DM/ContactChat
   * surface never passes this, so it safely falls back to DM behavior. Only
   * `GroupChat` passes `true`, unconditionally (a non-admin group viewer is
   * still inside a group). Gates the entire announcement-family suppression
   * in `canShowMessageActions`: without it, a DM's own `call_notice` (or any
   * other announcement-shaped message) stays author-deletable/editable
   * exactly as before S7 — groups have admins and a shared, tamper-evident
   * announcement history; 1:1 DMs have neither.
   */
  isGroupContext?: boolean;
  /**
   * Read-only history (deprecated group, AC-VIEW-2): the composer (input, attachment button, drop and paste) is not
   * rendered. The caller also omits the reaction, edit/delete and retry handlers; the action layer refuses them too.
   */
  readOnly?: boolean;
  /** Fill the conversation area in the open thread. */
  fillViewport?: boolean;
};

type MessageListProps = {
  threadId: string;
  reactions: ReadonlyMap<string, ReactionAggregate[]>;
  scrollRef: React.RefObject<HTMLDivElement>;
  children: React.ReactNode;
};

type ReactionScrollSnapshot = {
  viewport: HTMLDivElement;
  visibleRow: { element: Element; offset: number } | null;
};

class ChatMessageList extends React.Component<MessageListProps, unknown, ReactionScrollSnapshot | null> {
  private readonly contentRef = React.createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: MessageListProps): ReactionScrollSnapshot | null {
    const { threadId, reactions, scrollRef } = this.props;
    const viewport = scrollRef.current;
    if (!viewport || previous.threadId !== threadId || previous.reactions === reactions) return null;
    const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    if (distanceFromBottom <= 1) return { viewport, visibleRow: null };
    if (globalThis.CSS?.supports('overflow-anchor', 'auto')) return null;

    // On browsers without scroll anchoring, record the first visible message
    // before React changes the reaction badges and shifts the rows below them.
    const { top, bottom } = viewport.getBoundingClientRect();
    for (const element of this.contentRef.current?.children ?? []) {
      const bounds = element.getBoundingClientRect();
      if (bounds.bottom > top && bounds.top < bottom) {
        return { viewport, visibleRow: { element, offset: bounds.top - top } };
      }
    }
    return null;
  }

  componentDidUpdate(_previous: MessageListProps, _state: unknown, snapshot: ReactionScrollSnapshot | null) {
    if (!snapshot) return;
    const { viewport, visibleRow } = snapshot;
    if (!visibleRow) {
      viewport.scrollTop = viewport.scrollHeight;
      return;
    }
    if (this.contentRef.current?.contains(visibleRow.element)) {
      const offset = visibleRow.element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      if (Math.abs(offset - visibleRow.offset) >= 0.5) {
        viewport.scrollTop += offset - visibleRow.offset;
      }
    }
  }

  render() {
    return <VStack ref={this.contentRef} minH="var(--opening-history-height, auto)" spacing={0} align="stretch">{this.props.children}</VStack>;
  }
}

export default function ChatBox({
  rowStatuses,
  retryMessage,
  threadId,
  initialDraft,
  pubkey,
  messages,
  openingLastRead,
  openingUnread,
  loading,
  historyError,
  onRetryHistory,
  profileMap,
  sendMessage,
  sendImageMessage,
  decryptMedia,
  allowPollMessages = true,
  onReact,
  reactionsByMessageId: reactionsByMessageIdProp,
  composerPlaceholder,
  allowImageAttachments = true,
  handleDeleteMessage,
  handleEditMessage,
  allowMessageActions = true,
  isCurrentUserAdmin = false,
  isGroupContext = false,
  readOnly = false,
  fillViewport = false,
}: ChatBoxProps) {
  // Attachments are being deprecated: ATTACHMENTS_ENABLED turns off every
  // compose-an-attachment entry point (button, drop, paste) on every surface.
  // A caller's own opt-out (feedback's text-only channel) still applies on top,
  // so this can only ever remove the surface, never grant it.
  const imageAttachmentsAllowed = ATTACHMENTS_ENABLED && allowImageAttachments;
  const copy = useCopy();
  const { language } = useLanguage();
  const isMobile = useBreakpointValue({ base: true, lg: false }, { fallback: 'lg' });
  // Story-08: read aggregated reactions from ChatStoreContext (group surface).
  // For DM surface, ContactChat passes reactionsByMessageId as a prop to avoid
  // ChatStoreContext (which is group-only — arch §3 rule 3).
  const { reactionsByMessageId: storeReactionsByMessageId } = useChatStore();
  // Prefer the prop (DM surface) over the store (group surface).
  const reactionsByMessageId = reactionsByMessageIdProp ?? storeReactionsByMessageId;
  const [inputValue, setInputValue] = useState('');
  const [showBadge, setShowBadge] = useState(false);
  const [attachedFile, setAttachedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [imageSendFailed, setImageSendFailed] = useState(false);
  const [messageSendFailed, setMessageSendFailed] = useState(false);
  // Failed text held back because the composer left plain-text mode (edit / attachment)
  // while the send was in flight; released by the effect below. Refs, because the send's
  // catch block runs in a stale closure.
  const stashedFailedTextRef = useRef<Map<string, string>>(new Map());
  const composerPlainTextRef = useRef(true);
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const inputValueRef = useRef('');
  inputValueRef.current = inputValue;
  const [imageTooLarge, setImageTooLarge] = useState(false);
  // S6: edit-mode composer state — the message currently being edited (null when composing new).
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null);
  // S6: AC-DEL-6 two-click confirm — the message id currently armed for delete confirmation.
  // The waiting composer hands its draft to this mounted thread once. Keep
  // the initial value through React's development remount of the effect.
  const importedDraft = useMemo(() => initialDraft?.current ?? '', [initialDraft]);
  // The group route keeps this ref while the user visits settings.
  useEffect(() => {
    if (initialDraft && !editingMessage) initialDraft.current = inputValue;
  }, [initialDraft, inputValue, editingMessage]);
  const hasDraft = !!(inputValue || attachedFile || editingMessage);
  useEffect(() => {
    if (isGroupContext && !readOnly && hasDraft) return holdGroupSession();
  }, [isGroupContext, readOnly, hasDraft]);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  // S6: belt-and-suspenders tombstone render-filter (closes the AC-DEL-3/AC-DEL-5 render
  // half). S4/S5 already filter at their storage-set points; this is the shared backstop
  // so NO surface can leak a tombstoned row into render, including on reload/remount.
  const visibleMessages = useMemo(() => filterVisibleMessages(messages), [messages]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const historySizeRef = useRef<{ width: number; height: number } | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isNearBottomRef = useRef(true);
  const isPinnedToBottomRef = useRef(true);
  const prevMsgCountRef = useRef(visibleMessages.length);
  // Freeze the divider once history settles. Later deliveries use the live badge.
  const opening = useMemo(() => ({ threadId, own: pubkey.toLowerCase() }), [threadId, pubkey]);
  const markerRef = useRef<HTMLDivElement>(null);
  const [boundary, setBoundary] = useState<{ opening: typeof opening; id?: string }>();
  const initialized = boundary?.opening === opening;
  const unreadId = initialized ? boundary.id : visibleMessages.find(row =>
    isGroupContext ? openingUnread?.has(row.id) :
      openingLastRead !== undefined && row.createdAt > openingLastRead && row.senderPubkey.toLowerCase() !== opening.own
  )?.id;
  const prevPreviewUrl = useRef<string | null>(null);
  // Handle for the emoji picker so the keyboard shortcut can toggle it.
  const emojiPickerRef = useRef<EmojiComposerPickerHandle>({ toggle: () => {} });

  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelReactionLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);
  useEffect(() => cancelReactionLongPress, [cancelReactionLongPress, threadId]);

  useEffect(() => {
    if (prevPreviewUrl.current && prevPreviewUrl.current !== previewUrl) {
      URL.revokeObjectURL(prevPreviewUrl.current);
    }
    prevPreviewUrl.current = previewUrl;
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const attachFile = useCallback((file: File) => {
    setAttachedFile(file);
    setPreviewUrl(URL.createObjectURL(file));
    setMessageSendFailed(nextMessageSendFailed('attach'));
    setImageSendFailed(false);
    setImageTooLarge(false);
  }, []);

  const removeAttachment = useCallback(() => {
    setAttachedFile(null);
    setPreviewUrl(null);
    setImageSendFailed(false);
    setImageTooLarge(false);
  }, []);

  // Gate-remediation (S6, finding 4): reset per-thread composer state whenever
  // the active thread changes. ChatBox is not keyed by threadId, so without
  // this a switch to a different group/contact while editing or with a
  // delete confirmation armed would carry that state into the NEW thread — a
  // subsequent Save/Delete would then act on the wrong thread's handler,
  // silently no-op (the target id has no meaning there), while the composer
  // already cleared/looked like it succeeded.
  useEffect(() => {
    setEditingMessage(null);
    setPendingDeleteId(null);
    setInputValue(importedDraft);
    setMessageSendFailed(nextMessageSendFailed('cancelEdit'));
    removeAttachment();
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
  }, [threadId, removeAttachment, initialDraft, importedDraft]);

  // With only a few unread rows, allow the list to extend below them until
  // the next delivery. Otherwise the browser clamps the divider to the bottom.
  const lastId = visibleMessages.at(-1)?.id;
  React.useLayoutEffect(() => {
    const viewport = scrollRef.current;
    return () => { viewport?.style.removeProperty('--opening-history-height'); };
  }, [opening, lastId, unreadId]);

  React.useLayoutEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || initialized) return;
    if (loading && !visibleMessages.length) return;
    const marker = markerRef.current;
    if (marker) {
      const top = marker.getBoundingClientRect().top;
      const previous = marker.previousElementSibling;
      // Leave context without letting a tall image push the divider offscreen.
      const context = previous ? Math.min(top - previous.getBoundingClientRect().top, viewport.clientHeight / 3) : 0;
      const target = Math.max(0, viewport.scrollTop + top - viewport.getBoundingClientRect().top - context - 8);
      viewport.style.setProperty('--opening-history-height', `calc(100% + ${target}px)`);
      viewport.scrollTop = target;
    } else {
      viewport.scrollTop = viewport.scrollHeight;
    }
    const distance = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    isPinnedToBottomRef.current = distance <= 1;
    isNearBottomRef.current = distance <= SCROLL_NEAR_BOTTOM_PX;
    prevMsgCountRef.current = visibleMessages.length;
    setShowBadge(false);
    if (!loading) {
      setBoundary({ opening, id: unreadId });
    }
  }, [initialized, opening, loading, unreadId, lastId, visibleMessages.length]);

  useEffect(() => {
    const newCount = visibleMessages.length;
    const hasNew = newCount > prevMsgCountRef.current;
    prevMsgCountRef.current = newCount;
    if (!hasNew || !initialized) return;
    const el = scrollRef.current;
    if (!el) return;
    if (isNearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setShowBadge(false);
    } else {
      setShowBadge(true);
    }
  }, [visibleMessages, initialized]);

  useEffect(() => {
    const history = scrollRef.current;
    if (!fillViewport || !history || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      historySizeRef.current = { width: history.clientWidth, height: history.clientHeight };
      if (isPinnedToBottomRef.current) history.scrollTop = history.scrollHeight;
    });
    observer.observe(history);
    return () => {
      observer.disconnect();
      historySizeRef.current = null;
    };
  }, [fillViewport]);

  useEffect(() => {
    const composer = textareaRef.current;
    if (fillViewport && isMobile && composer && composer === document.activeElement) {
      composer.scrollIntoView({ block: 'nearest' });
    }
  }, [fillViewport, isMobile, inputValue, editingMessage]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Let the resize observer preserve the previous scroll intent when the
    // keyboard or draft changes the history viewport before a scroll event.
    // A scroll to the bottom is valid even before the observer catches up.
    const size = historySizeRef.current;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distFromBottom > 1 && size && (size.height !== el.clientHeight || size.width !== el.clientWidth)) return;
    isPinnedToBottomRef.current = distFromBottom <= 1;
    isNearBottomRef.current = distFromBottom <= SCROLL_NEAR_BOTTOM_PX;
    if (isNearBottomRef.current) setShowBadge(false);
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    isNearBottomRef.current = true;
    isPinnedToBottomRef.current = true;
    setShowBadge(false);
  }, []);

  // S6: edit-mode submit. AC-EDIT-5: empty/whitespace content is blocked (the
  // Save button is disabled below AND a visible hint is shown — never a
  // silent no-op). On failure, restore the editing state + content so the
  // user doesn't lose their in-progress edit (handleEditMessage itself
  // already rolled back the optimistic storage/view state).
  const handleEditSubmit = useCallback(async () => {
    if (!editingMessage) return;
    if (isEditSubmitBlocked(inputValue)) return;
    const id = editingMessage.id;
    const content = inputValue;
    const submitThreadId = threadId;
    setInputValue('');
    setEditingMessage(null);
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    try {
      await handleEditMessage(id, content);
    } catch {
      if (
        canRestoreFailedEdit({
          submitThreadId,
          currentThreadId: threadIdRef.current,
          plainText: composerPlainTextRef.current,
        })
      ) {
        // Stashed failed-send text may already have been released into the composer
        // when the edit was submitted; put it back on the stash so restoring the edit
        // buffer below does not overwrite (lose) it.
        stashedFailedTextRef.current = restashComposerText(
          stashedFailedTextRef.current,
          submitThreadId,
          inputValueRef.current,
        );
        setEditingMessage(editingMessage);
        setInputValue(content);
      }
    }
  }, [editingMessage, handleEditMessage, inputValue, threadId]);

  const handleSend = useCallback(async () => {
    setMessageSendFailed(nextMessageSendFailed('attempt'));
    if (editingMessage) {
      await handleEditSubmit();
      return;
    }
    if (attachedFile) {
      const caption = inputValue;
      setInputValue('');
      if (textareaRef.current) textareaRef.current.style.height = 'auto';
      setImageSendFailed(false);
      setImageTooLarge(false);
      try {
        await sendImageMessage(attachedFile, caption);
        removeAttachment();
      } catch (err) {
        const { ImageTooLargeError } = await import('@/src/lib/media/imageProcessing');
        if (err instanceof ImageTooLargeError) {
          setImageTooLarge(true);
        } else {
          setImageSendFailed(true);
        }
      }
      return;
    }
    if (!inputValue.trim()) return;
    const content = inputValue;
    const sendThreadId = threadId;
    setInputValue('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    try {
      await sendMessage(content);
    } catch {
      const routed = routeFailedSendForThread({
        failed: content,
        sendThreadId,
        currentThreadId: threadIdRef.current,
        plainText: composerPlainTextRef.current,
        stashes: stashedFailedTextRef.current,
      });
      stashedFailedTextRef.current = routed.stashes;
      if (routed.restoreText !== null) {
        const restore = routed.restoreText;
        setInputValue((current) => mergeFailedSendIntoDraft(restore, current));
        setMessageSendFailed(nextMessageSendFailed('failed'));
      }
    }
  }, [attachedFile, editingMessage, handleEditSubmit, inputValue, removeAttachment, sendImageMessage, sendMessage, threadId]);

  // Track the composer mode for the send catch, and release any stashed failed text
  // as soon as the composer is back in plain-text mode.
  composerPlainTextRef.current = !editingMessage && !attachedFile;
  useEffect(() => {
    const released = releaseStashForThread({
      threadId,
      plainText: !editingMessage && !attachedFile,
      stashes: stashedFailedTextRef.current,
    });
    if (released.restoreText === null) return;
    stashedFailedTextRef.current = released.stashes;
    const restore = released.restoreText;
    setInputValue((current) => mergeFailedSendIntoDraft(restore, current));
    setMessageSendFailed(nextMessageSendFailed('failed'));
  }, [threadId, editingMessage, attachedFile]);

  // S6: enter edit mode for a message — pre-fills the composer with its
  // current content (AC-EDIT-5's composer half). Clears any armed delete
  // confirmation and any in-progress image attachment (edit is text-only).
  const handleEditClick = useCallback((msg: ChatMessage) => {
    setPendingDeleteId(null);
    setMessageSendFailed(nextMessageSendFailed('enterEdit'));
    setEditingMessage(msg);
    setInputValue(msg.content);
    removeAttachment();
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [removeAttachment]);

  const handleCancelEdit = useCallback(() => {
    setMessageSendFailed(nextMessageSendFailed('cancelEdit'));
    setEditingMessage(null);
    setInputValue('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
  }, []);

  // S6: AC-DEL-6 two-click confirm. First click arms the message; a second
  // click on the SAME armed message confirms and fires handleDeleteMessage.
  // handleDeleteMessage itself owns the optimistic-remove + rollback-on-
  // publish-failure behavior (AC-DEL-2) — this handler just gates the call.
  const handleDeleteClick = useCallback((messageId: string) => {
    const { nextPendingId, shouldDelete } = computeDeleteConfirmTransition(pendingDeleteId, messageId);
    setPendingDeleteId(nextPendingId);
    if (shouldDelete) {
      // Gate-remediation (S6, finding 5): deleting the message currently open
      // in the edit composer must clear edit mode first — otherwise the edit
      // banner stays up against a now-tombstoned slot and the next Save
      // silently no-ops.
      if (editingMessage?.id === messageId) {
        handleCancelEdit();
      }
      void handleDeleteMessage(messageId).catch(() => {
        // handleDeleteMessage already restores the optimistic view on failure;
        // nothing further to do here (mirrors the reaction picker's onReact
        // catch-and-swallow — the caller/store owns failure UX).
      });
    }
  }, [editingMessage, handleCancelEdit, handleDeleteMessage, pendingDeleteId]);

  const handleEmojiSelect = useCallback((emoji: string) => {
    const ta = textareaRef.current;
    // Read cursor position from the textarea DOM element (may be null if unfocused).
    const selStart = ta ? ta.selectionStart : null;
    const selEnd = ta ? ta.selectionEnd : null;
    const { value, nextCaret } = insertAtCursor(inputValue, selStart, selEnd, emoji);
    setInputValue(value);
    // Restore focus and set caret after React commits the new value.
    if (ta) {
      requestAnimationFrame(() => {
        ta.focus();
        ta.setSelectionRange(nextCaret, nextCaret);
        // Keep auto-resize in sync.
        ta.style.height = 'auto';
        ta.style.height = `${ta.scrollHeight}px`;
      });
    }
  }, [inputValue]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Cmd/Ctrl+Shift+E — toggle the emoji picker.
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      emojiPickerRef.current.toggle();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  }, [handleSend]);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInputValue(e.target.value);
    const ta = e.target;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    // Text-only surfaces (feedback) must not accept attachments via any entry
    // point — button, drag/drop, or paste — so image sends cannot bypass the
    // sealed feedback marker tags (spec §7).
    if (!imageAttachmentsAllowed) return;
    // Gate-remediation (S6, finding 6): edit mode is text-only (AC-IMG-2's
    // composer half) — a drop mid-edit must not attach an image the Save
    // path silently ignores, only for it to ride out on the NEXT ordinary
    // send.
    if (editingMessage) return;
    const file = e.dataTransfer.files?.[0];
    if (file?.type.startsWith('image/')) attachFile(file);
  }, [attachFile, imageAttachmentsAllowed, editingMessage]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    if (!imageAttachmentsAllowed) return;
    // Gate-remediation (S6, finding 6): see handleDrop's matching comment.
    if (editingMessage) return;
    const item = Array.from(e.clipboardData.items).find(
      (i) => i.kind === 'file' && i.type.startsWith('image/'),
    );
    if (item) {
      const file = item.getAsFile();
      if (file) attachFile(file);
    }
  }, [attachFile, imageAttachmentsAllowed, editingMessage]);

  function getDisplayName(senderPubkey: string): string {
    const profile = profileMap[senderPubkey];
    if (profile?.nickname) return profile.nickname;
    return truncateNpub(pubkeyToNpub(senderPubkey));
  }

  function getAvatarInitial(senderPubkey: string): string {
    return truncateNpub(pubkeyToNpub(senderPubkey))[0]?.toUpperCase() ?? '?';
  }

  function renderStructuredMessage(
    structured: StructuredContent | null,
    msg: ChatMessage,
  ) {
    if (structured?.type === 'poll_open' && allowPollMessages) {
      // F1 (Stage-2 review, epic: group-message-author-auth-app-layer S6):
      // attribute the creator to the protocol-authenticated sender, never
      // the self-reported `creatorPubkey` payload field — mirrors
      // poll_close/group_renamed/member_admitted/call_notice above. For
      // legitimate traffic sender === creator, so this is behavior-
      // preserving for real polls; it only closes the spoof where a
      // non-creator sends poll_open with a forged creatorPubkey.
      const creatorDisplay = profileMap[msg.senderPubkey]?.nickname
        ?? truncateNpub(pubkeyToNpub(msg.senderPubkey));
      return <PollChatAnnouncement creatorName={creatorDisplay} title={structured.title} />;
    }
    if (structured?.type === 'poll_close' && allowPollMessages) {
      const creatorDisplay = profileMap[msg.senderPubkey]?.nickname
        ?? truncateNpub(pubkeyToNpub(msg.senderPubkey));
      return (
        <PollChatResults
          creatorName={creatorDisplay}
          title={structured.title}
          results={structured.results}
          totalVoters={structured.totalVoters}
        />
      );
    }
    if (structured?.type === 'invite_cancelled' && allowPollMessages) {
      const memberDisplay = profileMap[structured.pubkey]?.nickname
        ?? truncateNpub(pubkeyToNpub(structured.pubkey));
      const cancellerDisplay = resolveCancellerDisplay(
        msg.senderPubkey,
        profileMap,
        (pk) => truncateNpub(pubkeyToNpub(pk)),
      );
      return (
        <InviteCancelledChatAnnouncement
          memberDisplay={memberDisplay}
          cancellerDisplay={cancellerDisplay}
        />
      );
    }
    if (structured?.type === 'invite_lifecycle' && allowPollMessages) {
      // Subject (invitee) resolves strictly from the payload pubkey. This
      // variant's copy is subject-centric ("<name> was invited/joined/declined")
      // and displays no author, so the message's protocol-level sender is
      // never read here — there is no subject/author conflation path
      // (AC-STRUCT-5).
      const memberDisplay = resolveInviteLifecycleSubjectDisplay(
        structured.pubkey,
        profileMap,
        (pk) => truncateNpub(pubkeyToNpub(pk)),
      );
      return <InviteLifecycleChatAnnouncement event={structured.event} memberDisplay={memberDisplay} />;
    }
    if (structured?.type === 'leave_intent' && allowPollMessages) {
      // Prefer the name carried in the announcement itself (the leaver's own
      // display name), so the row reads "<name> left the group" even when we
      // never received the leaver's MemberProfile. Fall back to the cached
      // profile, then to a truncated npub only as a last resort.
      const memberDisplay = resolveLeaveIntentDisplay(
        structured,
        profileMap,
        (pk) => truncateNpub(pubkeyToNpub(pk)),
      );
      return <LeaveChatAnnouncement memberDisplay={memberDisplay} />;
    }
    if (structured?.type === 'group_renamed' && allowPollMessages) {
      // Attribute the rename to the protocol-enforced sender, never a
      // self-reported field (mirrors resolveCancellerDisplay).
      const actorDisplay = profileMap[msg.senderPubkey]?.nickname
        ?? truncateNpub(pubkeyToNpub(msg.senderPubkey));
      return <GroupRenamedChatAnnouncement actorDisplay={actorDisplay} newName={structured.name} />;
    }
    if (structured?.type === 'member_admitted' && allowPollMessages) {
      // Attribute the admitter to the protocol-enforced sender, never a
      // self-reported field (mirrors resolveCancellerDisplay / group_renamed).
      // The payload carries only the admitted member's pubkey — there is no
      // admitter field to spoof.
      const admitterDisplay = profileMap[msg.senderPubkey]?.nickname
        ?? truncateNpub(pubkeyToNpub(msg.senderPubkey));
      const memberDisplay = profileMap[structured.pubkey]?.nickname
        ?? truncateNpub(pubkeyToNpub(structured.pubkey));
      return <MemberAdmittedChatAnnouncement admitterDisplay={admitterDisplay} memberDisplay={memberDisplay} />;
    }
    if (structured?.type === 'call_notice') {
      // AC-ANNOUNCE-4 (epic: group-message-author-auth-app-layer S6): actor is
      // ALWAYS the protocol-authenticated sender — the payload's self-reported
      // `initiator` field is parsed (parseStructured.ts keeps it on the wire)
      // but never read for attribution, mirroring group_renamed/member_admitted
      // above.
      const initiatorDisplay = profileMap[msg.senderPubkey]?.nickname
        ?? truncateNpub(pubkeyToNpub(msg.senderPubkey));
      const text = structured.event === 'started'
        ? copy.calls.callStartedNotice(initiatorDisplay)
        : copy.calls.callEndedNotice;
      return (
        <Box
          px={3}
          py={1.5}
          borderRadius="lg"
          bg="surfaceMutedBg"
          color="textMuted"
          fontSize="sm"
          fontStyle="italic"
          textAlign="center"
        >
          <Text>📞 {text}</Text>
        </Box>
      );
    }
    if (structured?.type === 'image') {
      return (
        <ImageMessageBubble
          groupId={threadId}
          caption={structured.caption}
          attachments={msg.attachments ?? { full: null, thumb: null }}
          senderPubkey={msg.senderPubkey}
          createdAt={msg.createdAt}
          decryptMedia={decryptMedia}
        />
      );
    }
    return (
      <Box
        px={3}
        py={1.5}
        borderRadius="lg"
        bg={msg.senderPubkey.toLowerCase() === pubkey.toLowerCase() ? 'brand.500' : 'surfaceMutedBg'}
        color={msg.senderPubkey.toLowerCase() === pubkey.toLowerCase() ? 'white' : 'text'}
        fontSize="sm"
      >
        <Text whiteSpace="pre-wrap" wordBreak="break-word">
          {splitLinks(msg.content).map((token, i) =>
            token.type === 'link' ? (
              <Link
                key={i}
                href={token.value}
                isExternal
                color="inherit"
                textDecoration="underline"
                onClick={(e) => e.stopPropagation()}
              >
                {token.value}
              </Link>
            ) : (
              token.value
            ),
          )}
        </Text>
      </Box>
    );
  }

  return (
    <Flex
      direction="column"
      // Grow below the thread details, keeping room for the composer in short windows.
      h={fillViewport ? 'auto' : '400px'}
      flex={fillViewport ? '1 0 min(15rem, 100cqh)' : undefined}
      minH={fillViewport ? 'min-content' : undefined}
      borderWidth="1px"
      borderColor="borderSubtle"
      borderRadius="md"
      overflow="hidden"
    >
      <Box
        ref={scrollRef}
        onScroll={handleScroll}
        flex="1"
        minH={0}
        overflowY="auto"
        px={4}
        py="var(--chat-spacing, 0.75rem)"
        sx={fillViewport ? {
          // Only the composer contributes its intrinsic height to the panel.
          contain: 'size',
          maskImage: { base: 'linear-gradient(transparent, black 6px)', lg: 'none' },
        } : undefined}
        aria-busy={loading}
        data-testid="chat-scroll-container"
      >
        {historyError && (
          <Box role="alert" py={2} data-testid="chat-history-error">
            <Text fontSize="sm">{historyError}</Text>
            <Button mt={1} size="sm" onClick={onRetryHistory}>{copy.relayErrors.retry}</Button>
          </Box>
        )}
        {loading && visibleMessages.length === 0 ? (
          <Flex align="center" justify="center" py={8}>
            <Text fontSize="sm" color="textMuted">{copy.groups.chatLoading}</Text>
          </Flex>
        ) : !historyError && visibleMessages.length === 0 ? (
          <Flex align="center" justify="center" py={8} data-testid="chat-empty-state">
            <Text fontSize="sm" color="textMuted">{copy.groups.chatEmpty}</Text>
          </Flex>
        ) : (
          <ChatMessageList
            threadId={threadId}
            reactions={reactionsByMessageId}
            scrollRef={scrollRef}
          >
            {visibleMessages.map((msg, i) => {
              const prev = visibleMessages[i - 1];
              const showAvatar = msg.id === unreadId || prev?.senderPubkey.toLowerCase() !== msg.senderPubkey.toLowerCase();
              const showHeader = showAvatar || Math.abs(msg.createdAt - prev.createdAt) > HEADER_WINDOW_MS;
              const edited = shouldShowEditedMarker(msg);
              // Gate-remediation (S6, finding 8): case-insensitive compare, matching
              // the epic's other seam guards (e.g. ContactChat's own-message auth
              // checks), which all `.toLowerCase()` both sides before comparing.
              const isSelf = msg.senderPubkey.toLowerCase() === pubkey.toLowerCase();
              const showActions = canShowMessageActions(msg, pubkey, allowMessageActions, isCurrentUserAdmin, isGroupContext);
              const reactable = !!onReact && canReactToMessage(msg);
              const displayName = getDisplayName(msg.senderPubkey);
              const avatarImage = profileMap[msg.senderPubkey]?.avatar?.imageUrl;
              const avatarInitial = getAvatarInitial(msg.senderPubkey);
              const avatarColor = getAvatarColor(msg.senderPubkey);
              const structured = parseStructured(msg.content);

              const aggregates = reactionsByMessageId.get(msg.id) ?? [];

              return (
                <React.Fragment key={msg.id}>
                {msg.id === unreadId && (
                  <Flex ref={markerRef} data-testid="unread-marker" role="separator"
                    aria-label={copy.groups.chatUnreadMessages} align="center" gap={3} mt={3}
                    color="brand.500" fontSize="xs" fontWeight="semibold">
                    <Box flex="1" borderTop="1px solid currentColor" />
                    {copy.groups.chatUnreadMessages}
                    <Box flex="1" borderTop="1px solid currentColor" />
                  </Flex>
                )}
                <Flex
                  data-testid={`msg-${msg.id}`}
                  gap={2}
                  mt={showHeader ? 3 : '2px'}
                  direction={isSelf ? 'row-reverse' : 'row'}
                  align="flex-start"
                  // role="group" enables _groupHover on the reaction trigger inside
                  role="group"
                >
                  {showAvatar ? (
                    <Flex
                      data-testid="chat-avatar"
                      boxSize={CHAT_AVATAR_SIZE}
                      flexShrink={0}
                      align="center"
                      justify="center"
                      borderRadius="full"
                      bg={avatarImage ? 'white' : avatarColor}
                      color="white"
                      fontSize="27px"
                      fontWeight="semibold"
                      borderWidth={avatarImage ? '1px' : 0}
                      borderColor="borderSubtle"
                      overflow="hidden"
                    >
                      {avatarImage ? (
                        <AvatarThumbnail src={avatarImage} sizes={CHAT_AVATAR_SIZE} alt={displayName} boxSize="full" objectFit="cover" />
                      ) : (
                        avatarInitial
                      )}
                    </Flex>
                  ) : (
                    <Box w={CHAT_AVATAR_SIZE} flexShrink={0} />
                  )}

                  <Flex direction="column" maxW="75%" align={isSelf ? 'flex-end' : 'flex-start'}>
                    {(showHeader || edited) && (
                      <Flex
                        gap={2}
                        mb="2px"
                        fontSize="xs"
                        color="textMuted"
                        direction={isSelf ? 'row-reverse' : 'row'}
                        align="baseline"
                      >
                        {showHeader && (
                          <>
                            <Text data-testid="chat-sender" fontWeight="medium" color="text">{displayName}</Text>
                            <Text data-testid="chat-timestamp" title={new Date(msg.createdAt).toLocaleString()}>
                              {formatTimestamp(msg.createdAt, language, copy.groups.chatJustNow, copy.groups.chatMinutesAgo)}
                            </Text>
                          </>
                        )}
                        {edited && (
                          <Text
                            data-testid={`edited-marker-${msg.id}`}
                            fontStyle="italic"
                            color="textMuted"
                          >
                            {copy.groups.msgEditedMarker}
                          </Text>
                        )}
                      </Flex>
                    )}

                    {/* Bubble + reaction trigger side-by-side so the trigger sits at bubble corner */}
                    <Flex
                      direction={isSelf ? 'row-reverse' : 'row'}
                      align="flex-start"
                      gap={1}
                      // Touch long-press: detect touch/pen to open reaction picker (spec §1.2).
                      // 500ms threshold per story brief. No new dependency.
                      onPointerDown={(e: React.PointerEvent) => {
                        if (!reactable || !e.currentTarget.contains(e.target as Node)) return;
                        if (e.pointerType === 'touch' || e.pointerType === 'pen') {
                          cancelReactionLongPress();
                          longPressTimerRef.current = setTimeout(() => {
                            longPressTimerRef.current = null;
                            const trigger = document.querySelector<HTMLElement>(
                              `[data-testid="reaction-trigger-${msg.id}"]`,
                            );
                            trigger?.click();
                          }, 500);
                        }
                      }}
                      onPointerUp={cancelReactionLongPress}
                      onPointerLeave={cancelReactionLongPress}
                      onPointerCancel={cancelReactionLongPress}
                    >
                      <Box
                        {...(structured?.type !== 'image' && !showHeader
                          ? {
                              borderTopRightRadius: isSelf ? 'sm' : undefined,
                              borderTopLeftRadius: !isSelf ? 'sm' : undefined,
                            }
                          : {})}
                      >
                        {renderStructuredMessage(structured, msg)}
                      </Box>

                      {/* Reaction trigger — revealed on hover via _groupHover (AC-47) */}
                      {onReact && reactable && (
                        <Box alignSelf="center" flexShrink={0}>
                          <EmojiReactionPicker
                            messageId={msg.id}
                            message={msg}
                            messagePreview={structured ? undefined : msg.content}
                            aggregates={aggregates}
                            onReact={onReact}
                          />
                        </Box>
                      )}

                      {/*
                        S6: edit/delete action menu. AC-AUTH-1: own messages only —
                        `showActions` is gated on `canShowMessageActions`, which never
                        checks age/time (AC-TIME-1: no time-window gate anywhere here).
                        AC-DEL-6: delete requires a second confirming click before
                        handleDeleteMessage fires (computeDeleteConfirmTransition).
                      */}
                      {showActions && (
                        <Box alignSelf="center" flexShrink={0}>
                          {pendingDeleteId === msg.id ? (
                            <Flex gap={1} align="center" data-testid={`action-delete-confirm-row-${msg.id}`}>
                              <Text fontSize="xs" color="red.500" whiteSpace="nowrap">
                                {copy.groups.msgDeleteConfirmPrompt}
                              </Text>
                              <CloseButton
                                data-testid={`action-delete-cancel-${msg.id}`}
                                size="sm"
                                aria-label={copy.groups.cancel}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPendingDeleteId(null);
                                }}
                              />
                              <IconButton
                                data-testid={`action-delete-confirm-${msg.id}`}
                                aria-label={copy.groups.msgDeleteConfirmButton}
                                icon={<TrashIcon />}
                                size="xs"
                                variant="ghost"
                                colorScheme="danger"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDeleteClick(msg.id);
                                }}
                              />
                            </Flex>
                          ) : (
                            <Flex gap={0.5} opacity={0} _groupHover={{ opacity: 1 }} _focusWithin={{ opacity: 1 }}>
                              {canEditMessage(msg) && (
                                <IconButton
                                  data-testid={`action-edit-${msg.id}`}
                                  aria-label={copy.groups.msgEditAction}
                                  icon={<PencilIcon />}
                                  size="xs"
                                  variant="ghost"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleEditClick(msg);
                                  }}
                                />
                              )}
                              <IconButton
                                data-testid={`action-delete-${msg.id}`}
                                aria-label={copy.groups.msgDeleteAction}
                                icon={<TrashIcon />}
                                size="xs"
                                variant="ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDeleteClick(msg.id);
                                }}
                              />
                            </Flex>
                          )}
                        </Box>
                      )}
                    </Flex>

                    {isSelf && rowStatuses?.get(msg.id) === 'failed' && retryMessage && (
                      <Box as="button" fontSize="xs" color="red.500" data-testid={`message-retry-${msg.id}`}
                        onClick={() => void retryMessage(msg.id).catch(() => {})}>
                        {copy.groups.messageSendFailed} · {copy.groups.imageRetry}
                      </Box>
                    )}
                    {/* Reaction badge row — real implementation (AC-49, story-08) */}
                    {/* A read-only view (deprecated group) still shows existing badges; they just cannot be toggled. */}
                    {aggregates.length > 0 && (readOnly ? canReactToMessage(msg) : reactable) && (
                      <ReactionBadgeRow
                        messageId={msg.id}
                        message={msg}
                        aggregates={aggregates}
                        onReact={onReact}
                        profileMap={profileMap}
                        selfPubkey={pubkey}
                      />
                    )}
                  </Flex>
                </Flex>
                </React.Fragment>
              );
            })}
          </ChatMessageList>
        )}

        {showBadge && (
          <Flex position="sticky" bottom={3} justify="center" mt={2}>
            <Box
              as="button"
              onClick={scrollToBottom}
              data-testid="new-messages-badge"
              px={4}
              py={1}
              borderRadius="full"
              bg="brand.500"
              color="white"
              fontSize="xs"
              fontWeight="medium"
              boxShadow="lg"
              _hover={{ opacity: 0.9 }}
            >
              {copy.groups.chatNewMessages}
            </Box>
          </Flex>
        )}
      </Box>

      {!readOnly && <Box
        flexShrink={0}
        borderTopWidth="1px"
        borderColor="borderSubtle"
        bg="surfaceMutedBg"
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        {previewUrl && (
          <Flex px={2} pt={2} align="center" gap={2}>
            <Box position="relative" display="inline-block">
              <Image
                data-testid="image-preview-thumbnail"
                src={previewUrl}
                alt="preview"
                maxH="80px"
                maxW="120px"
                objectFit="cover"
                borderRadius="md"
              />
              <CloseButton
                data-testid="image-preview-remove"
                size="sm"
                position="absolute"
                top="-1"
                right="-1"
                bg="blackAlpha.600"
                color="white"
                borderRadius="full"
                aria-label={copy.groups.imageRemove}
                onClick={removeAttachment}
              />
            </Box>
          </Flex>
        )}

        {imageTooLarge && (
          <Text data-testid="image-too-large-error" px={2} pt={1} fontSize="xs" color="red.500">
            {copy.groups.imageTooLarge}
          </Text>
        )}
        {imageSendFailed && (
          <Flex px={2} pt={1} gap={2} align="center">
            <Text data-testid="image-send-failed" fontSize="xs" color="red.500">
              {copy.groups.imageSendFailed}
            </Text>
            <Box
              as="button"
              data-testid="image-retry-button"
              fontSize="xs"
              color="brand.500"
              onClick={() => void handleSend()}
              _hover={{ textDecoration: 'underline' }}
            >
              {copy.groups.imageRetry}
            </Box>
          </Flex>
        )}

        {shouldShowMessageSendFailed(messageSendFailed, !!editingMessage, !!attachedFile) && (
          <Flex px={2} pt={1} gap={2} align="center">
            <Text data-testid="message-send-failed" fontSize="xs" color="red.500">
              {copy.groups.messageSendFailed}
            </Text>
            <Box
              as="button"
              data-testid="message-retry-button"
              fontSize="xs"
              color="brand.500"
              onClick={() => void handleSend()}
              _hover={{ textDecoration: 'underline' }}
            >
              {copy.groups.imageRetry}
            </Box>
          </Flex>
        )}

        {/* S6: edit-mode banner (AC-EDIT-5) — visible whenever the composer is editing. */}
        {editingMessage && (
          <Flex px={2} pt={2} align="center" justify="space-between" gap={2} data-testid="chat-edit-banner">
            <Text fontSize="xs" color="textMuted" fontStyle="italic">
              {copy.groups.msgEditingBadge}
            </Text>
            <CloseButton
              data-testid="chat-edit-cancel"
              size="sm"
              aria-label={copy.groups.cancel}
              onClick={handleCancelEdit}
            />
          </Flex>
        )}
        {editingMessage && isEditSubmitBlocked(inputValue) && (
          <Text data-testid="chat-edit-empty-hint" px={2} pt={1} fontSize="xs" color="red.500">
            {copy.groups.msgEditEmptyHint}
          </Text>
        )}

        <Flex p="var(--chat-spacing, 0.5rem)" gap={2} align="flex-end">
          {imageAttachmentsAllowed && !editingMessage ? <ImageAttachmentButton onFileSelected={attachFile} /> : null}
          <EmojiComposerPicker onSelect={handleEmojiSelect} handleRef={emojiPickerRef} textareaRef={textareaRef} />
          <Textarea
            ref={textareaRef}
            data-testid="chat-input"
            placeholder={composerPlaceholder ?? copy.groups.chatPlaceholder}
            value={inputValue}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            rows={1}
            minW={0}
            minH="36px"
            maxH={fillViewport ? {
              base: 'clamp(36px, 35cqh, 128px)',
              lg: '128px',
            } : '128px'}
            resize="none"
            overflowY="auto"
            fontSize={fillViewport ? { base: 'max(16px, 1rem)', lg: 'sm' } : 'sm'}
            bg="white"
            _dark={{ bg: 'gray.800' }}
            borderColor="borderSubtle"
          />
          <IconButton
            data-testid="chat-send-btn"
            aria-label={editingMessage ? copy.groups.msgEditSave : copy.groups.chatSend}
            icon={editingMessage ? <SaveIcon /> : <SendIcon />}
            size="sm"
            colorScheme="brand"
            isDisabled={editingMessage ? isEditSubmitBlocked(inputValue) : !inputValue.trim() && !attachedFile}
            onClick={() => void handleSend()}
          />
        </Flex>
      </Box>}
    </Flex>
  );
}

function SendIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="22" y1="2" x2="11" y2="13" />
      <polygon points="22 2 15 22 11 13 2 9 22 2" />
    </svg>
  );
}

function SaveIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
      <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    </svg>
  );
}
