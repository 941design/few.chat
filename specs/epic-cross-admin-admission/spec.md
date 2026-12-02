# Cross-Admin Admission of Link Join Requests

> Source: `specs/cross-admin-admission-spec-request.md` (requester decisions locked,
> one Fable review pass folded in, 2026-12-01). Resolves BACKLOG finding
> `promoted-admin-does-not-see-a-group-link-join-request`. Section numbers `§N`
> below refer to that request document, which stays the long-form rationale.

## Problem

A link join request is a NIP-59 gift wrap addressed only to the admin whose npub
is in the link (`admin=`; p-tag at `joinRequestSender.ts:95`, `sendInboxRumor({ to: admin })`
at `:106`). Co-admins never receive it, and would drop it anyway: the handler
accepts a request only when its nonce is in the receiving admin's **local**
invite-link store (`joinRequestHandler.ts:172`), and link records never leave the
device that created them. Denial is likewise local-only
(`groupSessionMembership.ts:711`).

Consequence: in a group with several admins, only the link maker can see and act
on a join request. An admin promoted after the link was created, or a co-admin
while the link maker is offline, cannot admit anyone. Observed in the 2026-12-01
three-phone demo; reproduced by `app/tests/e2e/groups-cross-admin-admission.spec.ts`
(currently red at the first admin who did not make the link).

## Solution

Every pending join request on a live (non-expired) link is visible to, and
actionable by, every current admin of the group, regardless of which admin created
the link or when during the link's lifetime the admin became one. A co-admin's
approval makes the requester join automatically, as the link maker's does today. Each invite link gets its own secp256k1 keypair; requesters gift-wrap
the request to the **link's public key**, and every current admin holds the link's
private key, delivered over a new admin-only channel. Admission, denial, deletion
and handover results are propagated over the same channel so all admins converge.
Old links and old clients keep working (degraded) for the ~24 h link lifetime.

## Scope

### In Scope

- Per-link keypair; `key=` link parameter; link-key-signed kind-10050 inbox-relay list.
- Requester sends the join request wrapped to the link key (falls back to `admin=` for old-format links).
- Admin channel abstraction ("send to the group's other admins") with a NIP-59-per-admin v1 transport and the message set `link-created`, `link-deleted`, `link-handover`, `link-sync-request`, `request-resolved`, `request-forwarded`.
- Authentication, binding, insert-only and parking rules for admin-channel messages.
- App-owned subscription for link keys: per-key filters, unwrap with the link private key, seal verification, paginated backfill from `createdAt − 2 d`, persisted seen-set, per-link-key NIP-42 connection.
- Persistence of link private keys, deletion tombstones and denial tombstones (IndexedDB), excluded from the relay backup.
- Membership-driven pending-row cleanup on every admin; Groups badge on every admin.
- Handover on promotion from every observing admin; `link-sync-request` recovery; forwarding of old-client requests by the link maker.
- Defined, tested outcome for simultaneous approval by two admins.
- Requester-side auto-accept of a Welcome from a co-admin, gated on a link-key-signed admission proof (`invitations/autoAccept.ts`, `outboundJoinRequests.ts`).
- An honest client drops link keys, subscriptions, rows and badge on its own demotion, removal or leave.
- e2e coverage (including an AUTH-enforcing relay), unit coverage, and `docs/behavior/` update.

### Out of Scope

- Hidden admin MLS group as admin-channel transport (§7) — the channel interface exists so it can be swapped in later.
- Key rotation of live links on demotion (declined; 24 h read window accepted).
- Removing `admin=` from links once old clients are gone.
- The slow request catch-up after an admin reload (§7, tracked separately if it reproduces).
- Notifying a denied requester (unchanged: requester is not notified).
- Showing requests on already-expired links to admins promoted later (owner decision 2026-12-01).
- Detecting or repairing a link-key 10050 replaced by a key holder (accepted and documented, owner decision 2026-12-01).

## Design Decisions

