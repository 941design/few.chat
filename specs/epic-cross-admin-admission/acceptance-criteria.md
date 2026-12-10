# Cross-Admin Admission of Link Join Requests — Acceptance Criteria

## Terminology

- **link key** — the per-link secp256k1 keypair generated with an invite link; public part is `key=` in the URL, private part is held by every current admin.
- **link maker** — the admin who created the link (`ownerPubkey`).
- **admin channel** — the single "send to the group's other admins" interface; v1 transport is one NIP-59 gift wrap per other admin.
- **request** — a link join request rumor wrapped to a link key.
- **tombstone** — a persisted record keyed by `(groupId, nonce)` (deletion, or expired-record stub) or `(groupId, nonce, requester)` (denial or approval). Kept until `expiresAt + 2 d`, or `receivedAt + 24 h + 2 d` when the link record is unknown; at most `MAX_TOMBSTONES_PER_GROUP` (named constant, default 500) per group, oldest-expiring evicted first.
- **link relay set** — the session's configured default relays of the link maker at link creation time (may differ from the account's advertised inbox 10050), stored in the link record and listed in the link-key 10050.
- **admission proof** — an event signed by the link private key binding `(nonce, requester pubkey, approver pubkey, MLS group id)`, sent to the requester by the approving admin.
- **parked message** — an admin-channel message that failed the admin check and is held (bounded, TTL = link lifetime) for re-evaluation on admin-list change.
- **old-format link** — a link without `key=`. **old client** — an app version that predates this epic.
- **A, B, C** — admins of one group in test scenarios; **R** — requester.

## Known TAGs

- **KEY** — link keypair, URL, link-key relay list, requester send.
- **CHAN** — admin channel transport, message set, replication of link records.
- **SEC** — authentication, binding, integrity.
- **RECV** — link-key receive path and backfill.
- **ADM** — approval, denial, deletion, convergence outcomes.
- **HAND** — handover, sync, parking release.
- **JOIN** — requester-side auto-accept via admission proof.
- **COMPAT** — old links, old clients, old co-admins.
- **PRIV** — privacy/persistence invariants.
- **XINV** — cross-cutting order-sensitive properties (see Cross-Cutting Invariants).
- **FLOW** — end-to-end scenarios.
- **DOC** — documentation.

## Link key, URL and requester send (S1)

**AC-KEY-1** — Link creation (`buildNewInviteLink` / `GenerateInviteLinkModal`) MUST create a fresh secp256k1 keypair per link; two links generated back to back MUST have different public keys, and the URL MUST carry the public key as `key=<npub>` alongside `join`, `name` and `admin`.

**AC-KEY-2** — On link creation the link maker MUST publish a kind-10050 event signed by the link key whose tags are exactly the link relay set and nothing else (content empty, no `name`/`about`/`picture`). If no relay acknowledges the publish, link creation MUST fail visibly (no link URL shown, no `link-created` sent) or retry until a first acknowledgement before the URL is shown.

**AC-KEY-3** — When the link URL contains a valid `key=`, the join-request sender MUST call the inbox send with `to` equal to the link public key and MUST NOT address the request to `admin=`; the outbound join-request record MUST store the link public key. A malformed `key=` MUST fall back to the `admin=` path without error. `parseGroupInviteUrl`/`resolveScanDestination` (`lib/qr.ts`) and the invite banner state (`lib/inviteBannerState.ts`) MUST preserve a `key=` parameter end to end (scan → banner → send).

**AC-KEY-4** — The link record persisted by the link maker MUST contain `groupId`, nonce, `createdAt`, `expiresAt`, the link private key, the link relay set and the link maker's pubkey, and MUST survive a page reload. Existing read sites that filter link records by `ownerPubkey` as account scope (e.g. `unreadStore.ts`) MUST still show replicated records on the co-admin that received them.

**AC-KEY-5** — After its first acknowledged publish, the link-key kind-10050 MUST NOT be changed by an honest client; on link deletion the deleting admin MUST publish a NIP-09 deletion request for it signed by the link key (expiry needs no action).

**AC-KEY-6** — A newly generated link carries one relay that acknowledged publication of its link-key kind-10050. Direct navigation and QR scanning preserve the hint. The requester uses it to discover the signed link relay list and publishes only to allowed relays from that list, including for keyed links without a hint. When discovery finds no allowed destination, the request fails visibly and no outbound pending row is saved. Across disjoint configured relay sets, an admin receives the request when an allowed discovery relay serves the signed list and an allowed destination accepts the request.

