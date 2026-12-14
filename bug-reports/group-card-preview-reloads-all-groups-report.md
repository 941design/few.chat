# Every group card reloads its full message history on any chat change

Source: code review of 5a4528f..HEAD (2026-12-13), bug 10 of 15. Performance defect.

## Description
Commit 1c02a17 ("Refresh group card previews as messages arrive") made the preview effect in
`app/src/components/groups/GroupCard.tsx` (~lines 40-60) depend on the global `chatVersion`.
Each bump makes EVERY mounted `GroupCard` call `loadMessages(group.id)`, which reads and
deserializes that group's whole stored message array, only to render one preview line.

## Reproduction
Open the group list with N groups; receive one message in any group → N full-history reads.

## Expected
A chat change in group G refreshes G's preview; other cards do not re-read their history
(or each re-read is cheap). Previews stay live (the 1c02a17 behaviour) for the group that
changed, including edits/deletes of the latest message.

## Actual
O(N × history size) reads per incoming group message while the list is open.

## Impact
Wasted IndexedDB reads/deserialization on the list view; scales with number and size of groups.
