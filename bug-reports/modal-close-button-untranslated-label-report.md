# Modal close buttons announce an untranslated "Close" label

Source: code review of 5a4528f..HEAD (2026-12-13), bug 12 of 15. Accessibility / i18n.

## Description
Chakra's `ModalCloseButton` renders an icon-only button whose accessible name is Chakra's
built-in English default `aria-label="Close"`. Every modal in the app uses it without an
`aria-label` (e.g. `app/src/components/chat/EmojiReactionPicker.tsx:98`, introduced/touched in
the reviewed range, plus ~20 other sites: AvatarBrowserModal, QrScanFab, BlockContactButton,
ManageInviteLinksModal, CreatePollModal, MemberList ×3, GenerateInviteLinkModal,
CreateGroupModal, RecreateGroupButton, NpubQrModal, DeleteDeprecatedGroupButton,
InviteMemberModal, LeaveGroupButton ×3, pages/settings.tsx). In German the screen reader
announces English "Close", violating the project rule that all user-facing text is translated
(CLAUDE.md, Translations).

Adjacent: the emoji picker's trigger button (EmojiReactionPicker) opens a dialog but exposes no
`aria-haspopup="dialog"` / `aria-expanded` state.

## Reproduction
Switch language to German, open any modal, inspect the close button's accessible name → "Close".

## Expected
Every modal close button carries a translated accessible name (en "Close" / de "Schließen"), from
`i18n.ts` via `useCopy()`, preferably through one shared component so new modals can't regress;
the emoji picker trigger reports `aria-haspopup="dialog"` and `aria-expanded`.

## Actual
English-only accessible name; picker trigger has no popup state.

## Impact
Screen-reader users in German hear English; violates translation invariant.
