/**
 * Pure UI helper functions for the message edit/delete surface (S6,
 * epic-feature-request-message-edit-and-delete).
 *
 * Mirrors `app/src/lib/reactions/reactionUiHelpers.ts`'s precedent: these
 * helpers are extracted from `ChatBox.tsx` so the action-menu gating,
 * edit-submit validation, delete-confirmation transition, and list-preview
 * computation can be unit tested without mounting React (this project has
 * no @testing-library/react / jsdom dependency — see
 * `themes/contrast.hexParsing.test.ts:3-6`).
 *
 * Exported from lib/ so components/chat/ and components/groups/ (GroupCard)
 * can both import without violating the downward-import rule (lib/ ← components/
 * is forbidden; components/ → lib/ is allowed).
 *
 * `computeThreadPreviewMessage` intentionally imports `filterVisibleMessages`
 * from `chatPersistence.ts` — the same pure tombstone-read-filter S1 defined
 * for every render path (`chatPersistence.ts:524`'s doc comment names "list
 * preview" explicitly as a consumer). This is a read-only filter import, not
 * a write/reconciliation primitive — it does not pull in `messageEdits/api.ts`
 * or `messageEdits/rumor.ts`.
 */

import type { ChatMessage } from '@/src/lib/marmot/chatPersistence';
import { filterVisibleMessages } from '@/src/lib/marmot/chatPersistence';
import { parseStructured } from '@/src/lib/marmot/parseStructured';
import { isInformativeAnnouncementContent } from '@/src/lib/marmot/announcementFamily';

/**
 * S7 (epic-group-invite-lifecycle): true iff `message.content` parses (via
 * `parseStructured`) to a non-null, non-`image` StructuredContent — i.e. the
 * message belongs to the "informative-announcement" family (invite_lifecycle,
 * member_admitted, leave_intent, invite_cancelled, group_renamed, call_notice,
 * polls). Generic over ANY parseStructured result — this is the load-bearing
 * family identifier; it holds even for announcement types added after this
 * story lands, with no per-type special-casing.
 *
 * S8 gate-consistency note: this is now a thin wrapper over the shared
 * `isInformativeAnnouncementContent` (`lib/marmot/announcementFamily.ts`) —
 * the SAME content-level predicate S8's receive-side gate
 * (`messageEdits/api.ts`, `marmot/chatPersistence.ts`) imports and calls
 * directly. Extracted so the UI-suppression family definition (this
 * function) and the receive-side enforcement family definition can never
 * silently diverge into two parallel implementations.
 */
export function isInformativeAnnouncement(message: ChatMessage): boolean {
  return isInformativeAnnouncementContent(message.content);
}

/**
 * AC-AUTH-1 / AC-TIME-1: the edit/delete action menu is shown only on the
 * current user's own messages, and — critically — with NO age/time-window
 * gate at all (D6). There is deliberately no timestamp comparison here.
 *
 * `allowMessageActions` (default true) is the surface-level gate: the
 * sealed feedback surface (ContactChat `source="feedback"`) passes `false`
 * because its send paths carry no feedback marker tags — an edit/delete
 * kind-14/kind-5 published from that surface would land in the maintainer's
 * sealed channel unmarked. Mirrors the reactions precedent (gate off, never
 * thread markers through).
 *
 * Pubkey comparison is case-insensitive to match the epic's other seam
 * guards (e.g. `ContactChat`'s own-message auth checks), which all
 * `.toLowerCase()` both sides before comparing.
 *
 * AC-IMMUT-1/2/3 (S7, DD-5): for the WHOLE informative-announcement family
 * (every `StructuredContent` variant except `image` — see
 * `isInformativeAnnouncement`), ordinary authorship is ignored entirely —
 * but ONLY inside a group thread. A non-admin viewer gets no actions at
 * all on a GROUP announcement — even one they authored themselves (this
 * closes a pre-existing gap: before this predicate existed, an own
 * announcement was actions-visible via the bare authorship check below).
 * An admin viewer gets the action affordance on any group announcement
 * regardless of who authored it, but this is a moderation-only Delete:
 * `canEditMessage` already returns `false` for any structured message, so
 * Edit stays suppressed for everyone, admin included. `image` messages are
 * NOT part of the family — they keep the ordinary own-message authorship
 * rule below, for every viewer.
 *
 * Gate-remediation (S7, group-vs-DM scoping): the family-wide suppression
 * above is a GROUP-chat concept only — groups have admins and a shared
 * announcement history that must stay tamper-evident; 1:1 DMs have neither.
 * `isGroupContext` (default `false`, matching the DM surface which never
 * passes it) gates the whole announcement-family branch: when `false`, an
 * announcement message is judged by the ordinary own-message authorship
 * rule below, same as any other message — restoring the pre-S7 behavior
 * where a DM's own `call_notice` (or any other announcement-shaped
 * message) stays author-deletable/editable-per-`canEditMessage`. Only the
 * GROUP call path (`GroupChat.tsx`, unconditionally — an admin viewer is
 * still inside a group even when `isCurrentUserAdmin` is `false`) passes
 * `isGroupContext={true}`.
 */