## Admin channel and record replication (S2)

**AC-CHAN-1** — `AdminChannel.send(groupId, message)` MUST deliver one gift wrap to each current admin of `groupId` other than the sender, and none to non-admins; `AdminChannel.sendTo(groupId, adminPubkey, message)` MUST deliver exactly one gift wrap to that admin and MUST refuse (no send) when the recipient is not a current admin at send time. Recipients MUST be computed from the group's current admin list at send time with no separately stored recipient list.

**AC-CHAN-2** — Admission code MUST depend only on the `AdminChannel` interface: a source-scan unit test MUST fail if any admission module other than the v1 transport imports a gift-wrap or `sendInboxRumor` symbol, and the admission unit tests MUST pass against both the v1 transport (with a mocked relay) and a test double.

**AC-CHAN-3** — Admin-channel messages MUST NOT be sent as MLS application messages to the main group: a unit spy on the group send path MUST record zero calls across every admin-channel flow (create, delete, resolve, handover, sync, forward).

**AC-CHAN-4** — Creating a link MUST send `link-created` containing the full link record (including the private key) to every other current admin. Each receiving admin MUST store the record under their own account, including when two admins share one device. The device MUST maintain a separate pending list and per-group request cap for each account. Either admin MUST be able to approve and the other account MUST converge on the decision. `usageCount`, `label`, `muted`, `expiryNotified` and `expiryAcknowledged` MUST NOT be replicated. Replicated links MUST appear in each co-admin's link management view, and expiry notifications MUST fire only on the link maker.

**AC-CHAN-5** — Every admin-channel payload MUST carry an explicit `groupId`, and the message type MUST be one of `link-created`, `link-deleted`, `link-handover`, `link-sync-request`, `request-resolved`, `request-forwarded`; any other type MUST be ignored without error.

**AC-CHAN-7** — Every new app inbox kind introduced by this epic MUST be registered in `APP_INBOX_KINDS` and `flattenInboxKinds` (import-time collision check passes) and listed in `DM_PLANE_SKIPPED_KINDS`, so DM-plane readers do not process admin-channel or proof rumors.

**AC-CHAN-6** — Link private keys, link records and tombstones MUST persist across a reload (IndexedDB) and MUST NOT appear in the relay-backup payload.

## Authentication, binding and integrity (S2: SEC-1–5, 9; S3: SEC-6–8; S5: SEC-10)

**AC-SEC-1** — A received admin-channel message MUST be applied only if the receiver is an admin of `groupId` and the seal-authenticated author is a current admin of `groupId` in the receiver's own group state.

**AC-SEC-2** — `link-created` MUST be insert-only: when a record with the same nonce already exists bound to a different group or key, the message MUST be rejected and the existing record MUST remain byte-identical.

**AC-SEC-3** — For `link-created`, the record's maker pubkey (`makerPubkey` on the wire) MUST equal the seal author (otherwise rejected). For every link record accepted from the admin channel (`link-created`, `link-handover`, `request-forwarded` context), `expiresAt` MUST be clamped to at most `min(createdAt, receivedAt) + 24 h`, and a record whose clamped `expiresAt` is already in the past MUST be rejected; a future-dated `createdAt` MUST NOT extend a link's life beyond `receivedAt + 24 h`.

**AC-SEC-4** — `link-deleted` and `request-resolved` MUST apply only when the nonce maps locally to the same `groupId`; when the nonce is not yet known they MUST be stored as `groupId`-scoped tombstones that affect only that group's link. Any current admin MAY delete any link of the group (no owner check). `request-resolved` MUST match a pending row on the row's own `(groupId, nonce, requester)` even when the link record has been pruned.

**AC-SEC-5** — A message that fails the admin check MUST be parked (not thrown) only when the receiver is a member of `groupId` and the seal author is a current member of that group; every other failing message MUST be dropped silently. The parking store MUST hold at most `MAX_PARKED_ADMIN_MESSAGES` (default 200) per account and `MAX_PARKED_PER_AUTHOR` (default 20) per author; on overflow the author's oldest parked message MUST be evicted first; each parked message MUST expire 24 h after receipt. A unit test MUST show that 1 000 messages from a non-member do not evict a member's parked `link-handover`. The inbox handler for admin-channel messages MUST resolve (not reject) for every invalid, unauthorized or malformed input; only a local storage failure MAY reject, so the library redelivers.

