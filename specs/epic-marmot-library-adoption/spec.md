---
arch_debate: false
---
# Adopt @941design/marmot — replace the hand-rolled Marmot group flow

**Status**: pre-implementation (2026-11-17) — design decisions ratified by Fable decider

## Problem

Few's MLS-on-Nostr group feature is built directly on a git fork of
`@internet-privacy/marmot-ts` plus a git fork of `ts-mls`. Around that thin
library the app hand-rolls nearly all of the protocol plumbing:

- relay transport (`NdkNetworkAdapter`, raw-WebSocket publish)
- the kind-445 group subscription (historical fetch, live subscription, seen-id LRU, `since` skew margin)
- epoch and fork resolution with a future-epoch buffer (`epochResolver`)
- a write-ahead rumor journal (`rumorJournal`) plus an ordered, deduplicating dispatcher (`applicationRumorDispatcher`) for at-most-once handler delivery
- Welcome intake, join locks, the processed-gift-wrap set and stale-Welcome replace (`welcomeSubscription.ts`, 1.9k lines)
- the key-package lifecycle (`keyPackages.ts`, startup relay cleanup) and the relay-list publish (kind 30051)
- three copies of a `sendRumorSafe` workaround for staged proposals
- a leave protocol (kind-13 leave_intent → admin auto-commits Remove, pending-removal store, tombstones)
- decline (kind-21063 DM → sponsor Remove commit)
- metadata commits (rename, grant admin, cancel invitation)
- MLS-state persistence (`groupStorage` backends)

`MarmotContext.tsx` (3.1k lines) is the composition root for all of this. The
total is roughly 14.6k lines in `app/src/lib/marmot` plus the context.

`@941design/marmot@0.2.0-alpha.6` is a full Marmot client that owns all of
the above. It has:

- the account-scoped `createMarmotClient`
- client-owned group (445) and inbox (1059) subscriptions
- a durable intent/confirm pipeline with fork rewind
- a native Welcome / pending-invitation / accept / decline model
- native `leave`, `removeMember`, `setAdmins`, `rename`
- automatic key-package rotation
- per-account IndexedDB storage
- cryptographic sender binding of application rumors (inner `pubkey` must equal the MLS-authenticated sender; forged authorship is dropped)
- a durable, ordered, at-least-once `HistoryBackend` seam idempotent by kind-445 event id

The hand-rolled flow duplicates the library, carries known defects (e.g. the
impersonation exposure in `security_group_message_impersonation`, the
unload-loses-consumed-rumor race), and pins us to two git forks.

Source: owner request 2026-11-17 ("conduct a large refactoring replacing the
hand-rolled marmot group flow"; pre-alpha, no backwards compatibility, no dead
code or alternate/migration paths left behind). Reference consumer manifest:
`package.json.copy` (notestr).

*Success signal: `app/` has zero imports of `@internet-privacy/marmot-ts` or
`ts-mls`. Every MLS protocol operation goes through `@941design/marmot`. `make build` passes on the final tree, the
full `make test` gate (unit + `make test-e2e-all`, whatever its post-run count) passes, and CLAUDE.md test counts match.*

## Solution

Rebuild the group feature as a thin **app-domain layer over one
`MarmotClient` per signed-in account**:

1. **Client bootstrap module** (`app/src/lib/marmot/client/`). It builds the
   client from the app's signer, a nostr-tools `SimplePool` transport, and the
   library's IndexedDB storage. Then it attaches listeners, loads groups
   (`groups.list()`, which starts per-group sync), starts the inbox, keeps a
   last-resort key package published, and publishes the app's kind-10050
   inbox-relay list. It disposes and closes stores on sign-out or signer change.
2. **Inbound = an app `HistoryBackend`**. Accepted group application messages
   reach the app only through a persistent IndexedDB-backed `HistoryBackend`.
   Its `append` routes each rumor to the existing app-domain handlers (chat,
   reactions, delete/edit, polls, profile, profile-request, announcements)
   idempotently by event id. Its `withdraw` retracts what a fork rewind
   abandoned. The library's durable, ordered, at-least-once delivery replaces
   `rumorJournal`, `applicationRumorDispatcher`, `epochResolver` and the
   hand-rolled 445 subscription. Sender identity is
   `HistoryEntry.orderingKey.account` (MLS-authenticated, already bound to
   `rumor.pubkey` by the library). Message stores update from the history sink; `group.onNotification` drives only member, admin, name and disband resync (D13).
3. **Outbound = one `sendGroupRumor(group, kind, content, tags)` helper**
   building canonical rumors and calling `group.send({type:'application', rumor})`.
   It replaces the three `sendRumorSafe` copies; the library queues sends
   behind staged proposals itself. Own messages return through the history
   sink and reconcile the optimistic row by `rumor.id`.
4. **Native group operations**:
   - create: `groups.create(name)`
   - invite: fetch the invitee's kind-30443 key packages, then `group.invite`
   - accept / decline: `invitations.*`; the sponsor uses a verified decline candidate to clean up the original admission with `removeAdmission`
   - leave: `group.leave`, with app eligibility kept (last member abandons, last admin blocked)
   - remove member and cancel invitation: `removeMember`
   - grant admin: `setAdmins`
   - rename: `rename`
   - removal notice: on `groupRemoved` (and a startup check for any listed group whose `members()` lacks the own account, since `groupRemoved` is at-most-once), run the app's local group purge ("abandon": library `group.abandon()` plus app-side group data removal) and update the UI
