# Contact card opens chat with a relay confirmation error

Observed on deployed few.chat on 2026-12-06. The simulator used isolated Pixel 7 browser profiles and the default relay configuration. The app language was German. Aspen was on Mobile 1 and Brooke on Mobile 2.

## Reproduction

1. Set a name on both profiles. Open **Share contact card** on Aspen.
2. Open the signed card URL on Brooke. Wait for the contact landing page to open the Aspen conversation.
3. Observe Brooke's chat history and Aspen's Contacts screen. Select **Retry** on Brooke if the relay warning appears.

## Observation

Brooke's conversation opened with Aspen's name and the contact-added banner. After the history loader, the chat displayed “nos.lol — Der Relay hat den Vorgang nicht bestätigt.” The same warning returned after a retry. Aspen's contact list was still empty when checked. No direct message had been sent.

The chat should open with a usable conversation and an empty history for a new contact once the configured relays confirm the history request. The contact-card flow separately expects the recipient to appear in the sender's contacts.

## Code trace

`ContactChat.tsx` assigns the warning from the initial direct-message history fetches. `fetchEventsWithTimeout` in `ndkClient.ts` can report a relay as unavailable when a fetch times out, when no relay confirms the end of stored events, or when a targeted relay is missing from those confirmations. A timeout or missing confirmation is consistent with the UI. The capture does not establish which condition occurred, why it occurred, or whether the reverse pairing was affected by the same condition.

Related tests are `contact-card-deeplink.spec.ts` and `dm-pairing-single-scan-mutual.spec.ts`. A screenshot of the live warning was saved privately in the simulator VM.

## Follow-up during the live walkthrough

Brooke could compose and send a demo message before Aspen's contact list showed her. The message appeared in Brooke's own chat. Aspen did not show a notification bell or Brooke in Contacts at that check. After Aspen opened Brooke's signed card in the reverse direction, Aspen could open Brooke's chat, but the message still was not visible and Aspen saw the same `nos.lol` history warning. The local message bubble confirms the sender UI accepted the action. Delivery to Aspen was not verified.

## Confirmed send failure after both chats opened

With the Aspen and Brooke threads open on both phones, send a new text from Aspen to Brooke. Aspen displayed “Nachricht konnte nicht gesendet werden” with a separate retry button and retained the draft. Brooke did not display the test text during the 16-second observation. Both chats also displayed the existing nos.lol history warning. A separate screenshot of the sender failure was saved privately.

The text-send handler connects to NDK, publishes the encrypted message, and persists the sender's local copy. It removes the provisional message row on an exception. The generic send warning does not identify which step threw or establish that the history warning and the send failure have the same cause.

## Relay diagnostics

Aspen's existing browser console recorded repeated WebSocket handshake HTTP 503 responses for `relay.damus.io`, connection refusals for `nos.lol`, and publish attempts waiting for a relay connection. It also recorded a failed pairing acknowledgement. A disposable browser reproduced intermittent HTTP 503 responses from the Damus endpoint (one handshake did succeed) and a seven-second timeout opening the nos.lol socket. This makes relay connectivity the leading explanation in this VM. The send UI does not expose a per-message publish error, so the exact exception for the failed draft remains unconfirmed. These observations do not establish a general outage outside the VM.

## Regression coverage

The local browser test opens a signed contact card while a controlled relay
withholds history confirmation and refuses pairing and message publishes. It
checks the history warning, unconfirmed pairing, and retained failed draft.
After the relay resumes normal responses, the test retries history, confirms
the recovered pairing on the owner's browser, and verifies that the owner
receives the retried draft. The deployed endpoints were not part of this test.
