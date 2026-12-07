# Own direct messages are lost when the page reloads before the relay confirms them

## Description
A direct message the user sends is written to the device's message store (IndexedDB key
`few:messages:dm:<peer>`) only after a relay acknowledges the publish. Until then it exists only in
memory (the module-scope pending-send registry, `app/src/lib/pendingOwnSends.ts`). If the page is
reloaded or closed in that window, the message is gone for good: it is neither shown after reload nor
resent.

## Expected
An own message is durable on the device from the moment the user sends it. After a reload it is still
in the thread (as pending/failed until a relay confirms it, with a way to deliver it), and it is never
shown twice once the ack or the self-copy arrives.

## Actual
After a reload within the ack window the message disappears. Observed in
`app/tests/e2e/groups-direct-chat-no-duplicates.spec.ts`: the ack took ~7.4 s on the e2e relay; a
reload before it lost the message. The spec currently works around this by polling IDB for the row
before reloading (commit 51034ba).

## Reproduction
1. Open a direct chat, send a message.
2. Reload the page before the relay acknowledges it (slow relay / offline relay makes this easy).
3. Open the same chat: the message is missing.

## Impact
Silent data loss of the user's own messages. Owner requirement (2026-12-07): own messages must not be lost.

Source: user request 2026-12-07 (owner question deferred from the 2026-12-06 bug batch).
