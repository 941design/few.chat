# Add Relay field capitalizes and autocorrects relay URLs on mobile

Source: BACKLOG.json finding promoted 2026-12-06 (`use-lowercase-keyboard-without-autocorrect-when`)

## Description
Use lowercase keyboard without autocorrect when adding a relay. Mobile users should be able to enter a relay URL without the keyboard changing what they type.

## Actual behaviour
The Add Relay field in Advanced Settings (`app/pages/settings.tsx:1091`, `data-testid="add-relay-input"`) does not disable automatic capitalization or autocorrection. On mobile the keyboard opens with a capital first letter and autocorrect may rewrite `wss://…` host names.

## Expected behaviour
On mobile, focusing Add Relay opens the keyboard in lowercase and typing a relay URL does not trigger autocorrection (no auto-capitalize, no autocorrect, no spellcheck; URL-appropriate keyboard).

## Reproduction
1. Open Settings → Advanced → Relays on a mobile device/emulation.
2. Focus the Add Relay input. Observe: input lacks `autocapitalize="none"`, `autocorrect="off"`, `spellcheck="false"`.

## Impact
Low severity, mobile UX: relay URLs typed on phones get a capitalized first letter or autocorrected host, producing invalid/wrong relay entries.