**AC-SEC-6** — The link-key unwrap MUST reject a wrap whose seal signature is invalid or whose `seal.pubkey !== rumor.pubkey`.

**AC-SEC-7** — A request MUST be accepted only if the link key that decrypted the wrap is the key of the link the request's nonce belongs to; a request for nonce N decrypted with the key of a different link MUST be rejected.

**AC-SEC-8** — A demoted or non-admin holder of a link key MUST NOT be able to admit a requester: an Add commit authored by a non-admin MUST be rejected by receiving clients' commit authorization. (The same-account device-add exception in `decideCommitAuthorization` is unverified and out of scope; this AC covers adds of a different account only.)

**AC-SEC-9** — `link-handover` records MUST be applied with the same insert-only and `groupId` binding as `link-created` (AC-SEC-2) and the AC-SEC-3 clamp, but WITHOUT the maker-pubkey (`makerPubkey`) == seal author check; the handover sender only needs to pass AC-SEC-1. A handover MUST NOT overwrite an existing nonce bound to a different group or key. A handover deletion tombstone for a nonce MUST drop a locally live record of the same nonce and group (deletion wins); a handover denial or approval tombstone MUST suppress only the `(groupId, nonce, requester)` triple. An existing nonce record or stub (live or expired) MUST never be re-inserted or re-dated by a later `link-created` or handover.

**AC-SEC-10** — `request-forwarded` MUST be applied only when the seal author equals the locally known link maker of the request's nonce, the author is a current admin, and the nonce maps to the message's `groupId`; the forwarded request is trusted on the forwarder's word (the original seal is encrypted to the link maker and cannot authenticate the rumor for co-admins). The receiver MUST then apply the AC-RECV-6 validation. A forwarded request from any other author MUST NOT create a pending row.

## Link-key receive path (S3)

**AC-RECV-1** — For every non-expired link it holds while it is a current admin, an admin MUST subscribe on exactly that link's link relay set to kind-1059 events p-tagged to the link key and unwrap them with the link private key, independent of the library inbox subscription; a unit test where the link relay set is disjoint from the co-admin's own configured and inbox relays MUST show the co-admin subscribing on the link relay set. The subscription MUST run only in the tab holding the client lease.

**AC-RECV-2** — Where a relay requires authentication for gift-wrap reads, the admin MUST authenticate (NIP-42) as the link key on a dedicated connection per link key; two link keys MUST NOT share one authenticated connection.

**AC-RECV-3** — When an admin starts listening on a link key (new link, handover, sync, startup), it MUST backfill from `createdAt − 2 days`, paginating backwards with `until` = oldest `created_at` seen until a page returns no new events; with a relay fixture capped at 500 events per query (newest first) and 501+ matching wraps, the oldest request MUST still produce a pending row.

**AC-RECV-4** — Each link key MUST have a persisted seen-set; an already-processed wrap MUST NOT produce a second pending row or a second badge increment, including after reload. Seen-sets and tombstones of a link MUST be deleted once the link's `expiresAt` is more than 2 days past (so storage is bounded by live links).

*(AC-RECV-5, the request-precedes-key property, is defined under Cross-Cutting Invariants; it is owned by the S13 integration story.)*

**AC-RECV-6** — The shared `acceptRequest` core MUST apply the request-validation rules (nonce known, not expired, not deleted, not tombstoned, requester not already a member, requester not blocked by this admin, link not muted by this admin, per-group pending cap of 50, dedupe), each evaluated per admin, identically for a request arriving via the link-key path, the legacy inbox path and `request-forwarded`: for the same input and admin state, all three paths MUST yield the same accept/reject outcome.

**AC-RECV-8** — Requests on links that have expired MUST NOT be handed over or backfilled for an admin promoted afterwards; undecided requests on expired links stay visible only to admins who already had them.

**AC-RECV-7** — When a pending request row is created on an admin, that admin's Groups badge count MUST increase by one, on every admin that holds the link and not only the link maker.

## Admission outcomes (S4)

**AC-ADM-1** — Any admin MUST be able to approve a pending request through the existing approval path in `joinRequestApproval.ts` regardless of who created the link; after approval the requester MUST be a member of the group in the approving admin's group state.