export function canShowMessageActions(
  message: ChatMessage,
  currentUserPubkey: string,
  allowMessageActions: boolean = true,
  isCurrentUserAdmin: boolean = false,
  isGroupContext: boolean = false,
): boolean {
  if (!allowMessageActions) return false;
  if (message.uploading) return false;
  if (isGroupContext && isInformativeAnnouncement(message)) return isCurrentUserAdmin;
  return message.senderPubkey.toLowerCase() === currentUserPubkey.toLowerCase();
}

/**
 * Reactions (picker, long-press, badge toggles) are offered on any message
 * except an own image still uploading: its temporary id is one no peer ever
 * sees, and the reaction would not follow the row to its final id.
 */
export function canReactToMessage(message: ChatMessage): boolean {
  return !message.uploading;
}

/**
 * AC-IMG-2: an image-shaped message (attachments present) never offers an
 * edit affordance — delete-only. A message with no `attachments` (or an
 * empty attachments bag) is text-shaped and editable.
 *
 * Also false for any structured-content message (poll/call/leave/invite —
 * anything `parseStructured` recognizes), including an image-structured
 * message whose `attachments` bag happens to be absent: only plain text is
 * editable. Editing a structured announcement would pre-fill the composer
 * with raw JSON and, on save, corrupt the announcement for every member.
 */
export function canEditMessage(message: ChatMessage): boolean {
  if (message.attachments) return false;
  return parseStructured(message.content) === null;
}

/**
 * AC-EDIT-5: an edit that would produce empty (or whitespace-only) content
 * is disallowed. Used to gate the Save button AND to decide whether to show
 * the "delete instead" hint — never a silent no-op.
 */
export function isEditSubmitBlocked(content: string): boolean {
  return content.trim().length === 0;
}

/** AC-EDIT-3: the "(edited)" marker renders iff the row's `edited` flag is set. */
export function shouldShowEditedMarker(message: ChatMessage): boolean {
  return message.edited === true;
}

export interface DeleteConfirmTransition {
  /** The next value for the component's pendingDeleteId state. */
  nextPendingId: string | null;
  /** True iff this click is the confirming click — handleDeleteMessage should fire. */
  shouldDelete: boolean;
}

/**
 * AC-DEL-6: deleting requires an explicit confirmation step — a single click
 * must not delete. Models the two-click flow as a pure state transition:
 * the first click on a message's delete action arms it (shows a confirm
 * affordance); a second click on the SAME armed message confirms; a click on
 * a DIFFERENT message re-arms that one instead (never stacks confirmations).
 */
export function computeDeleteConfirmTransition(
  pendingDeleteId: string | null,
  clickedMessageId: string,
): DeleteConfirmTransition {
  if (pendingDeleteId === clickedMessageId) {
    return { nextPendingId: null, shouldDelete: true };
  }
  return { nextPendingId: clickedMessageId, shouldDelete: false };
}

