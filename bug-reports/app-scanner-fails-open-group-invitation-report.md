# Bug: In-app scanner fails to open a group invitation QR code

Backlog slug: `app-scanner-fails-open-group-invitation` (2026-12-06), anchor `app/src/components/QrScanFab.tsx`.

## Symptom
In the live demo the user's in-app scanner (QrScanFab -> NpubQrScanner, qr-scanner 1.4.2) did not read the
"Mushroom Lovers" group invitation QR on a physical phone. The phone's own camera app opened the same code.
The device-side failure stage (camera start vs. decode vs. routing) was not observed.

## Expected
Scanning a valid group invitation QR with the in-app scanner opens the group invitation, like the phone camera does.

## Hypotheses (Fable scoping, 2026-12-06)
1. **Decode region too small for a dense code.** qr-scanner's default scan region is the centre 2/3 of the
   min dimension, downscaled to 400 px. Invitation URLs carry a link key, so the QR is dense (version ~10+ at
   the default ECC); with the code filling the frame it is clipped or too few pixels/module after downscaling.
2. **Invite QR denser and smaller than needed.** GenerateInviteLinkModal renders at maxW 220px with default ECC (M),
   smoothing-blurred when scaled.
3. **Permission failure misreported.** qr-scanner turns some permission failures into the string "Camera not found.",
   which classifyCameraError maps to 'unavailable'.

## Reproduction plan
A Playwright spec (non-relay bucket, named outside groups-*/dm-*) launches chromium with
`--use-file-for-fake-video-capture=<y4m>` where the y4m is rendered from a real buildInviteUrl QR (with link key)
at 1280x720+. It must be red on current code at ~90% frame occupancy and green at 35% occupancy after the fix.
If current code is not red, report "mitigated, needs device confirmation".

## Impact
People cannot join a group from the in-app scanner, the advertised path.