**AC-ADM-2** — On observing the requester admitted to the group (the Add commit), every admin MUST remove the pending row, decrement the badge, record an approval tombstone `(groupId, nonce, requester)` and seed the requester's provisional name-only member profile from the row's nickname, without any admin-channel message having been received.

**AC-ADM-3** — The approving admin MUST send `request-resolved { outcome: approved }` only after its own Add commit has been published and accepted locally. A receiving admin MUST hide the pending row and record an approval tombstone; if the requester is not a member after `APPROVAL_CONFIRM_TIMEOUT_MS` (named constant, default 10 min) of the receiver's own ingest, the row MUST be restored and the tombstone dropped (unit test: "approved received, Add never arrives").

**AC-ADM-11** — After R is approved via link L and later removed or leaves while L is live, an admin promoted afterwards (or one that re-syncs after cleared storage) MUST NOT see R's earlier request on L as pending.

**AC-ADM-4** — Denying a request MUST send `request-resolved { outcome: denied }`; every admin MUST remove the row and record a denial tombstone `(groupId, nonce, requester)`, and the requester MUST NOT be notified.

**AC-ADM-5** — A tombstoned request MUST NOT reappear on backfill, reload or re-delivery; a re-request by the same requester on the same link MUST stay suppressed while the tombstone lives; a request by that requester on a different link MUST appear.

**AC-ADM-6** — A denial for a requester who is already a member MUST be ignored; a denial arriving before the Add commit MUST remove the row and the later Add MUST NOT make anything reappear.

**AC-ADM-7** — Deleting a link MUST send `link-deleted { groupId, nonce }`; every admin MUST drop the link private key, stop listening on it, and keep a deletion tombstone; a `link-created` arriving after its `link-deleted` MUST be ignored.

**AC-ADM-8** — Link expiry MUST be evaluated locally by each admin with no message sent; on expiry the private key MUST be dropped and listening stopped, while the record is kept as an expired-record stub; stubs and tombstones MUST be pruned per the Terminology lifetime rule.

*(AC-ADM-9, the concurrent-approval property, is defined under Cross-Cutting Invariants; it is owned by the S13 integration story.)*

**AC-ADM-10** — A link deleted while a co-admin's approval is in flight MUST let that approval complete (the requester becomes a member), and later requests for that nonce MUST be dropped once `link-deleted` is received.

## Handover, sync and parking release (S5)

**AC-HAND-1** — Every admin that observes a promotion commit MUST send the new admin, via `AdminChannel.sendTo`, a `link-handover` containing all non-expired link records it holds for the group plus deletion, denial and approval tombstones; when two admins both send handover, the receiver's merged store MUST equal the union and receiving a handover twice MUST leave it unchanged (idempotent merge).

**AC-HAND-2** — An admin MUST send `link-sync-request { groupId }` automatically (a) on startup for each group it administers whose link store has never been synced on this device (fresh install, cleared storage, restore), (b) after its own promotion if no `link-handover` arrived within `HANDOVER_WAIT_MS` (named constant, default 60 s), and (c) once per session start and on relay reconnect for every administered group, at most once per `SYNC_MIN_INTERVAL_MS` (default 10 min) per group. Any admin receiving it MUST answer with a `link-handover` via `AdminChannel.sendTo` to the asker; answering or receiving twice MUST be harmless.

**AC-HAND-6** — Admin-channel delivery MUST be best-effort per recipient: a send that fails for one admin (e.g. unreachable inbox relays) MUST be logged, MUST NOT prevent delivery to other admins, and MUST NOT roll back the local effect (the link stays usable by its maker; a local approval/denial/deletion stays applied). An already-synced admin that missed one `link-created` MUST hold that link after its next session start (unit test via trigger (c)).

**AC-HAND-3** — A parked message MUST be re-evaluated on every admin-list change and MUST be applied once its author/receiver admin check passes (including a `link-handover` that arrives before the receiver ingested its own promotion).

**AC-HAND-4** — After demotion/removal/leave of an admin, subsequent admin-channel sends MUST NOT include that admin as a recipient. On ingesting its own demotion, removal or leave, an honest client MUST immediately drop the group's link private keys, close their subscriptions, remove the group's pending rows and badge contribution, and keep tombstones; on re-promotion it MUST re-obtain links via handover/sync.

