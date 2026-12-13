# Pending contact card e2e asserts a string that never exists

Source: code review of 5a4528f..HEAD (2026-12-13), bug 3 of 15.

## Description
`app/tests/e2e/dm-pairing-pending-confirmation.spec.ts` (~line 124) asserts
`getByText('Contact request', { exact: true })` has count 0 inside `contact-card-<B>`. The
string "Contact request" has never existed in the app or `app/src/lib/i18n.ts` (not at
5a4528f either; the removed key was `pendingBadge: 'Pending'`). The assertion always passes.
The pending card's actual caption is `pendingCaption` ("Via contact card", i18n.ts ~1157),
which no e2e asserts.

## Expected
The spec pins what the pending card shows: the "Via contact card" caption is visible, and the
removed "Pending" badge (the thing the redesign took away) is absent.

## Actual
A vacuous assertion; caption regressions would not be caught.

## Impact
Test-coverage gap only.
