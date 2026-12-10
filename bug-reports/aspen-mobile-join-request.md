# Mobile group join request badge overlaps the requester's profile name

**Status** Fixed  
**Observed** December 1, 2026, on Aspen’s simulated Pixel 7 (412 × 839 CSS pixels), Forest theme.

## Reproduction

1. As Aspen, open the Aspen Grove group.
2. From a second device with the profile name Markus, request to join using the group invitation.
3. On Aspen’s phone, inspect the pending request under Members before approving or denying it.

## Observed

The “REQUESTED TO JOIN” badge overlaps the lower part of “Markus”. A clipped npub appears below the avatar. The request already contains the profile name, but the row makes it difficult to read.

![Aspen’s Members section showing the overlap in the pending request](aspen-mobile-join-request.png)

## Expected

Show “Markus” as the requester’s visible identity when a profile name is available. Omit the npub from this row in that case. At this viewport width, the full name, status badge, and Approve and Deny buttons should each have their own space.

## Verification

The browser regression test opens a real pending request at 412 × 839. Before the fix, the name extended below the top of the badge. The fixed row passed the Forest theme checks for name width, control bounds, npub omission, and click actionability for both buttons. The existing approval tests also passed.