5. **Non-group gift wraps** the old Welcome listener also handled (join
   requests, pairing-ack) move to `extensions.registerInboxHandler(kind, …)`
   or the existing NDK DM listener (Decision D7). The library owns the
   kind-1059 inbox for Welcomes and declines.
6. **Delete** every superseded module, store, localStorage key, test and
   `__fewTest` hook. Pin exact versions and drop both git forks from
   `package.json`.

## Scope

### In Scope
- Dependencies, pinned exactly:
  - add `@941design/marmot@0.2.0-alpha.6`, `@941design/marmot-engine@0.2.0-alpha.0` (exact direct dep: it defines the stored format and provides `createInboxRelayListEvent`) and `@941design/nostr-events@0.2.0-alpha.1`
  - pin `nostr-tools@2.23.3` to match marmot-engine's exact pin, so one copy is shared by the app and `@941design/*` (applesauce-core keeps its own nested copy)
  - remove `@internet-privacy/marmot-ts`, `ts-mls` and any `@hpke/*` / `@noble/post-quantum` deps that only they needed
  - update the `next.config.mjs` swc-loader include list: add the `@941design/*` packages and keep `/node_modules\/ts-mls/` (the engine's aliased ts-mls fork still needs it)
- Client bootstrap, transport (SimplePool), signer adapter (app `EventSigner` → nostr-events `Signer`), storage (IndexedDB backend), lifecycle (sign-in, sign-out, signer-mode change), multi-tab lease handling.
- Key packages via `client.keyPackages` (kind 30443 only) and an app-published kind-10050 inbox-relay list replacing kind 30051.
- Inbound pipeline via app `HistoryBackend`; `HistoryBackend.withdraw` retraction; own-send reconciliation.
- Outbound helper used by chat, reactions, delete/edit, polls, image messages, call notices, profile exchange, announcements.
- Media encrypt/decrypt via `group.encryptMedia` / `group.decryptMedia`.
- Invitations: invite, pending list and UI, accept, decline, auto-accept correlation for outbound join requests / invite links (D8), pre-join preview (D3), deny layer and caps (D14).
- Membership/admin ops: leave + eligibility, remove member, cancel pending invitation, grant admin (setAdmins), rename, removed-by-admin handling, disbanded/fenced surfacing.
- Relay backup (kind 30078): drop group-scoped sections and seed-phrase/relay group recovery (Decision D5).
- `MarmotContext` rewritten as a thin provider over the bootstrap module, keeping the `useMarmot()` consumer surface. Fields with no consumer or no remaining meaning are removed.
- Rewrite or delete every unit test coupled to removed internals. Update e2e helpers and specs whose assumptions change (store names, `__fewTest` hooks, behaviours changed by a decision below), subject to the test-removal rule:
- **Test-removal rule.**
  - An e2e spec may be deleted only when a decision removes its behaviour: `groups-blackout-guard` (fork-specific) and the pending-removal assertions in `groups-admin`.
  - These specs are rewritten against the new behaviour, not deleted: `groups-leave-intent`, `groups-leave-purges-mls-state`, `groups-rumor-reload-atomic`, `groups-accept-reload-atomic`, `groups-invitation-preview`, `groups-dispatch-isolation`, `groups-seed-phrase`, `groups-seed-recovery`, `groups-backup-restore-outcomes`, `groups-reinvite-after-leave`, `groups-reinvite-after-removal`.
  - Every other e2e spec keeps its assertions; only helpers, store names and hooks change.
  - Behavioural unit suites (handlers, persistence, polls, profile, join-request, leave eligibility, unread) are re-pointed, never deleted.
  - `handlersRumorPubkeyBoundary` is re-expressed against the new handler signature.
  - The run report lists every deleted test file with the decision that justifies it.
- Docs: `docs/behavior/` topics touched (groups, profiles-and-identity, backup-and-recovery, notifications-and-unread, contacts-and-direct-messages where the inbox split shows); a new ADR superseding ADR-012's fork mechanism and ADR-003's marmot-ts-specific claims (D16); CLAUDE.md e2e test counts if they change.

### Out of Scope
- 1:1 direct messages (NIP-17 over NDK), calls signalling (kind 21059 over NDK), contact pairing protocol, walled-garden logic. These are kept as-is, except where they read group membership; that read moves to the new API.
- Multi-device enrolment UX (`client.devices.*`), beyond what Decision D5 requires.
- Group disband initiation (library is receive-only), group avatars, relay-list editing per group.
- Re-homing the DM/contacts reactivity counters (`knownPeersRevision`, etc.) out of `MarmotContext`. They stay where they are.

## Design Decisions

Ratified by a Fable decider 2026-11-17 (D1 ratified, D2–D12 amended, D13–D16 added). Items marked **[HR]** change user-visible behaviour or product policy and are listed for human review at the end of the run (see `## Deferred Human Review`).

- **D1 Transport.** Use the shipped `createSimplePoolNetwork({pool}).asTransportContract()` over an app-owned nostr-tools `SimplePool` scoped to the marmot client. No hand-written NDK `TransportContract`. NDK stays for DMs, calls and backups. `verifyEvents` defaults on, so pass no `verifier`.
- **D2 Signer [HR].** Adapt the existing applesauce `EventSigner` via `fromForeignSigner` (`APPLESAUCE_SHAPE`). Use `budget:{policy:'none'}` for nsec and a timeout budget for NIP-07/NIP-46.
  - NIP-46 sessions request the union of `permissions.toNip46Perms()` and the app's own kinds (`sign_event:0`, `20602`, `30078`, `10050`); 443, 444, 445, 1059, 10051 and 30051 are dropped. A stored session granted the old set is discarded and the user reconnects.
  - The mutation-gated logic (D11) is the app's budget/permission selection and nip44-unsupported detection, not `fromForeignSigner` itself.
  - A signer without `nip44` makes group features `unsupported` (existing state plus an i18n string), with no fallback path.
  - The secure-context gate stays.
- **D3 Pre-join preview [HR].** After a `delivered`/`retryable` invite outcome, the sponsor sends a gift-wrapped invite-context rumor (`extensions.sendInboxRumor`, new app kind, not 21063) with content `{groupId, name}` only.
  - The invitee accepts it only when its `pubkey` is the invitation's `sponsorAccount` or one of its `sponsors`.
  - The stored name is keyed by groupId+sponsor, length-capped, and rendered as untrusted text.
  - The invitation card updates live in either arrival order and shows a generic label when no context arrived. There is no retry or resend machinery.
  - The invite-context kind is **21064** (not 4460–4462 or 21059–21063).
  - Contexts with no matching invitation are held, at most 8 per sender and 64 in total (oldest evicted), for 7 days. A held context is validated against `sponsorAccount` when the invitation arrives and dropped on mismatch.
  - The stored context is deleted on accept, decline and expiry. 'Expiry' means the 7-day limit or the invitation leaving `invitations.pending()`.
- **D4 Multi-tab [HR].** The tab holding the account's Web-Lock lease runs the client. Other tabs wait on the lease (retrying `openForWrite` on `lease-held`) and show group features as "active in another tab" (i18n).
  - A tab without the lease reports `ready:false` and runs no membership-derived sweep (walled-garden purge, known-peers maintenance, invite-expiry or profile-request sweeps) and no group write.
  - A waiting tab acquires the lease automatically when the holder closes, without a reload.
  - Cross-tab store-changed sync for group data is removed; DM, contacts and block cross-tab sync are unchanged.
  - A waiting tab resolves `whenReady()` as soon as the lease outcome is known and exposes `groups` read-only from the overlay store, which the lease-holding tab keeps current. DM gating and known-peers reads work unchanged in every tab; only group writes and membership-derived sweeps are lease-bound.
- **D5 Backup / recovery [HR].** Drop `groupStates` and every group-scoped section (`groups`, `memberProfiles`, `chatMessages`, `inviteLinks`) from the kind-30078 backup payload, which then carries settings and own profile only.
  - A recovered or new device has no groups and rejoins by invitation or invite link.
  - The restore code for those sections is deleted. A backup still containing them is read, ignoring them.
  - No `groups.restore` snapshot seam is adopted.
  - Rewrite `groups-seed-phrase`, `groups-seed-recovery` and `groups-backup-restore-outcomes`; update `docs/behavior/backup-and-recovery.md`.
- **D6 Message withdrawal [HR].** `HistoryBackend.withdraw` (fork rewind) removes other members' withdrawn content (chat rows, reactions, poll events, delete/edit signals) and re-renders.
  - A withdrawn own chat message, or an own send whose branch was abandoned (incl. after `groupBranchSwitched`), returns to the optimistic row's existing failed/retry state. It is not deleted and not auto-resent.
  - Withdrawn own reactions, votes and edit/delete signals are dropped.
  - Unread counts are recomputed after a withdrawal.
  - Effects already emitted (bell, known-peers, follow-up sends) are not undone. There is no user-facing notice.
  - Detection: an optimistic own row goes to failed/retry when (a) `send()` rejects, (b) `intentFailed` names its group and the row is unconfirmed, (c) `groupBranchSwitched` fires for its group while it is unconfirmed, or (d) it is still unconfirmed 60 s after `send()` resolved. A later sink arrival with the same `rumor.id` still confirms it. Triggers (b)–(d) never downgrade a row already confirmed through the sink; only an explicit sink `withdraw` of an own entry moves a confirmed row to failed/retry (AC-WDR-2).
- **D7 Inbox split.**
  - Join requests and the D3 invite context are claimed with `extensions.registerInboxHandler` on the library inbox. Handlers persist and return; no account-scope calls.
  - Join requests are sent with `extensions.sendInboxRumor`.
  - Handlers take the sender only from the delivered `rumor.pubkey` (the library binds it to the seal pubkey) and dedupe by `rumor.id`.
  - Pairing-ack moves from the deleted `welcomeSubscription.ts` to the existing NDK DM listener, which silently skips kinds it does not own (444, 4460–4462, join request, invite context).
  - Native decline kind 4462 replaces decline DM kind 21063. The sponsor subscribes to `declineCandidate` and scans `invitations.declineCandidates()` at startup.
  - The sponsor records `inviteeRef → pubkey` at invite time. An actionable candidate with current eligibility can schedule admission-scoped cleanup outside the listener, after `await group.synced()`. The sponsor uses `cleanupDisposition` to recover interrupted submissions and announce its own confirmed cleanup. The app retains the notice checkpoint while that confirmation remains revisable. Each handoff requires current proof of the original cleanup. After uncertain delivery or withdrawal, a replacement carrier keeps the same logical notice ID. Receivers show one decline per authenticated sponsor and notice ID while a carrier remains.
- **D8 Join requests.** Keep the app protocol (invite-link nonce, requester name/avatar inside the gift wrap, mute, dedup). Approve by key-package fetch (D10) plus `group.invite`.
  - No `keyPackages.offer` and no `expectWelcome`.
  - Auto-accept correlates the authenticated sponsor and sponsor-claimed group name with one unexpired outbound join request. Bind consent to the exact Welcome before calling `invitations.accept(id)` outside the listener frame. Consume that consent after `invitations.outcome(id)` confirms the exact Welcome joined. Reconcile existing bindings at startup, including when the Welcome has left `pending()`. On recovery, retry accept for the exact pending Welcome or resume its existing SDK join if it is joining. Each path rechecks the consent for that Welcome, group and sponsor. One outbound consent can yield at most one durable adoption.
  - A requester whose account already holds a leaf in the group: approval is a no-op success. The request is marked approved and consumed, no `group.invite` is issued, and no error is shown.
  - `sendInboxRumor` persists and retries nothing, so a join request with outcome `retryable` or `failed` shows the existing send-failure state.
- **D9 Leave [HR].** `group.leave()` replaces leave_intent, admin auto-commit, the pending-removal store, tombstones and the left-group sweep.
  - The UI removes the group at once and runs `leave()` in the background, with no durable "leaving" marker; a reload mid-leave shows the group again and the user can leave again.
  - `leaveTimeoutMs` is 10 000 and `removalSettleMs` 5 000, so a leave finishes within 15 s. The rewritten leave specs wait for the library group to be gone (polling `groups.list()` through a `__fewTest` hook) before reloading or re-inviting.
  - If `leave()` rejects or times out (other than `last-admin`, which is pre-checked), the group is restored to the list with the existing leave-failed i18n toast.
  - The kind-9 "left" announcement is sent first with a bounded wait and soft-fails.
  - Eligibility stays app-side: the last member abandons, and the sole admin is blocked (matches the library's `last-admin`). The leave-guard twin-read discipline moves onto library accessors.
  - `getPendingRemovals` and its UI are removed.
- **D10 Invitee key-package fetch.** Use `transport.requestWithDeadline` on the union of the invitee's kind-10050 relays, kind-10002 write relays and our defaults, filter `{kinds:[30443], authors:[pk]}`. Order the results by `created_at` descending (tie: lower event id) and call `group.invite([candidate])` with exactly one event. On `invalid-options` try the next candidate; report 'no usable key package' when all are exhausted. Never pass more than one event per invitee (the library adds one leaf per event and rejects the whole call on any invalid one).
  - "No key package found" is decided on EOSE or deadline.
  - `keyPackages.observe` is not used.
  - This preserves the fix in commit aa39de3 (invitee-advertised relays).
- **D11 Mutation gate.** Concurrency 1, on the new pure modules only: history backend, send helper, signer adapter, key-package lookup, leave eligibility, kind registry, invite-context handler. Bootstrap wiring, React context and deleted modules are not audited.
- **D12 Kind registry.**
  - App rumor kinds stay: 0, 5, 7, 9, 10, 11, 12, 30.
  - App inbox kinds: 21059 join request, 21060 pairing ack, 21061/21062 DM profile, and the new invite-context kind.
  - Library-reserved kinds come from `RUMOR_KINDS`, not literals.
  - 13 and 21063 are listed as retired and not reusable.
  - The import-time collision check covers all of the above.
- **D13 Inbound seam and own echo.** Message-type store bumps are driven from handler completion inside `HistoryBackend.append`/`withdraw`. `onNotification` drives only members, admins, name and disband resync; the two are independent and may race.
  - An own message arriving through the sink is the confirmation: it reconciles the optimistic row by `rumor.id` and raises no unread or bell.
  - This replaces dispatcher-level own-send suppression (AC-AR-22) by design.
  - Roster and admin gates inside handlers read the live library accessors (`group.members()`, `group.admins`), never the overlay.
- **D14 Deny layer on the library inbox.** ADR-008 is re-applied on the new path.
  - A pending invitation, invite-context rumor or join request from a blocked peer is dropped; invitations use `decline(id,{declineRumor:false})`.
  - The 256 total / 8 per-inviter caps are kept by silently declining the excess; retention is trusted-sponsor-first (own account or ever-known peer, incl. contacts), and stranger invitations expire after 14 days.
  - `invitations.pending()` is the only pending store; `lp_pendingInvitations_v1` is deleted.
- **D15 Run sequencing.**
  - Story 1 ends with a bundling proof: `make build` green, plus a temporary relay-bucket spec `groups-library-smoke.spec.ts` that creates a group and observes its own message through the history sink, via a dev-only `__fewTest` hook. The spec also exercises the library assumptions (A1–A3) for `append`, including a thrown-failure retry, and for `withdraw`. Both are deleted in the last story. If the proof fails, the run aborts with the old flow intact.
  - Stories 2–5 build the new modules beside the old flow, unwired, gated by typecheck and unit tests.
  - One cut-over story switches `MarmotContext` to the new stack. It is followed by a checkpoint subset (`groups-lifecycle`, `groups-welcome`, `groups-pull-only-invitation-accept`, `groups-pull-only-invitation-decline`, `groups-leave-intent`, `groups-remove-member`, `groups-dispatch-isolation`, `dm-walled-garden-group-member-allowed`). The subset is a dev aid, not a pass.
  - Deletion, docs and ADR follow. The end gate is `make build` plus `make test`.
  - The run tags the pre-run commit `pre-marmot-library-adoption`. If the end gate is not green when the remediation budget is spent, the run stops, reverts nothing, and reports the failing specs.
  - The final tree has no old code; coexistence is allowed only between stories inside this run.
- **D16 ADR disposition [HR].** A new ADR supersedes ADR-012's fork mechanism but keeps its handler rule: the sender comes only from the authenticated account, never `rumor.pubkey`. It reaffirms ADR-003 for app-level rev-clock mutations and supersedes only ADR-003's marmot-ts-specific claims. The "never `rumor.pubkey`" rule covers group (history-sink) handlers; inbox handlers use the seal-bound `rumor.pubkey` (D7). `own-change-lost` for a rename or admin grant is logged and the view refreshed, with no user notice.
- **D17 Inbox relay list [HR].**
  - The app publishes kind 10050 listing exactly the user's configured relays, and only when the account has none or the existing one carries the app's `client` tag. A foreign 10050 is never overwritten; its relays are used.
  - On relay-settings save, the app republishes 10050 where permitted, disposes and rebuilds the client with the new defaults, and rotates each listed key package so one exists on the new relays. This replaces `republishDiscoverability`.
  - `getBackupRelays` stops reading kind 30051 and uses the configured relays.

## Deferred Human Review

Decisions the run makes on Fable's authority, for the owner to confirm or reverse after the run:

1. D5: seed-phrase/relay recovery no longer restores groups, group chat excerpts, member profiles or invite links.
   - Co-members known only through groups are not DM-reachable after recovery until the member rejoins a group with them.
   - A recovered member's old leaf can only be cleared by removing and re-inviting the member (`removeMember` removes every leaf of the account).
   - A recovered sole admin cannot administer the group.
2. D4: group features run in one tab per account; other tabs show "active in another tab".
3. D6: messages may disappear after a fork rewind without notice; own withdrawn messages return to failed/retry.
4. D3: new gift-wrapped invite-context kind. The invitation card shows a generic label until it arrives and never shows the description or admins pre-join.
5. D9: leave is immediate in the UI but the group can reappear after a reload mid-leave; the pending-removal indicator is gone.
6. D2: NIP-07 extensions without `nip44` lose group features; bunker sessions need the library's permission set.
7. D7: two kind-1059 subscribers each decrypt every gift wrap, doubling remote-signer decrypt calls.
8. D16: a rename or admin grant lost to a fork is not surfaced to the user.
9. Non-goals: ~~existing local groups are wiped~~ existing local groups become deprecated (read-only, history kept, recreatable; amendment 2026-11-25, `specs/epic-marmot-migration-robustness/`); old builds cannot interoperate. Orphaned legacy IDB stores and localStorage keys on existing devices are left inert; no cleanup code ships.
10. ~~An incompatible library store (`storeIncompatible`) silently deletes all local groups and their history.~~ Superseded 2026-11-25 by `specs/epic-marmot-migration-robustness/`: an incompatible store deprecates the account's groups (history kept) and a tab behind the published build refuses the wipe.
11. D17: Few publishes the account's global kind-10050 inbox list (only when absent or app-tagged); a foreign list is respected, never overwritten.
12. D3/D6/D9 fixed numbers (8/64/7-day context cap, 60 s own-send confirmation timeout, 10 s leave + 5 s settle) were chosen by the run.

## Technical Approach

### Bootstrap (`app/src/lib/marmot/client/`)
Startup sequence:

```
signer (adapter)
  → createIndexedDbStorage().openForWrite(pubkey)   [lease]
  → createMarmotClient({signer, budget, transport, stores,
       relays:{defaults: user relays, mode:'discover'}, history: appHistoryBackend})
  → client.on(groupRemoved | inboxDisposition | declineCandidate | cleanupDisposition
              | groupJoined | intentFailed | storeIncompatible | groupBranchSwitched)
  → registerInboxHandler(joinRequestKind 21059, …), registerInboxHandler(inviteContextKind 21064, …)
  → await client.groups.list()
  → per group: group.onNotification(...) and group.observeAvailability(...)
  → await appHistoryBackend.sweep()   (non-fatal; untouched groups only)
  → await client.inbox.start()
  → ensure key package (count() === 0 → create({lastResort:true}))
  → ensure kind-10050 published
```

On `storeIncompatible` (amended 2026-11-25 by epic-marmot-migration-robustness, see AC-WIPE-1): after a passing published-build check, deprecate every overlay row of the account (keeping name, members and history) and clear only library-dependent state, then run `stores.account.wipe({reason:'incompatible'})`, then reinitialise. `clearAllGroupData` is used only for explicit wipes. This happens at most once per page load; a second occurrence sets `unsupported`.

At every startup, overlay groups owned by the signed-in account that are absent from `groups.list()` and not deprecated are purged through the same path; claimed pre-adoption groups are kept as deprecated rather than purged (amended 2026-11-25, AC-WIPE-2).

After `groups.list()` and before `inbox.start()`, a sweep re-dispatches history rows still marked `dispatched:false` for groups not yet touched; the sink also recovers a group's undispatched rows on its first touch of that group, so recovered rows always precede newer entries (see Inbound, AC-HIST-7).

Teardown is `client.dispose()` followed by `stores.close()`.

### Inbound
The app `HistoryBackend` is backed by one idb store
(`few-group-history:<pubkey>`, one IndexedDB database per account, keyed `${groupId}:${eventId}`), honouring the repo's
`idb-keyval update()` ban.

- **`append`** writes `{entry, seq, dispatched:false}` (a no-op if the row exists), runs the handlers, then sets `dispatched:true`. A repeated `append` for a row with `dispatched:false` re-runs the handlers; with `dispatched:true` it returns. Handlers receive `{groupId, eventId, rumor, sender: orderingKey.account}`, must be idempotent, and throw on durable failure so the library retries. The whole call must settle within 10 s. After the library's 5 attempts, the row stays `dispatched:false` for the startup sweep.
- **`withdraw`** deletes the entries and invokes the handlers' retract path.
- **`list`** returns entries ordered by `seq`, a per-group monotonic counter assigned at first append. Tests seed rows out of key order, because idb Map mocks return insertion order.
- **`purge`** deletes the group's entries.

Handlers must not call account-scope client ops synchronously. Follow-up sends
(profile-request responses, announcements) are queued fire-and-forget outside
the backend call.

### Outbound
`sendGroupRumor` computes the rumor id with nostr-tools `getEventHash`, sets
`pubkey` to the own account, and calls `group.send`. Chat's precomputed
canonical id (AC-AR-21) is kept, so the optimistic row and the echoed row
share an id.

### Files to delete (non-exhaustive, the planner confirms)
- `NdkNetworkAdapter.ts`, `welcomeSubscription.ts`, `epochResolver.ts`
- `rumorJournal.ts`, `applicationRumorDispatcher.ts`
- `keyPackages.ts`, the state/key-package backends in `groupStorage.ts`
- `pendingRemovalStorage.ts`, `leftGroupTombstones.ts`, `staleLocalGroup.ts`, `staleReplaceMarker.ts`, `replaceTeardown.ts`
- `membersChangedSync.ts`, `inviteeKeyPackageLookup.ts`, `relayRequest.ts` (if only KP lookup)
- `grantAdminImpl` / `renameGroupImpl` / `cancelInvitationImpl` / `leaveGroupImpl`, collapsed into thin calls with app policy kept
- the pairing-digest block in `MarmotContext`, the `discoverable` state, unused key-package helpers
- localStorage `lp_processedGiftWraps`, `lp_keyPackageSlot_v1` and `lp_pendingInvitations_v1` (`invitations.pending()` becomes the only pending store, D14)
- group-scoped sections of the kind-30078 relay backup and their restore code (D5)
- the kind-30051 relay-list publish and the kind-21063 decline DM path
- the `few-groups-state`, `few-keypackages`, `few-rumor-journal`, `few-pending-removals` and `few-left-groups` stores

### Constrained by ADRs
- ADR-012 (sender binding in the fork): superseded. The library binds `rumor.pubkey` to the MLS-authenticated sender natively.
- ADR-003 (LWW metadata mutations): reaffirmed for app-level rev-clock mutations; only its marmot-ts-specific claims are superseded (D16).
- ADR-002 (pull-only invitations): preserved. Unexpected Welcomes land in `invitations.pending()`, not auto-joined.
- ADR-007 (gift-wrapped 1:1 profile exchange) and ADR-008 (block layer): preserved.
- ADR-010 (remove member admin-only): preserved; the library enforces admin-only removal.

## Constraints

- **Privacy invariant (CLAUDE.md, non-negotiable).** No event published by the new client path may carry nickname, avatar or other profile metadata outside MLS application rumors or NIP-59 gift wraps.
  - Kind 0 is never published.
  - Kinds 30443 and 10050 carry no profile data.
  - The invite-context rumor carries `{groupId,name}` only, via `sendInboxRumor`.
- The repo-wide `idb-keyval update()` ban applies to all new storage code.
- Next 14 static export: everything is client-only. Dynamic data stays in query parameters.
- All new user-visible text goes through `i18n.ts` (en and de).

## Assumptions (library behaviour, verified by the story-1 smoke spec)

- **A1.** `HistoryBackend.append` is retried on throw or timeout (10 s) up to 5 attempts, then given up silently. Delivery is at-least-once and per-group ordered. (Source: `history/index.d.ts`.)
- **A2.** `withdraw` is called with the kind-445 event ids of messages a rewind abandoned.
- **A3.** Own application messages are delivered through the sink after confirmation. An own send whose branch was abandoned before its publish was acknowledged (never confirmed) is never delivered and never withdrawn (S6 adds the deterministic test, using an outbound publish hold). Observed in S1 (A2 harness): an own message already confirmed by publish ack on a branch that later loses a fork IS withdrawn through the sink; D6/AC-WDR-2 apply (failed/retry, not deleted).

## Acceptance Criteria anchors

The planner expands these into `acceptance-criteria.md`. Every behavioral AC must name an output, state change, emitted event content or raised error; a stub or no-op must fail it.

- **AC-OWN-1 (D13).** After a member sends a chat message and the sink echo arrives, exactly one row with that `rumor.id` exists, and unread count and bell are unchanged.
- **AC-FORGE-1.** A group rumor whose inner `pubkey` differs from the MLS sender is never rendered. Tested with two clients against the real library.
- **AC-WDR-1 (D6).**
  - After `withdraw`, another member's chat row, reaction and poll event are gone and unread is recomputed.
  - An unconfirmed own row goes to failed/retry under each of the four detection triggers, and is never auto-resent.
- **AC-IDEM-1.**
  - Replaying `append` for a dispatched event id produces no duplicate row or side effect.
  - Re-appending an undispatched row re-runs the handlers.
  - `list` returns rows in `seq` order.
- **AC-BLK-1 (D14).** An invitation, invite context or join request from a blocked peer yields no pending entry and no bell. The invitation is declined with `declineRumor:false`.
- **AC-CAP-1 (D14).** Excess invitations are declined silently; trusted sponsors are retained first, stranger invitations expire after 14 days, and a stranger flood cannot displace a trusted invitation.
- **AC-AUTO-1 (D8).** Bind one matching Welcome to each authorized send. Consume it once its durable outcome confirms adoption. A non-matching invitation stays pending.
- **AC-LEAVE-1/2 (D9).**
  - The sole admin is blocked from leaving; the last member abandons.
  - Otherwise the group disappears at once and the library group is gone within 15 s.
  - A failed `leave()` restores the group with the leave-failed toast.
- **AC-MT-1 (D4).**
  - A second tab shows "active in another tab", performs no group write and no membership-derived sweep, and resolves `whenReady()` once the lease outcome is known.
  - The second tab takes over without reload after the holder closes.
- **AC-KP-1 (D10).** `invite` is called with exactly one key-package event per invitee. An invalid newest candidate falls through to the next; exhaustion reports "no usable key package".
- **AC-DECL-1 (D7).** A proven decline received while the sponsor's group is unsynced or while the sponsor is offline results in cleanup of the original admission after sync. The SDK's confirmed cleanup outcome gates the announcement.
- **AC-CTX-1 (D3).**
  - The invitation card shows the group name from an invite context only when the context's sender matches the sponsor; otherwise it shows the generic label.
  - The holding store respects its 8/64/7-day caps.
- **AC-PRIV-1.** With a recording transport, across create, invite, accept, send and profile exchange, no published unwrapped event has kind 0, and no published event other than kind 1059/445 contains the profile nickname or avatar strings.
- **AC-KIND-1 (D12).** Importing the kind registry throws if any two app kinds collide, or if a `RUMOR_KINDS` value or retired kind (13, 21063) is reused.
- **AC-WIPE-1.** `storeIncompatible` clears app-side group data and reinitialises once per page load. At startup, an overlay group absent from `groups.list()` is purged.
- **AC-REL-1 (D17).**
  - 10050 is published only when absent or app-tagged.
  - A relay-settings save rebuilds the client with the new defaults.
  - `getBackupRelays` never reads kind 30051.
- **AC-DEL-1 (structural, legitimately so).**
  - Zero imports of `@internet-privacy/marmot-ts` or bare `ts-mls` in `app/`.
  - The deleted files, localStorage keys and stores named in this spec are absent.
  - `make build` passes.

## Stories

The planner splits these. Expected seams:
1. Dependencies and client bootstrap
2. Inbound history sink and handlers
3. Outbound send and media
4. Invitations, join requests and inbox split
5. Membership and admin operations
6. Backup/recovery and storage teardown
7. Context slim-down, dead-code sweep, docs and ADR

## Non-Goals
- No migration of existing local MLS group state. Pre-adoption groups, and groups later lost to an incompatible library store, are kept as read-only **deprecated** groups with their history; their admins (or any former member when the admins are unknown) can recreate them, and a rejoined group becomes live again (amendment 2026-11-25, `specs/epic-marmot-migration-robustness/`). Orphaned legacy IDB stores and localStorage keys on existing devices are left inert; no cleanup code ships.
- No compatibility with the old marmot-ts wire formats (kind 443 key packages, kind 30051 relay lists, kind 13 / 21063 app kinds). Peers on old builds cannot interoperate.
- No adapter layer that lets the old and new implementations coexist, and no feature flag.
- No change to DM, calls, pairing or theming beyond reading membership through the new API.

## Manual Validation

| ID | Behaviour | Gap evidence | Adjudicated |
|---|---|---|---|

No manual-validation rows are claimed; all ACs are automated (unit, library-backed two-client harness, or e2e).

## Amendments

- 2026-12-12: AC-OBS-3 measures durable adoption of the exact authorized Welcome. AC-OBS-4 measures one logical decline notice with current cleanup proof at every transport handoff. These terms supersede the November wording on SDK call and physical publication counts.

- 2026-11-25 (`specs/epic-marmot-migration-robustness/`, S7): deprecation replaces deletion of existing local groups. Non-Goals "no migration of existing local group state" and Deferred Human Review items 9 ("existing local groups are wiped") and 10 are replaced; "orphaned legacy stores left inert" stays. AC-WIPE-1 (deprecate before the library wipe, no `clearAllGroupData`), AC-WIPE-2 (purge only non-deprecated owned rows; pre-adoption rows deprecate) and AC-CTX-1 (optional `legacyGroupId`) amended; AC-WIPE-3 unchanged.
- 2026-11-23: Adopt Marmot alpha.6 for selected-history Welcome issuance. Few reconciles its operation-backed markers from fresh SDK evidence across re-drives and rewinds.
- 2026-11-22: Adopt Marmot alpha.4 for cleanup-conditioned handoff, recoverable invite lineage and terminal cleanup attempts, and own-message history evidence. Keep AC-OBS-4’s physical-publish wording open.
- 2026-11-21: Pin Marmot alpha.3 for the durable candidate identity on recorded Welcome outcomes. A provisional expected identity is reconciled from live or persisted issued-delivery evidence. This supplies the association required to update the original invitation marker after a decline. AC-OBS-4 still requires a single physical publish.
- 2026-11-20: Adopt the published alpha.1 client and nostr-events with the existing engine and nostr-tools pins. The app uses durable decline candidates, admission-scoped removal, exact invitation outcomes and availability observations. The account queue owns discovery while per-group workers wait for sync. A confirmed cleanup can be announced while its branch remains revisable. Alpha.1 provided no invite-time candidate identity for exact roster-marker reconciliation.

- 2026-11-17 (S12 reviews): auto-accept requires the sponsor-claimed group name (invite context) to be known and to match the outbound join request; without it the invitation stays a manual card (no silent join into a different group of the same admin). Pending join requests are capped per group and globally with a TTL. AC-AUTO-1 amended.

- 2026-11-17 (S11 reviews): decline removal is leaf-bound and re-checked in the commit; the declined announcement is phased (survives reload) and carries a dedup id; unknown-ref declines are kept as orphans and adopted only by an earlier-or-equal invite record; terminal failures and >30-day markers are dropped. AC-DECL-1/2 amended.

- 2026-11-17 (S9 review + Fable decider): invitation caps are trust-ordered (trusted = own account or ever-known peer, incl. contacts) with a 14-day stranger TTL, so a stranger flood cannot lock out invitations from people the user knows; all cap/expiry declines stay silent. AC-CAP-1 and D14 amended.

- 2026-11-17 (S8 reviews): invite falls through only on per-candidate rejections, throws group-level errors, caps candidates at 6, and refuses an invitee who already holds a leaf (`already-member`); invitee-advertised relays are restricted to public wss hosts (max 3 per list). AC-KP-1 and AC-KP-2 amended.

- 2026-11-17 (S7 review): AC-SIGN-3 requested NIP-46 permissions extended to every kind the app signs with the account key — added 24242 (Blossom upload auth, needed for group images) and 25050–25055 (call signaling, a pre-existing gap) — so permission-enforcing bunkers do not break image sending or calls.

- 2026-11-17 (S6 reviews): own-send failure triggers narrowed to avoid spurious failed/retry and duplicate resends: intentFailed only for the send's own bound intent, the 60 s clock starts once the group is synced, a still-queued rumor stays sending, retry re-sends the identical rumor; group op waits are bounded and abortable, commit-pending retried only for library-cleared reasons. AC-WDR-3 and AC-SEND-5 amended.

- 2026-11-17 (S5 reviews + Fable decider): retract of dependent kinds (5, edit-marked 9, 7, 10, 11, 12) recomputes the affected aggregate (message slot / a message's reactions / a poll) from base state plus the history sink's remaining dispatched rows, through the same apply/authorisation core as dispatch (effect-free). Sink adds durable `withdrawing` marks, `receivedAt`, and a `remaining()` port. Plain kind-9 rows keep carrier accounting. New AC-WDR-7/8/9; AC-HIST-5 extended.

- 2026-11-17 (S3 examiners): the history store is per account (`few-group-history:<pubkey>`), matching the per-account library store and lease; a device-wide store would let one account's dispatched rows suppress another's. AC-HIST-4 bounds the entry's own dispatch (first-touch recovery may precede it once per group); AC-HIST-5 retracts registered kinds only.

- 2026-11-17 (S3 review + Fable decider): history sweep moved after `groups.list()` (before `inbox.start()`); ordering of recovered rows enforced in the sink by per-group first-touch recovery, because the library starts history drain and sync for each group during `groups.list()` (group-runtime.js:1221,1302,1308). Poisoned rows abandoned after 5 failed recoveries. Handlers reach group handles via injected `groupOf` (fail closed when the group is no longer held). AC-HIST-7, AC-BOOT-1, AC-HIST-11, AC-WDR-4 amended.

- 2026-11-17 (S1 review): A3/D6 reconciled with observed library behaviour: confirmed own messages on a losing fork branch are withdrawn; detection triggers never downgrade a confirmed row, an explicit own withdraw moves it to failed/retry (AC-WDR-2).

- 2026-11-17: Step 2.6 spec-adversary (Fable) and spec-validator findings applied (D10 single-candidate invite, history-sink dispatched flag and seq order, test-removal rule, D15 cut-over sequencing, decline durability, D17 inbox relay list, constraints, assumptions, AC anchors).