/**
 * AC-LIST-1 / AC-LIST-2: resolves a thread's list-preview source message —
 * the latest surviving (non-tombstoned) message, or `null` when none remain
 * (empty state). Filtering through `filterVisibleMessages` means a deleted
 * last message automatically falls back to the previous surviving message
 * (or `null`); an edited last message is reflected because `content` is
 * already updated in place by the reconciliation core (AC-EDIT-2) — no
 * edit-specific branch is needed here.
 *
 * Does not assume the input is pre-sorted (storage reads are not guaranteed
 * sorted by `createdAt`).
 */
export function computeThreadPreviewMessage(messages: ChatMessage[]): ChatMessage | null {
  const visible = filterVisibleMessages(messages);
  if (visible.length === 0) return null;
  return visible.reduce((latest, m) => (m.createdAt > latest.createdAt ? m : latest));
}

export interface ThreadPreviewStrings {
  /** Shown when the thread has no surviving messages (AC-LIST-2 empty-state branch). */
  emptyText: string;
  /** Shown in place of raw content for an image-shaped message. */
  photoText: string;
  /**
   * Shown in place of raw content for any other structured-content message
   * (poll/call/leave/invite — anything `parseStructured` recognizes besides
   * `image`). Without this, list previews rendered the raw JSON envelope
   * (e.g. `{"type":"poll_open",...}`) whenever a structured message was the
   * thread's last surviving row.
   */
  structuredText: string;
}

/**
 * Formats the list-preview text for a thread given its (possibly raw,
 * possibly unsorted) message array. Pure — no i18n context dependency; the
 * caller supplies the already-resolved copy strings.
 */
export function formatThreadPreviewText(messages: ChatMessage[], strings: ThreadPreviewStrings): string {
  const preview = computeThreadPreviewMessage(messages);
  if (!preview) return strings.emptyText;
  if (preview.attachments) return strings.photoText;
  const structured = parseStructured(preview.content);
  if (structured?.type === 'image') return strings.photoText;
  if (structured) return strings.structuredText;
  return preview.content;
}

/** What a list card's preview was last rendered from. */
export interface PreviewReadKey {
  revision: number;
  strings: ThreadPreviewStrings;
  /** Session readiness: a lease/session transition forces one re-read. */
  ready: boolean;
}

/**
 * Whether a list card must re-read its thread: never read yet, the thread was
 * written since the last read, the session readiness flipped, or the display strings (language) changed.
 * Any other re-render trigger (a chat-version bump caused by a different
 * thread) leaves the preview as is.
 */
export function shouldReloadPreview(last: PreviewReadKey | null, next: PreviewReadKey): boolean {
  if (!last || last.revision !== next.revision || last.ready !== next.ready) return true;
  return last.strings.emptyText !== next.strings.emptyText
    || last.strings.photoText !== next.strings.photoText
    || last.strings.structuredText !== next.strings.structuredText;
}

/** Events that drive the composer's "text send failed" notice. */
export type MessageSendFailureEvent = 'attempt' | 'failed' | 'enterEdit' | 'cancelEdit' | 'attach';

/**
 * Next value of the composer's text-send-failure flag. Raised only when a text
 * send throws (the bubble is already rolled back and the text restored). Every
 * other composer event clears it: a new send attempt (incl. the notice's Retry),
 * and any mode change (entering/cancelling edit, attaching an image) — otherwise
 * the notice's Retry would run in the wrong mode (save an edit / send the image).
 */
export function nextMessageSendFailed(event: MessageSendFailureEvent): boolean {
  return event === 'failed';
}

/** The notice is only meaningful while composing plain text. */
export function shouldShowMessageSendFailed(failed: boolean, editing: boolean, hasAttachment: boolean): boolean {
  return failed && !editing && !hasAttachment;
}

