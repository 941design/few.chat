# Using Few groups in multiple tabs

Feasibility study and implementation plan · 2026-12-21 · baseline `bae6f72` · proposed

## Decision

Keep one Marmot client per account in a browser storage partition. Start with a visible **Use groups here** action that asks the owner to release the existing lease. Pilot **sending text from either tab** separately, using the same owner to process both tabs' requests. Keep handoff available for actions that still require a local client. This gives users a way to follow a group link without closing another window and tests the hardest part of transparent operation before expanding it.

This is feasible with the current storage API. Seamless operation depends on a responsive owner and demonstrable recovery of interrupted sends. No browser-only design here guarantees immediate service from a suspended owner. Scope is regular tabs and windows sharing an account and storage. Separate profiles, devices and unrelated relay traffic such as DMs are outside this change.

## Evidence in Few

- The [October design](../bug-reports/multi-tab-design-2026-10-15.md) and backlog entry `multi-tab-mls-cache-coherence` describe the old client. The design preferred handoff. The installed `@941design/marmot` 0.2.0-alpha.8 now provides the exclusive lease itself. [Storage](../app/src/lib/marmot/client/storage.ts) maps contention to `lease-held`. [The account loop](../app/src/lib/marmot/client/lease.ts) retries automatically. The SDK's default acquisition timeout is five seconds. A queued third tab can win the next grant. Do not promise targeted transfer on release alone.
- [AC-MT-1 through 5](../specs/epic-marmot-library-adoption/acceptance-criteria.md#multi-tab-s1--s7) explicitly require a waiting tab, forbid group store notifications, and preserve DM membership reads. [Existing browser tests](../app/tests/e2e/groups-multi-tab.spec.ts) cover close and takeover. [The existing channel](../app/src/lib/crossTab.ts) announces changes and account resets. It has no command protocol. The older assumption that all group changes already propagate is unsafe.
- [MarmotContext](../app/src/context/MarmotContext.tsx) ties session creation, membership, invitations, recovery, relay changes and device wipe to local ownership. [Group detail](../app/pages/groups.tsx) exits early while waiting. Chat needs a live group and sender. Polls, images and admin flows have their own dependencies. Setting `ready=true` remotely would enable local effects without a session.
- [Text send](../app/src/context/ChatStoreContext.tsx) prepares a canonical rumor ID, [records interrupted sends](../app/src/lib/marmot/send/interruptedText.ts), updates React, publishes and starts an asynchronous history append. A publish result can precede the local commit. The owner might be on Contacts with no chat component mounted. Extracting this operation from React and reconciling its outcomes are prerequisites for forwarding.
- [Teardown](../app/src/lib/marmot/client/lifecycle.ts) disposes the queue, listeners, history and client before closing stores. [The queue](../app/src/lib/marmot/client/fifo.ts) drops pending jobs on disposal and cannot interrupt a running one. Track admitted user operations separately. Preserve the existing callback ordering rules.

## Browser check

I bundled Few's `openAccountStores` with esbuild and used two disposable Playwright pages on one loopback origin in headless Chromium 160.0.8195.19. Both used the same synthetic account, separate module instances, real browser locks and a 350 ms test acquisition timeout. No live identities, relays or production writes were involved.

| Reproduction step | Observed |
| --- | --- |
| Open A, then B | A returned `opened`, B returned `lease-held` |
| Block A's main thread for 1.8 s, then after 100 ms send a channel ping from B and retry opening B | B still returned `lease-held` with no reply yet |
| Let A resume | B received the delayed pong |
| Close A and explicitly retry B | B returned `opened` |

This establishes storage exclusion, release and delayed messaging. It does not exercise automatic app bootstrap, relay delivery or real suspension. A separate CDP freeze attempt left the page visible with no freeze event. Require an observed lifecycle transition on supported targets before counting that case.

[Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/LockManager/request) provide mutual exclusion. [BroadcastChannel](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API) reaches listeners in the same storage partition. It provides no application acknowledgements. [Chrome's lifecycle guidance](https://developer.chrome.com/docs/web-platform/page-lifecycle-api) describes suspended tasks and possible discard. A missed heartbeat cannot authorize another writer. Never steal the lock. A timeout also cannot prove that a send failed.

## Options and tradeoffs

| Option | Value | Cost or limitation |
| --- | --- | --- |
| Cooperative handoff | Reuses the complete local UI, signer and SDK lifecycle | Startup delay and ownership changes when switching tabs |
| Owner executes typed requests | Concurrent use without rebuilding sessions on each action | Requires remote views, durable outcome reconciliation and handling stalled owners |
| Lock each operation | Short exclusive sections in principle | SDK owns a session-wide lease. Background subscriptions, history and recovery also write. This would require redesign below the UI |
| SharedWorker owns the client | Stable execution location across page navigation where supported | Requires moving React-bound startup, window storage and signer interactions across the worker boundary. Revisit only if measured owner stalls justify the migration |

## Delivery sequence

### 1. Establish the baseline and revise the contract

Run the existing multi-tab, DM block, lease, lifecycle and wipe-race suites. Record startup and handoff times with local and remote signers. Add a third tab and an independent receiving account. Inventory every live-group consumer in Groups, Contacts, join links, chat and polls. Record which require a local session, which can read persisted data, and which can use a typed operation.

Write follow-up criteria to the adoption spec. Retain AC-MT-1's local readiness and no-sweeps rule, AC-MT-2 automatic takeover and AC-MT-4 DM behavior. Amend AC-MT-3 only for the specific persisted views introduced in step 3. Extend AC-MT-5 with voluntary transfer while both tabs stay open. Keep the existing close case. Introduce independent flags for transfer, mirrored reads and remote text.

### 2. Ship cooperative handoff first

- Add a dedicated versioned channel scoped to the current account and device generation. Give each page and owner session fresh random IDs. Validate envelopes, target, request ID, expiry, version and current session. Treat origin peers as untrusted input. Never transmit signer material, SDK objects or private link keys. Ignore incompatible builds and fall back to today's notice.
- Add an explicit action to [the lease alert](../app/src/components/groups/GroupsLeaseHeldAlert.tsx), including join and invite routes, in English and German. Preserve navigation and drafts. Focus alone must never trigger a transfer.
- On request, pause competing retries cooperatively, including the outgoing owner's retry. Account for acquisitions already queued inside the SDK. Test a short bounded acquisition timeout for passive tabs. A non-target winner should yield through normal teardown while the request is current. Bound the preference window and resume normal contention if the requester disappears. Report success only when the intended tab has bootstrapped and holds the lease.
- The owner stops accepting new work, allows in-flight work to settle and refuses transfer during wipe, migration or unresolved critical writes. Use the existing lifecycle stop and disposal path. The recipient reconstructs its own signer and client. If the owner cannot respond, show a waiting state and the option to close the original tab. Never force release or replay the user's action automatically.

**Exit test** — A creates a group, B takes over without closing A, B accepts a membership change or invitation, A takes back control and sends, and a separate member decrypts the message. Verify no duplicate sweeps, no draft loss, no ping-pong and recovery when the requester closes mid-transfer.

### 3. Mirror a read-only group thread

Expose separate capabilities for viewing persisted history, requesting text sends and owning the client. Load the account's overlay and authorized thread history without calling live group methods. Publish scoped invalidations after committed changes. Re-read on initial mount, focus, resume and owner change to repair missed notifications. Guard asynchronous reads against account changes, deletion, departure and group recreation. Clear obsolete views immediately on invalidation. Leave sweeps and SDK callbacks with the owner.

Audit unread handling in [chatHandler](../app/src/lib/marmot/handlers/chatHandler.ts). The owner's active group alone cannot describe what the user read elsewhere. Send explicit read-through markers for visible focused threads, bound to the last displayed message. Test two different visible groups, hidden tabs, own sends, missed notices, member removal and account reset. Keep unsupported controls clearly labeled with the handoff action.

### 4. Pilot text requests with both tabs open

Extract a session-owned text operation callable locally and remotely even when the owner has no mounted thread. Both paths use the same ordering, eligibility checks and SDK recovery. Revalidate account, device generation, group incarnation, membership, deprecation and ownership at execution. Keep the owner responsible for canonical IDs and optimistic-to-persisted reconciliation.

Use a channel notification containing a request ID only. Prototype an account-scoped IndexedDB request record with bounded retention, cleanup on reset and explicit review of draft plaintext exposure. Do not add a second long-lived message archive. If extra plaintext persistence is unacceptable, stop at handoff until a suitable transport is validated.

1. The initiating tab records a unique intent and displays a pending bubble. Repeated notifications reuse the ID.
2. The owner claims it transactionally, prepares once and durably associates the request with its rumor ID and SDK operation reference before publishing. If tracking fails, decline remote execution.
3. Distinguish accepted, published, persisted, failed and unknown outcomes. Notify readers after commit. Reconcile pending bubbles by ID. A local append failure after publication requires history repair, never a new publish.
4. On restart, reconcile against existing interrupted-text recovery and SDK outcomes before processing requests. Verify which outcomes survive a crash and when the SDK forgets them. If ambiguous, show delivery unknown and prohibit automatic resend. Expire unclaimed work so an abandoned draft cannot send later.

**Go/no-go** — Kill the owner before claim, after preparation, during publish, after relay acceptance and before history commit or reply. Drop and duplicate notifications. Send identical text concurrently. Check independent peer receipt, canonical IDs and eventual agreement in both tabs. Require no duplicate publication caused by request retries, no false success and no silently lost pending state. If SDK recovery cannot support these checks, keep remote sends disabled.

### 5. Expand by action and roll out

Test Chromium, Firefox and WebKit plus real mobile backgrounding, restored pages, offline owners, disabled channels, storage exhaustion, older tabs and signer prompts. Measure transfer time, request latency, ambiguous outcomes and duplicate events using content-free counts and timings. Compare against step 1 before enabling by default.

Add reactions, edits, polls and images separately, then invitations, join requests and admin operations. Each needs its own permission, stale-target, cancellation and retry tests. Retain local ownership for signer changes, relay rebuilds, destructive reset and migration. Remove the blanket warning only where the current action genuinely works. On rollback stop admitting new requests, reconcile outstanding outcomes, then restore the existing waiting UI and automatic takeover. Keep the SDK lock unchanged throughout.