**AC-HAND-5** — A request published before an admin's promotion MUST become visible on that admin after the handover without a page reload.

## Requester auto-accept via link-key proof (S7)

**AC-JOIN-1** — The approving admin MUST send the requester (gift-wrapped to R) an admission proof signed by the link private key, binding `(nonce, R's pubkey, approver pubkey, MLS group id)`, for every approval of a request that arrived on a link with a link key.

**AC-JOIN-2** — The requester's auto-accept MUST accept a Welcome whose sponsor differs from `admin=` if and only if a valid admission proof exists whose signature verifies against the link public key stored in R's outbound record, whose nonce matches that record, whose requester is R, whose approver equals the Welcome's sponsor, and whose group id equals the Welcome's group id; all other existing consent conditions (account, not expired, received after send, group name) MUST still hold. The group-id binding ties the proof to this Welcome only; the requester has no independent knowledge of the link's group and MUST NOT be assumed to verify it (spec Privacy Acknowledgements, DD25).

**AC-JOIN-3** — Proof and Welcome MUST be accepted in either arrival order: a Welcome that arrives first MUST stay pending and auto-accept once the matching proof arrives within the outbound record's lifetime.

**AC-JOIN-4** — A Welcome from a non-`admin=` sponsor without a valid proof (wrong key, wrong nonce, wrong approver, wrong group id, or no proof) MUST NOT be auto-accepted and MUST remain a normal manual invitation; a Welcome sponsored by `admin=` MUST keep today's behaviour with or without a proof.

## Compatibility (S5)

**AC-COMPAT-1** — A request to an old-format link (no `key=`) MUST behave as before this epic (delivered to the link maker only) and MUST NOT error.

**AC-COMPAT-2** — A request from an old client sent to `admin=` on a new link MUST be forwarded by the link maker over the admin channel as `request-forwarded` carrying the original seal and rumor (AC-SEC-10), so co-admins see it; if the link maker is offline, co-admins MUST see it once the link maker comes online.

**AC-COMPAT-3** — A co-admin on an older app version MUST ignore admin-channel messages without throwing and without creating a link record or pending row; the sending admin and all other admins MUST complete every flow (create, approve, deny, delete) with no surfaced error.

## Privacy (S2: PRIV-2; S3: PRIV-1; S6: PRIV-1a)

**AC-PRIV-1** — The only new events published in the clear are the link-key kind-10050 lists (all other new traffic is kind-1059 gift wraps); no kind-0 and no profile field (nickname, avatar, about) MUST be published by any new code path.

**AC-PRIV-1a** — In the e2e relay bucket, a relay-side capture of all events published during the cross-admin scenarios MUST contain no kind-0 and no event whose plaintext tags or content contain the requester's or any admin's nickname.

**AC-PRIV-2** — The link private key MUST appear only inside gift wraps addressed to admins and local storage: a unit test capturing `console.*` output across link creation, handover and request receipt MUST find no occurrence of the hex private key or its `nsec`, and no generated link URL MUST contain it.

## End-to-end (S6)