1. **Per-link admission key, no threshold scheme** — every admin holds the private key so any single online admin can decrypt; a t-of-n key would require several admins online. (§1.1)
2. **Admin channel is one interface, v1 transport = one NIP-59 gift wrap per other admin** — recipient set is always derived from the group's current admin list, never stored. The hidden-admin-MLS-group upgrade must not touch admission code. (§1.1, §2.7)
3. **No MLS application broadcast of admin state** — every member (not only admins) would receive it. Consistent with ADR-010's refusal to add a group-wide co-admin sync message; here the sync is functionally required, so it goes over addressed gift wraps, not MLS. (§1.1)
4. **App-owned receive path** — `@941design/marmot`'s inbox subscribes on `'#p': [account]` and unwraps with the account signer (`subscription.js:467`, `:567`); it is not extended. (§1.1, §2.3)
5. **Send side needs no library change** — the link maker publishes a kind-10050 signed by the link key listing only the link relay set (the maker's configured default relays at creation), so `sendInboxRumor({ to: linkKey })` resolves relays via 10050 → 10002 → defaults (`inbox-send.js:3`). (§2.1)
6. **Optimistic NIP-42 as link key**, one dedicated connection per link key: a separate nostr-tools pool per key with an `authSigner` for the link key, modelled on `client/transport.ts` (the account's AUTH paths sign only as the account); validated by tests only, no relay survey. (§1.1, §2.3)
7. **Holding a link key grants read, never admission** — admission authority is enforced by receiving clients' `decideCommitAuthorization` (`commit-authorization.js:15`, wired via `adminPolicyCallback`). (§1.2)
8. **Relay backup excludes link records, keys and tombstones**; a restored admin recovers via `link-sync-request`. (§1.1, §4)
9. **Post-demotion 24 h read window accepted**; live links are not rotated. (§1.1, §3)
10. **Request-precedes-key is a first-class requirement** — order of request and key arrival must not matter; handled by backfill on key receipt. (§2.3)
11. **Parking, never throw** — admin-channel messages failing the admin check are parked (bounded, TTL = link lifetime) and re-evaluated on admin-list change; handlers resolve instead of throwing because the library marks a wrap seen once the handler resolves (`DEFAULT_MAX_PROCESSING_FAILURES`). (§2.8)
12. **Approval wins over denial**; denial/deletion are tombstoned until link expiry so backfill never resurrects them. (§2.5, §2.6)
13. **Admin-channel delivery is best-effort per recipient** — failures are logged, never roll back the local effect; a co-admin that missed a message converges via an automatic, rate-limited `link-sync-request` (unsynced store, missing handover after promotion, and every session start / relay reconnect).
14. **Handover binding rules** — handover records are insert-only, `groupId`-bound and clamped, without the owner==author check; an existing nonce (live or expired stub) is never re-inserted or re-dated.
15. **No self-addressed copy** — "other admins" excludes the sender's own account; multi-device for one account is not addressed by this epic (request §2.7 left this to the spec phase).
16. **Link-key 10050 lifecycle** — published at creation (creation fails or retries until a relay acknowledges it), never changed afterwards by an honest client, NIP-09-deleted by the deleting admin, left to lapse at expiry.
17. **Requester auto-accept via admission proof** (owner decision 2026-12-01) — today's consent check accepts only a Welcome sponsored by `admin=` (`invitations/autoAccept.ts:171-180`). The approving admin sends R an event signed by the link private key binding nonce, R, approver and MLS group id; R accepts a non-`admin=` sponsor only with a valid proof. A stranger who knows the URL cannot forge it.
18. **Live links only** (owner decision 2026-12-01) — handover and backfill cover non-expired links; undecided requests on expired links remain only with admins who already had them.
19. **Drop on own demotion** (owner decision 2026-12-01) — the 24 h read window is a tolerated risk from modified clients, not product behaviour; an honest client drops keys, subscriptions, rows and badge immediately.
20. **Approval tombstones and confirmed-approval resolution** — approvals are tombstoned so backfill cannot resurrect a removed member's old request; `request-resolved approved` is sent only after the approver's own commit is accepted, and receivers restore the row if the Add never arrives.
21. **Targeted channel send and member-scoped parking** — `AdminChannel.sendTo` carries handover and sync answers to one admin; only messages from current group members are parked, with a per-author quota, so strangers cannot flush the parking store.
22. **Link relay set is part of the link record** — all admins listen on the relays named in the link-key 10050, not on their own inbox relays.
23. **Forwarded requests are trusted on the forwarder's word** — the original seal is encrypted to the link maker, so co-admins cannot verify it; trust rests on the forwarder being the link maker and a current admin.
24. **Rejected alternative: forward-only** — fails when the link maker is offline; kept only as the old-client compatibility path. (§1.1, §4)

25. **Admission proof authenticates the approver, not the group** (decider 2026-12-02, pending owner confirmation) — the proof's group id only ties a proof to one Welcome; it does not prove that Welcome is for the link's group. Rejected alternative: group id or a commitment to it (`g=`) in the URL or link-key 10050 — an insider can create a group with the same MLS group id (creator-chosen, RFC 9420), and the 10050 is replaceable by the same key holders; cost without benefit.

## Privacy Acknowledgements

Checked against the CLAUDE.md privacy invariant (no public profile data):

- The requester's nickname and npub now reach all admins of the group instead of one; every copy is an addressed, encrypted gift wrap (allowed).
- Link private keys travel only inside gift wraps to admins.
- The link-key kind-10050 is public and contains relay URLs only — not profile data, but it reveals that a link exists and which app relays its maker is configured with.
- Relays can correlate a link's admin set (each admin AUTHs as the link key) and count requests per link (p-tag). Neither reveals profile data.
- Owner-accepted (2026-12-01): a demoted or removed admin running a modified client can read requests on still-live links for up to 24 h. Honest clients drop keys immediately (DD19).
- Owner-accepted (2026-12-01): any link-key holder (including a demoted admin within 24 h) can replace or delete the link-key 10050 and divert or black-hole new requests for that link. Documented, not mitigated.
- A sender with stale group state may deliver a new link key to an admin demoted moments earlier; covered by the same 24 h window.
- Forwarded old-client requests are trusted on the link maker's word (DD23).
- Decider-accepted 2026-12-02, pending owner confirmation: a current (or compromised) admin can fill the per-group tombstone cap with fresh entries and evict honest denial/deletion tombstones for as long as they keep resending, so a denied request may reappear. Not mitigated: strictly weaker than an admin's direct powers (admit via MLS Add, delete/mint links). Tombstones protect against relays, replays and non-admins, not against a current admin.
- Decider-accepted 2026-12-02, pending owner confirmation: any link-key holder (a current co-admin, or a demoted admin within the 24 h key lifetime, using a modified client) can sign an admission proof for a group other than the one the link was made for and so make a requester auto-join a group that holder controls, under the group name shown in the URL. The requester's nickname and avatar then reach that group's members over MLS (encrypted, addressed; not a broadcast). Not mitigated: the requester cannot authenticate the target group (DD25). This extends to all link-key holders a power the `admin=` maker already has (`admin=` Welcomes are accepted on sponsor and name alone); for a demoted admin it goes beyond the read-only window accepted on 2026-12-01.
- Decider-accepted 2026-12-02, pending owner confirmation: a requester auto-accepts a pending Welcome for a group it already holds, within the consumed join request's 7-day lifetime, when the sponsor is a current active admin of that held group and is not blocked (S13, AC-ADM-9 convergence). A current admin using a modified client can thereby move a member onto a branch that admin controls without a click. Not mitigated: this grants no power beyond the admin's existing ability to remove and add members; it never joins a group the account does not hold.

## Constrained by ADRs

- **ADR-010** — universal admin-only eviction, no co-admin broadcast: this epic must not add an MLS-level co-admin sync message.
- **ADR-006** — group-member-attested authorization for MLS application-message mutations: admin-channel messages are *not* MLS messages, so authorization is the seal-authenticated-author-is-current-admin check defined here.

## Technical Approach

Existing code touched (confirmed by exploration, see `exploration.json`): `joinRequestSender.ts`, `joinRequestHandler.ts`, `joinRequestApproval.ts`, `joinRequestStorage.ts`, `inviteLinkGeneration.ts` (`buildInviteUrl`), `inviteLinkStorage.ts` (`buildNewInviteLink`), `components/groups/GenerateInviteLinkModal.tsx` (creation moves into a session action), `inviteExpirySweep.ts`, `groupSessionMembership.ts` (`syncOverlayNow` admin/member diff), `client/createClient.ts` (inbox handler slots), `client/transport.ts` (per-key `SimplePool` + `authSigner` template; `ndkInboxAuth.ts` is NDK/DM-only and is not changed), `lib/qr.ts`, `lib/inviteBannerState.ts`, `kindRegistryInputs.ts`/`kinds.ts`, `directMessages.ts` (`unwrapAndOpen` reuse, `DM_PLANE_SKIPPED_KINDS`), `invitations/autoAccept.ts`, `outboundJoinRequests.ts`.

### Link key and URL (`inviteLinkGeneration.ts`, `inviteLinkStorage.ts`)
Generate the link keypair with the link; URL gains `key=<npub>`; record gains private key; publish link-key-signed 10050 (relay URLs only); send `link-created` over the admin channel.

### Requester (`joinRequestSender.ts`)
If `key=` present, `sendInboxRumor({ to: linkKey })`; else legacy `admin=` path.

### Admin channel (new module)
`AdminChannel.send(groupId, message)` resolves recipients from current admin list, one gift wrap each; inbound handler implements authentication/binding/insert-only/clamp/parking (§2.8). Message payloads always carry `groupId`.

### Link-key receive path (new module)
Per-link-key subscription (dedicated NIP-42 connection), unwrap with link private key, verify seal signature and `seal.pubkey === rumor.pubkey`, bind request to the decrypting key, paginated backfill from `createdAt − 2 d`, persisted seen-set, hand validated request to existing handler pipeline.

### Outcomes (`joinRequestHandler.ts`, `groupSessionMembership.ts`)
Remove pending rows on observed Add commit; `request-resolved` approved/denied; denial and deletion tombstones; per-admin badge; defined concurrent-approval convergence.

### Requester auto-accept (`invitations/autoAccept.ts`, `outboundJoinRequests.ts`, `joinRequestApproval.ts`)
Outbound record stores the link public key; approval sends a link-key-signed admission proof gift-wrapped to R; `consentMatcher` accepts a non-`admin=` sponsor only with a matching proof; Welcome and proof are accepted in either order.

### Admin set changes
On promotion commit, every observing admin sends `link-handover` (records + tombstones) to the new admin; `link-sync-request` for recovery; parked-message release on admin-list change; link maker forwards old-client requests via `request-forwarded`.

## Stories

- **S1 — Link key, URL and requester send** — keypair, `key=`, link-key 10050, requester wrap-to-key, old-format fallback. Covers AC-KEY-*.
- **S2 — Admin channel and record replication** — channel interface + v1 transport, message envelope, authentication/binding/insert-only/clamp/parking, `link-created`/`link-deleted`, persistence. Covers AC-CHAN-*, AC-SEC-1–5, AC-SEC-9, AC-PRIV-2.
- **S3 — Link-key receive path** — own subscription, per-key AUTH connection, unwrap integrity, paginated backfill, seen-set, request-precedes-key. Covers AC-RECV-*, AC-SEC-6–8, AC-PRIV-1.
- **S4 — Admission outcomes** — approval cleanup, `request-resolved`, denial/deletion tombstones, concurrent approval, badges. Covers AC-ADM-*.
- **S5 — Admin set changes and compatibility** — handover, sync-request, parking release, forwarding for old clients, old-format links. Covers AC-HAND-*, AC-COMPAT-*, AC-SEC-10.
- **S6 — E2E, AUTH relay and docs** — e2e specs listed in AC-FLOW-*, behavior docs. Covers AC-FLOW-*, AC-PRIV-1a, AC-DOC-*.
- **S7 — Requester auto-accept via admission proof** — proof issuance on approval, proof-gated consent, either-order arrival. Covers AC-JOIN-*.

## Acceptance Criteria

See [`acceptance-criteria.md`](./acceptance-criteria.md).

## Relationship to Other Epics

- **epic-group-invite-links / epic-group-invite-link-onboarding / epic-group-invite-lifecycle / epic-invite-link-lifecycle** — this epic changes the join-request transport and link record these built.
- **epic-feature-request-admin-role-management-for-groups** — defines promotion/demotion that drives handover and the recipient set.
- **epic-invite-rescind-and-member-removal** (ADR-010) — precedent for no co-admin MLS broadcast.
- **epic-marmot-library-adoption** — the library inbox is deliberately not extended.

## Non-Goals

- Threshold or multisignature admission keys.
- Broadcasting admin-only state to the whole group.
- Granting non-admins (including demoted admins) any admission ability.
- Publishing profile data publicly (CLAUDE.md privacy invariant); the link-key 10050 carries relay URLs only.

## Amendments

- **2026-12-01** — Terminology `link relay set` = maker's configured default relays at creation (not the advertised inbox 10050). Source: Fable decider on S1 verification VQ-S1-015. Rationale: stored per link, connected transport, independent of foreign-written 10050s. AC-RECV-1 / AC-DOC-1 aligned.
- **2026-12-02** — AC-XINV-1: a deletion tombstone blocks new pending rows but keeps a row that existed before it, until approved or denied. Source: Fable decider on S13 verification VQ-S13-016. Rationale: the literal "no pending row" contradicted AC-ADM-10 (an in-flight approval completes after deletion) and the implemented behaviour.
- **2026-12-02** — AC-RECV-6 "per admin" holds per local pending store: two local accounts in the same group on one device share dedupe, the 50-cap and request-resolved consumption (pre-existing `few-join-requests` keying by eventId/groupId). Tracked by finding `pending-join-request-rows-shared-across`; accepted at epic close with owner authorization (2026-12-02).
- **2026-12-02** — AC-CHAN-7 made real (text unchanged): every DM-plane reader now opens gift wraps through `openDmPlaneRumor` (`app/src/lib/dmPlaneRumor.ts`), which drops every `DM_PLANE_SKIPPED_KINDS` kind; the unused `dispatchDmGiftWrap` was removed and a partition test pins the `unwrapAndOpen` callers. Source: BACKLOG finding `dm-plane-skipped-kinds-dispatchdmgiftwrap-have` at the epic-close interlock (Fable decider). Rationale: kind 21065 carries link private keys; per-reader allowlists alone were unprotected against loosening.
- **2026-12-02** — Finding `promoted-admin-misses-link-join-request` ("Promoted admin does not see a group link join request"; success signal: "Both creator and promoted admin see the pending request, including after reload, and either can approve it.") resolved as done by this epic: the shipped link-key handover, admin channel and AC-RECV/AC-HAND criteria carry that signal. No AC text changed. The finding's unverified side-reports (private-window "groups are active in another tab", requester still pending after approval) are not claimed fixed here; the latter is covered by requester auto-accept via admission proof (DD17).
