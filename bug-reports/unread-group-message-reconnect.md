# Unread group notification and message visibility after reconnect

The reported symptom is a red **Groups** badge that indicates an unread message, followed by a group chat that does not show the message body. The missing body did not reproduce in the live simulator on 2026-12-06. These checks used deployed few.chat with the MacBook relay as the sole configured relay and separate Pixel 7 browser profiles.

## Reconnect across a membership change

1. Open a three-member group on Aspen's and Coral's devices. Leave Brooke on Profile.
2. Submit an invitation-link request from a fourth test account. Take Brooke offline before Aspen approves it.
3. Approve the request on Aspen. Wait until Aspen and Coral see four members.
4. Send a uniquely identifiable group message from Coral. Verify that Aspen receives it while Brooke remains offline.
5. Bring Brooke online without leaving Profile. Observe the **Groups** badge, then open the group and check the member count, message body, and final badge.

**Expected.** Brooke catches up with the membership change and can read the message after reconnecting. The unread badge clears when she opens the group and reads the new activity.

**Observed.** Brooke already had a badge count of 1 before going offline, and it stayed at 1 while offline. After reconnecting on Profile it reached 2. The group list showed four members and the new message preview. The full message body was visible in the group as soon as it opened. The badge briefly still showed 2, then cleared. This run did not attribute the existing count of 1 to a specific event.

## Other variants exercised

- With Aspen on Contacts and Brooke on Profile, a message from Coral raised both badges from 0 to 1. Both chats showed the message on opening, and both badges cleared.
- With Brooke offline on Profile and no membership change, her badge stayed at 0 until reconnecting. It then showed 1. The message was visible on opening the group, and the badge cleared.
- With an unread count of 1, close Brooke's tab and open Profile in a new tab in the same browser profile. The badge returned after about a second. The message was visible on opening the group, and the badge cleared.
- While Brooke was on the group list, sending two messages raised the group badge to 2 while the card still previewed an older message. Both new bodies were visible on entering the chat.

## Group card preview fix

The browser regression reproduced the stale preview with the Groups list open.
The unread count increased while the card continued to show the previous
message. The card now rereads the preview after a persisted group chat change.
The test checks the new preview, the full message on opening the group, and
the cleared unread count. The original missing-body report remains unconfirmed.