**AC-FLOW-1** — `app/tests/e2e/groups-cross-admin-admission.spec.ts` MUST pass for both scenarios: (two admins) creator's link, promoted admin approves; (three admins) promoted admin's link, third admin approves — with every admin seeing the request live and after reload (within the spec's existing per-assertion timeout, with the admin left on the open group detail view after reload), R joining, and no stale request rows.

**AC-FLOW-2** — An e2e MUST show a co-admin that is offline while the link is created and the request is sent seeing the request after coming back.

**AC-FLOW-3** — An e2e MUST show a request sent before promotion becoming visible to the newly promoted admin without reload.

**AC-FLOW-4** — An e2e MUST show denial by one admin removing the row for all admins and not reappearing for an admin promoted afterwards.

**AC-FLOW-5** — An e2e MUST show simultaneous approval by two admins converging per AC-ADM-9 and MUST prove the race actually happened (both approvals returned an `invited` outcome, or an ingestion-hold test hook kept both admins from ingesting the other's commit until both were published).

**AC-FLOW-8** — An e2e MUST show: R approved via a link, then removed; a member promoted afterwards sees no pending row for R (AC-ADM-11).

**AC-FLOW-6** — The relay-bucket e2e setup MUST provide a relay endpoint that enforces NIP-42 for kind-1059 reads (answers a `#p`-filtered REQ with `CLOSED auth-required:` until the connection has AUTHed as that pubkey). Either mechanism is acceptable: a second relay service in `docker-compose.e2e.yml` (wired through `run-e2e.mjs` and `NEXT_PUBLIC_RELAYS`), or a generalization of `tests/e2e/helpers/authenticated-inbox.ts` (`routeWebSocket` proxy in front of strfry) to multiple recipient pubkeys including link keys. A `groups-*` e2e MUST (a) include a negative control showing an unauthenticated REQ for a link key is refused, and (b) show an admin receiving a request through that endpoint via per-link-key authentication. This validates the client AUTH path only, not real-world relay policy. A failure of (b) MUST be reported to the owner, not skipped.

**AC-FLOW-7** — All new e2e specs MUST publish through the app (second `browser.newContext()` per peer), never via raw WebSocket, and relay-dependent specs MUST be named `groups-*` so they run in the relay bucket.

## Documentation (S6)

**AC-DOC-1** — `docs/behavior/groups.md` MUST describe cross-admin visibility and admission, denial and deletion tombstones, the 24 h read window after demotion, the old-client limitation, and the relay-metadata exposure (link-key 10050 reveals a link exists; relays can correlate admins via per-key AUTH and count requests per link; any link-key holder can redirect requests for a live link; admins promoted after a link expired do not see its undecided requests; co-admin approvals auto-join the requester via the admission proof; an admin who approves a link request (including an admin demoted less than 24 h ago running a modified client) determines which group the requester lands in — the requester's app checks who approved and the group name, not the group's identity, so such an admin can place the requester in a different group of the same name; a proof that reaches the requester before its own outbound record is saved is dropped and that Welcome becomes a manual invitation; an approval of a request after its link expired (the row stays visible and approvable, AC-RECV-8) sends no admission proof, because the approver no longer holds the link key, so the requester sees that Welcome as an ordinary manual invitation (S7 decision, tested); new links carry an acknowledged relay hint for discovery across disjoint relay lists (AC-KEY-6); tombstones suppress resurrection against relays, replays and non-admins, not against a current admin; AC-ADM-3 restore timers are session-memory only; a restart inside the APPROVAL_CONFIRM_TIMEOUT_MS window deletes an approved-but-never-added row at the next prune, and the approval tombstone suppresses same-link re-requests until it lapses (≤ expiresAt+2 d) (in-run amendment)); handover and sync: a newly promoted admin receives the group's links and decisions from every current admin, a restored or fresh device recovers them via an automatic sync request (on first use, after a promotion without handover, at session start and on relay reconnect, rate-limited), a demoted admin's device drops its own links, keys and pending requests at once (decision records kept), and requests sent by old clients via `admin=` reach co-admins through the link maker; `docs/behavior/backup-and-recovery.md` MUST state that link records, keys and tombstones are excluded from the backup and recovered via sync; `docs/behavior/README.md` MUST stay in sync; the E2E gate counts in `CLAUDE.md` MUST be updated to the new Playwright totals.

## Cross-Cutting Invariants

Each property below quantifies over a generator of orderings or interleavings and asserts at the assembled `linkAdmissionService` layer (fake `AdminChannel` plus `FakeRelay` harness); a single hand-picked sequence does not satisfy any of them. The `Spans modules:` names are the architecture.md Module Map names. AC-RECV-5 and AC-ADM-9 keep their stable IDs; all properties in this section are owned by the S13 integration story (stories.json).

**AC-RECV-5** — For all orderings of {link key received, request published, admin promoted, admin online}, the pending request row MUST appear on the admin once the key is held (property over generated orderings; at the lowest layer that exposes the assembled receive state). The property MUST fail if any generated ordering leaves the admin holding the key with no pending row, or with more than one row for the request.
Spans modules: admin-channel-inbound, link-key-receive, join-request-core, link-records, tombstones-parking

**AC-ADM-9** — Simultaneous approval of one request by two admins MUST end with: R in the group exactly once, R and both admins on the same epoch, a message sent by R afterwards received by both admins and a message from each admin received by R, no error surfaced in either UI, and no pending row on either admin (property: for generated interleavings of the two approvals' commit publication and ingestion). The property MUST fail if any generated interleaving violates any one of these end states.
Spans modules: admission-outcomes, admission-proof, tombstones-parking

**AC-XINV-1** — For every generated sequence over {request delivery, request re-delivery, backfill, denial, approval, deletion, `link-created`, `link-deleted`} in any order, the receiving admin MUST show no pending row for a request whose `(groupId, nonce, requester)` is covered by a denial or approval tombstone, MUST NOT create a pending row for a request whose `(groupId, nonce)` is covered by a deletion tombstone at the time the request is delivered, re-delivered or backfilled, and MUST NOT hold a live link record for a nonce whose `link-deleted` was applied (a `link-created` after `link-deleted` never revives the link). A pending row that already existed when the deletion tombstone was applied is kept until it is approved or denied (AC-ADM-10). The property MUST fail when any generated sequence yields such a pending row, a row created after the deletion tombstone, or such a live record.
Spans modules: tombstones-parking, link-key-receive, join-request-core, admission-outcomes, admin-channel-inbound

**AC-XINV-2** — For every generated arrival order of {admin-channel message from author X, promotion of X, promotion of the receiver, non-member flood messages}, a message that fails the admin check on arrival and whose author and receiver both later pass it MUST be applied exactly once after the admin-list change (a second application leaves the store unchanged), and flood messages from non-members MUST NOT evict it from the parking store. The property MUST fail when any generated order leaves such a message unapplied, applied twice, or evicted.
Spans modules: tombstones-parking, admin-channel-inbound, link-admission-service, admission-outcomes

**AC-XINV-3** — For every generated pair of handover payloads P1, P2 (live records, expired-record stubs, deletion, denial and approval tombstones) and every application order, the merged link store and tombstone set MUST equal the union of P1 and P2 under the AC-SEC-9 rules, MUST be identical for order (P1, P2) and (P2, P1), MUST be unchanged by re-applying either payload, and MUST NOT change the `expiresAt` of any existing record or stub. The property MUST fail when any generated pair differs by order, by repetition, or re-dates a stub.
Spans modules: handover-sync, link-records, tombstones-parking

**AC-XINV-4** — For every generated arrival order of a Welcome and zero or more admission proofs (valid and invalid per AC-JOIN-4), the requester MUST auto-accept the Welcome if and only if the set contains a proof valid per AC-JOIN-2, and MUST leave it as a manual invitation otherwise; the outcome MUST be the same for every arrival order. The property MUST fail when any generated order auto-accepts without a valid proof or fails to auto-accept with one.
Spans modules: admission-proof

## Amendments (in-run)

- 2026-12-01 — Terminology `link relay set` redefined as the maker's configured default relays (Fable decider on VQ-S1-015); AC-RECV-1 test wording and AC-DOC-1 limitation aligned.
- 2026-12-02 — A held-but-unattached group during a startup gap rejects for redelivery: a bounded deviation from "reject only on local storage failure", added in S10 review (a row flagged unloadable is not a gap and is dropped).
- 2026-12-02 — Live link-key subscriptions are capped at 16 per account; links beyond the cap are served by a periodic backfill rotation (every 3 minutes, 2 queued keys per tick, soonest-expiring and least recently rotated first), so their requests arrive with bounded delay rather than live (AC-RECV-1).

- 2026-12-02 — AC-PRIV-1 wording: besides the link-key kind-10050 lists, the only other new public event is the NIP-09 kind-5 deletion of that list, signed by the link key (AC-KEY-5); it carries no profile data. Source: S3 verification VQ-S3-015.
- 2026-12-02 — AC-ADM-3 restore timers are session-memory only; after a restart inside the APPROVAL_CONFIRM_TIMEOUT_MS window an approved-but-never-added request is not restored — the next prune deletes the hidden row (the requester can request again), and once the approval tombstone lapses (≤ expiresAt+2 d) a re-request appears normally; documented limit (a rebuild would need a persisted confirmBy for direct approvals only).
- 2026-12-02 — S7 review severity-5 (consent hijack via admission proof for a foreign group): accepted and documented, not mitigated (Fable decider); AC-JOIN-2 clarified, AC-DOC-1 extended, spec DD25 + Privacy Acknowledgement added. Group binding (`g=`) rejected as ineffective against a group-id clone. Pending owner confirmation.

## Manual Validation

None. AC-FLOW-6 validates the client authentication path only; whether production inbox relays accept AUTH from a link key stays an accepted optimistic assumption (§1.1), not a validated claim.