/**
 * Composer text after a failed send: restore the failed text, without clobbering
 * a draft typed while the send was in flight (failed text goes first, newline-joined).
 */
export function mergeFailedSendIntoDraft(failed: string, current: string): string {
  return current.trim() === '' ? failed : `${failed}\n${current}`;
}

/**
 * Where a failed text send's content goes. While the composer is in plain-text
 * mode it is restored at once (after anything already stashed). If the user
 * entered edit mode or attached an image while the send was in flight, touching
 * the composer would corrupt that edit/caption, so the text is stashed instead
 * (newline-joined with earlier stashed text) until plain-text mode returns.
 */
export function routeFailedSend(
  failed: string,
  stash: string,
  plainText: boolean,
): { restoreText: string | null; stash: string } {
  const combined = stash === '' ? failed : `${stash}\n${failed}`;
  return plainText ? { restoreText: combined, stash: '' } : { restoreText: null, stash: combined };
}

/** Releases a stash once the composer is back in plain-text mode. */
export function releaseStashedFailedSend(
  stash: string,
  plainText: boolean,
): { restoreText: string | null; stash: string } {
  return plainText && stash !== '' ? { restoreText: stash, stash: '' } : { restoreText: null, stash };
}

/** Failed-send text held back per conversation (thread id -> text). */
export type FailedSendStashes = ReadonlyMap<string, string>;

function withStash(stashes: FailedSendStashes, threadId: string, text: string): Map<string, string> {
  const next = new Map(stashes);
  if (text === '') next.delete(threadId);
  else next.set(threadId, text);
  return next;
}

/**
 * Routes a failed text send, scoped to the conversation it was sent in. Text is
 * restored to the composer only if that conversation is still the one shown AND
 * the composer is in plain-text mode; otherwise it is stashed under its own
 * conversation, never touching another conversation's composer.
 */
export function routeFailedSendForThread(params: {
  failed: string;
  sendThreadId: string;
  currentThreadId: string;
  plainText: boolean;
  stashes: FailedSendStashes;
}): { restoreText: string | null; stashes: Map<string, string> } {
  const { failed, sendThreadId, currentThreadId, plainText, stashes } = params;
  const routed = routeFailedSend(
    failed,
    stashes.get(sendThreadId) ?? '',
    plainText && sendThreadId === currentThreadId,
  );
  return { restoreText: routed.restoreText, stashes: withStash(stashes, sendThreadId, routed.stash) };
}

/** Releases only the shown conversation's stash, and only in plain-text mode. */
export function releaseStashForThread(params: {
  threadId: string;
  plainText: boolean;
  stashes: FailedSendStashes;
}): { restoreText: string | null; stashes: Map<string, string> } {
  const { threadId, plainText, stashes } = params;
  const released = releaseStashedFailedSend(stashes.get(threadId) ?? '', plainText);
  return { restoreText: released.restoreText, stashes: withStash(stashes, threadId, released.stash) };
}

/**
 * Moves composer text back onto a conversation's stash (e.g. an edit save failed
 * after stashed text was already released into the composer), so it is released
 * again when the composer returns to plain text. Blank text changes nothing.
 */
export function restashComposerText(
  stashes: FailedSendStashes,
  threadId: string,
  composerText: string,
): Map<string, string> {
  if (composerText.trim() === '') return new Map(stashes);
  const existing = stashes.get(threadId) ?? '';
  return withStash(stashes, threadId, existing === '' ? composerText : `${existing}\n${composerText}`);
}

/**
 * After an edit save rejects: may the failed edit be put back into the composer
 * (and released stash text moved back out of it)? Only if the same conversation is
 * still shown and the composer is plain text again — if the user has since entered
 * another edit or attached an image, the composer holds something else and must be
 * left untouched (the failed edit is already rolled back in storage).
 */
export function canRestoreFailedEdit(params: {
  submitThreadId: string;
  currentThreadId: string;
  plainText: boolean;
}): boolean {
  return params.submitThreadId === params.currentThreadId && params.plainText;
}
