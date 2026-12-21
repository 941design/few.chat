# Verification and rollout

Tests used disposable profiles, a local strfry relay and the application's installed Marmot library. No presenter, production identity or live group was used. Run the app from `app/` with `NEXT_PUBLIC_RELAYS=ws://localhost:7777` on port 3100. Use the same value of `NEXT_PUBLIC_GROUP_REMOTE_TEXT` for Next and Playwright. The feature cases use `BASE_URL=http://localhost:3100` and `E2E_GROUPS=1`. Run the cases with one worker. The local Playwright configuration needs `--timeout=120000` for the DM setup, matching the repository groups configuration.

## Evidence

- The initial 93 tests passed. TypeScript was clean. The lint command requested interactive ESLint configuration. No configuration was added.
- The wider intermediate selection covered 1,364 tests across client, lifecycle, history, deprecation, messaging, unread and cross-tab suites. All passed. After changes, a narrower 478-test selection passed and 302 targeted persistence, unread and history tests passed after wiring the withdrawal paths. These counts overlap.
- `groupTabs.test.ts` covers an expiring preference, a disappearing requester, active draft and command protection, an account switch fence, owner approval, repeated notifications, an uncommitted reply, cleanup and evidence-based reconciliation after an interruption.
- `groups-multi-tab.spec.ts` exercises real three-tab contention, explicit and automatic transfers, no reload, waiting history, a draft round trip when the pilot is enabled, an invite link and receipt by a separate member. The pilot also exercises remote text while the owner is on the groups list. A Firefox timeout with three contenders led to re-addressing the original unexpired request on owner change.
- `dm-block-cross-tab.spec.ts` passed all four cases in Chromium. A local configuration timeout and a development-server reload during an earlier run were resolved by using the repository's groups timeout and running against a stable server.
- Sol reviewed the assembly and each substantive correction. An independent Astra pass identified an offscreen delayed message risk. The observer requires both the append-order cursor and the displayed end to intersect the viewport while focused in one snapshot. This is a read-through marker. It does not prove individual visibility of intermediate rows in a batch.

## Rollout decision

Transfer and mirrored history are on by default for capable browsers. They do not execute remote SDK mutations. The SDK lock remains authoritative, the waiting tab fails closed on a denied view check, and local actions remain available through transfer. Disabled channels retain the existing close-to-transfer fallback. In-flight operations and unsent drafts can delay a transfer. The browser lacks a reliable way to force a suspended owner to run.

The remote text pilot is off by default. A successful desktop send is insufficient evidence for default rollout. Physical mobile suspend and discard, remote signer prompts, storage exhaustion, older bundles, and real process termination at each publication boundary remain unverified. The unit interruption checks exercise the mailbox with injected failures. They do not simulate every SDK crash point. Reactions, edits, invitations and administration still use the owning tab. No full repository E2E run, deployment or device certification is claimed.

## Desktop browser results

| Configuration | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| Transfer, mirror and text pilot | 2 passed | 2 passed | 2 passed |
| Default transfer and mirror | 2 passed | Not run separately | Not run separately |

The final focused visibility correction was inspected independently and included in the default Chromium run. Desktop protocol runs preceded that last UI adjustment. The final TypeScript check passed. The configured lint command still opens a setup wizard.

In one default Chromium run with a local signer, requesting transfer took 885 ms from click to an enabled composer. Closing the owner took 367 ms from close initiation to the same endpoint. The button case included a third waiting tab. These are individual observations under different contention, not a latency distribution or a comparison with an earlier release. The Playwright case attaches both durations as `takeover-timing`.
