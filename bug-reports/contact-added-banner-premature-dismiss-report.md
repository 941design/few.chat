# Contact-added banner is dismissed by messages that predate the add

Source: code review of 5a4528f..HEAD (2026-12-13), bug 1 of 15.

## Description
The contact detail view shows a "contact added" / "pairing in flight" banner (query params
`?added=1` and `?pairing=sent|pending`). Commit 3b93944 dismisses it when the peer replies.
`app/src/components/contacts/ContactChat.tsx` (effect around line 355) calls
`onPeerMessageVisible` whenever ANY non-tombstoned peer message is in `visibleMessages`,
including messages stored before the contact was added. `app/pages/contacts.tsx`
`clearAddedBanner` (around line 324) then `router.replace`s the params away.

Adjacent defect: `clearAddedBanner` replaces with the query captured at call time. If it
fires while the user is navigating away from the contact view, the replace can cancel that
navigation and pull the user back.

## Reproduction
1. A stranger sends you a DM; a pending contact is created and messages are stored in `dm:<peer>`.
2. You scan the stranger's contact card; `/add` redirects to `/contacts?id=<peer>&added=1&pairing=sent`.
3. On first render the stored peer messages count as a "reply" and the banner is stripped
   before it can be seen (including the honesty copy "reciprocation in flight").

## Expected
The banner is dismissed only when a peer message arrives after the view opened with the
banner (a genuine reply). Pre-existing messages do not dismiss it. The dismissal never
redirects the user if they have already navigated away from that contact view.

## Actual
Banner vanishes immediately when the thread already holds peer messages.

## Impact
User never sees confirmation that the contact was added / that pairing is in flight.
