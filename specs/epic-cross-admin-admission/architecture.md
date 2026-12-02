# Architecture — cross-admin-admission

## Paradigm

Package-by-feature under `app/src/lib/marmot/` with hexagonal ports-and-adapters
inside each package (existing convention): pure factories take injected ports
validated with `requireFn`/`TypeError`; IndexedDB adapters live in separate
`*IdbPort.ts` / `*Storage.ts` files; `groupSessionMembership.ts` is the per-account
composition root (lease-guarded writes, `assertLease`, `dispose`); React contexts
are a thin shell. Dependency direction: components → context →
`groupSession*` → pure factories → storage ports.

## Module Map

| Module | Location | Purpose | Owned data |
|---|---|---|---|
| link-key | `app/src/lib/marmot/linkAdmission/linkKey.ts` | keypair generation, `key=` encode/parse, link-key 10050 build/sign/publish, NIP-09 deletion | none (pure + publish port) |
| relay-limits (shared helper) | `app/src/lib/marmot/linkAdmission/relayLimits.ts` | single relay-set rule (`MAX_REPLICATED_RELAYS`, `MAX_REPLICATED_RELAY_URL_LENGTH`, `isRelayUrl`), pure; imported by link-key and link-records (declared dependency, S1) | none |
| link-records | `app/src/lib/marmot/inviteLinkStorage.ts` (extended) | single link store: adds `privateKey`, `relays`, `makerPubkey`, expired-record stub | `few-invite-links` |
| admin-channel | `app/src/lib/marmot/linkAdmission/adminChannel.ts`, `adminChannelTransportV1.ts` | `AdminChannel` interface (`send`, `sendTo`), `AdminMessage` union, v1 gift-wrap transport (only module importing `sendInboxRumor`) | none |
| admin-channel-inbound | `app/src/lib/marmot/linkAdmission/adminChannelInbound.ts` | authentication, binding, insert-only, clamp, dispatch, parking decisions | none |
| tombstones-parking | `app/src/lib/marmot/linkAdmission/tombstoneStore.ts`, `parkingStore.ts` (+ IDB ports) | deletion/denial/approval tombstones and their prune rule/cap; parked messages with quotas/TTL. Expired-record stubs are NOT stored here (see Decision D-S8) | new `few-link-tombstones`, `few-admin-parking` (account-scoped) |
| link-key-receive | `app/src/lib/marmot/linkAdmission/linkKeyReceive.ts`, `linkKeyTransport.ts` | per-link-key pool with link-key `authSigner`, live subscription + `until`-paginated backfill, unwrap via `unwrapAndOpen`, per-key seen-set | new `few-link-key-seen` |
| join-request-core | `app/src/lib/marmot/joinRequestHandler.ts` (refactored) | transport-independent `acceptRequest` core shared by legacy inbox path, link-key path and `request-forwarded` | `few-join-requests`, `few-join-request-seen` |
| admission-outcomes | `app/src/lib/marmot/joinRequestApproval.ts`, `groupSessionMembership.ts` hooks | approval → confirmed `request-resolved`, denial, Add-observed cleanup, restore-on-timeout | via tombstones + join-request store |
| handover-sync | `app/src/lib/marmot/linkAdmission/handover.ts`, `syncRequest.ts`, `requestForwarding.ts`, `ownDemotionDrop.ts`, `handoverSync.ts` | build/merge handover, rate-limited sync triggers, own-demotion drop | none (uses link-records, tombstones) |
| admission-proof | `app/src/lib/marmot/linkAdmission/admissionProof.ts` + `invitations/autoAccept.ts`, `outboundJoinRequests.ts` | create/verify link-key-signed proof; proof store read synchronously by `consentMatcher` | outbound record field / `few-admission-proofs` (account-scoped) |
| link-admission-service | `app/src/lib/marmot/linkAdmission/linkAdmissionService.ts` | composition: wires the above; exposes `createLink`, `deleteLink`, `onAdminsChanged`, `onMembersChanged`, `onOwnDemotion`, `onSessionStart`, `dispose` | none |
| requester-ui-parse | `app/src/lib/qr.ts`, `app/src/lib/inviteBannerState.ts`, `joinRequestSender.ts`, `components/groups/GenerateInviteLinkModal.tsx` | `key=` through scan/banner/send; link creation via session action | none |
| e2e-infra | `app/tests/e2e/helpers/authenticated-inbox.ts` or `docker-compose.e2e.yml` + `scripts/` | NIP-42-enforcing endpoint for link keys | none |

New modules must not reuse the name "link" ambiguously: `membership/linkSuccessors.ts` is unrelated (recreated-group linking).

## Boundary Rules

- No direct imports across module boundaries; cross-module access only through declared seam contracts (below).
- Only `adminChannelTransportV1.ts` may import `sendInboxRumor` or gift-wrap helpers among admission modules (AC-CHAN-2 source scan).
- Inbox handlers (library frame) validate, persist and return; they never call account-scope client methods — follow-up work goes through `handle.enqueue` or a macrotask (learnings `941design-marmot-inbox-handlers-must-not`, `marmot-inbox-handler-follow-up-work`).
- Every store write from the composition root goes through `guarded()`; every subscription owner registers with `dispose` and checks `handle.leaseHeld()`.
- Pubkeys lowercased at every boundary.
- New IDB stores are added to all wipe fan-out sites: `groupSessionStores.ts` (per-group and full), `storage.ts` `clearAccountScopedIdbData`, `purgeLocalGroup` ports.
- New inbox kinds: `APP_INBOX_KINDS` + `flattenInboxKinds` + `DM_PLANE_SKIPPED_KINDS` + `createClient.ts` handler slot/`assertInput`.
- `relayBackup.ts` `BackupPayload` whitelist stays exactly `{version, createdAt, settings, userProfile}`.
- UI strings in `i18n.ts` (en + de).

## Seams

### Lead note N-S1 (after S1 review, 2026-12-01)
- The outbound join-request record keeps `adminPubkeyHex` (the URL's `admin=`) as the legacy auto-accept sponsor and now also stores `linkPubkey`. S7 owns switching co-admin-approved Welcomes to the admission-proof check keyed by `linkPubkey`/nonce (AC-JOIN-2); until S7 lands, a co-admin approval does not auto-accept.
- S12 MUST, when absorbing `createMakerLink` into the session action: (a) skip the orphan-10050 cleanup on `'exists-same'` (same key already stored — deleting would kill a live link on a retry; clean up only on `'not-allowed'`, `'exists-conflict'` or a persist throw), with a test for the same-key double call; (b) clear the creation guard on unmount (not only on dialog close) so an unseen link is not stored after navigation.
- S12 MUST add a test that fails if the create path stops taking its relays and publish port from the session (`linkRelaySet()` / `publishLinkKeyEvent`), mirroring the delete-side scan (VQ-S1-009 residual). Source-scan regexes for wiring should strip comments before matching.
- Link deletion goes only through `deleteMakerLink` (local removal first, then NIP-09 publish from memory); S4/S12 hook `link-deleted` into its `onRemoved` seam (fires right after local removal with the loaded record, before the NIP-09 publish; it is synchronous and never awaited, so the S12/S4 callback must catch its own async errors).

### Lead note N-S11 (after S11 review, 2026-12-02)
- Lock order: S10 inbound serial chain -> join-request acceptance per-group lock (`joinRequestAcceptance.runExclusive`). Nothing under the acceptance lock may await the S10 chain or enqueued work (non-reentrant).
- Every pending-row consume (S10 denial consume, S4 local deny/approve) runs under `runExclusive(groupId)`, tombstone written first; the arrival's bell rings under the same lock after the post-write re-check.
- The join-request badge is derived from stored rows at startup (`initJoinRequestCounts`), so decrementing a purged leftover row is correct.

### Lead note N-S12 (after S12 review, 2026-12-02)
- Admin authority for every admission flow is the ACTIVE admin set (listed AND holding a leaf: `group.activeAdmins()` / `isActiveAdmin`), never raw `group.admins`. Send side: `createAdminsOf`; receive side: `linkAdmission/activeGroupGates.ts` (member = `members()`). `createGroupGates`/chatHandler unchanged (separate decision).
- Roster-change hooks (`onAdminsChanged`/`onMembersChanged`) run as enqueued jobs outside the library frame; S5 hooks registered via `registerHooks` may send directly.
- `deleteLink` writes the AC-ADM-7 tombstone before removal on the inbound serial chain (`runExclusive`); inbound not-allowed paths reject (`'disposed'`) so the library redelivers.
- One calling-context contract for every hook slot of the service: no hook runs inside the library frame, so every hook may send directly. Firings that start from a group listener, an inbound handler or a timer (late attach, grace timer, link changes) go through the service's `defer` port (production: the session queue), never inline.
- The inbound ports `onSyncRequest` and `onRequestForwarded` run INSIDE the inbound serial chain: they may enqueue work but must never await enqueued work (deadlock).
- Own-demotion detection survives sessions: on a group's first sync of a session the admin-change `previous` is the stored overlay row's last `adminPubkeys` snapshot (read before it is overwritten); `undefined` only when no row exists (fresh install, deprecated row). A stateless reconciliation covers the case that seed misses (a sync overwrote the snapshot, then the session ended before the enqueued `onAdminsChanged` job ran): when the session-start gate fires, every attached group whose `activeAdmins()` does not name this account while the link store still holds a record with a private key (`groupHoldsKeyedLinks`) fires `onOwnDemotion` once per session, deduplicated against the transition path (cleared when the account is an admin again); an unreadable active-admin list skips the group and reports a reason code.
- UI-facing seam inputs carry no link private key: `isStillWanted` receives `{ nonce, ownerPubkey }`, `onRemoved` receives `{ groupId, nonce }`; the manage dialog holds a key-free list view.

### Lead note N-S4 (after S4 review, 2026-12-02)
- S5's handover builder MUST include only approval tombstones for which `isSettledApproval(groupId, nonce, requester)` is true (session seam `isSettledApproval`, module admission-outcomes): no armed confirmation timer, not restoring, no local approval still being recorded or held, no local approval of a non-member awaiting its Add, AND the approval is evidenced in this session (the requester holds a leaf now, or the tombstone itself arrived by handover; session memory, so after a restart an unevidenced approval is omitted: omission only loses vouching, never resurrects). An unsettled approval may still be dropped by its timer, so handing it over would vouch for something that gets restored.
- `pruneSettled` deletes only rows in the session's `uncounted` set (never by tombstone lookup) and never a triple with an approval in flight (`recordApproval` until `holdForAdd` or `consumeRequest` finishes). `onAddAtRisk` arms the timer even when `isMember` reads true; only `onMembersChanged` retires the `approvedHere` entry.

### Lead note N-S2 (after S2 review, 2026-12-01)
- S10 replaces the `groupSessionMembership` placeholder `inboxHandlers.adminChannel` (it resolves and drops) and MUST land before or with S12; S10's tests assert the registered handler is the real one.
- Sends triggered from inbound handling (S10 sync answers, S5 `request-forwarded`) go through `handle.enqueue`/a macrotask, never from inside the library frame (`sendInboxRumor` rejects `reentrant`; the transport would report a silent `failed`). Tests use `fakeAdminChannel`'s library-frame mode.
- Wire records are built only via the single mapper `toWireLinkRecord` (wire `makerPubkey` = link maker; local fields never leave). Placement: `isReplicableLink` lives in link-records (`inviteLinkStorage.ts`, beside `isExpired`/`isExpiredStub`); `toWireLinkRecord` lives in admin-channel (`linkAdmission/adminChannel.ts`, typed against the structural `WireLinkSource`). Neither module imports the other (a source-scan test enforces that `adminChannel.ts` has no import from link storage); callers such as S5 and S12 compose the two. S5 MUST filter with `isReplicableLink(record, now)` (it covers `isExpired`, stubs, legacy keyless records and empty relay sets) before calling `toWireLinkRecord` (handover = replicable links only; a legacy keyless live record is skipped, not sent), and send stubs as `WireLinkStub`.
- AC-CHAN-3 is re-verified by S13 over the real composition (co-owned).
- The library frame is live only until the inbound handler settles; work deferred from inside it (enqueue/macrotask) is NOT re-entry. `fakeAdminChannel` mirrors this.
- S5 MUST define and test the behaviour for a `request-forwarded` that would exceed `MAX_ADMIN_MESSAGE_BYTES` (requester-controlled seal/rumor; cannot be split): e.g. drop optional `link` context first, else treat as not forwardable and surface to the maker.
- Message size: the transport refuses a message over `MAX_ADMIN_MESSAGE_BYTES` (14000 UTF-8 bytes of `JSON.stringify(message)`, derived from the double NIP-44 wrap and a 64 KiB relay event) with outcome reason `'message-too-large'` for every recipient, and sends nothing. S5 MUST split a handover across several `link-handover` messages under `MAX_ADMIN_MESSAGE_BYTES` (measure with `adminMessageByteLength`), with an S5 test at 500 tombstones.
- `adminsOf` (injected into the v1 transport) MUST reject, not return `[]`, when the group is not held, so the channel refuses with `'admin-list-unavailable'` instead of silently sending to nobody. S12 wires it that way and tests it.

### Lead note N-S13 (S13 hardening, 2026-12-02)
- Competing Welcome of a held group (AC-ADM-9): the requester's auto-accept (`invitations/autoAccept.ts`, module admission-proof) accepts a pending Welcome of a group it already holds only when (a) the sponsor is an ACTIVE admin of that held group, (b) a persisted joined-via-request marker `{groupId, expiresAt = sentAt + OUTBOUND_JOIN_REQUEST_TTL_MS}` exists for it, and (c) both are re-checked inside the accept's verify callback. The marker lives in the outbound-request store (`outboundJoinRequests.ts`) and is written in the same IndexedDB transaction as the claim consume.
- Declared seam (wipe direction): `linkAdmission/admissionStateWipe.ts` (the single wipe fan-out of tombstones-parking) imports `deleteJoinedGroupMarker` / `clearJoinedGroupMarkers` from `outboundJoinRequests.ts` (admission-proof's store). Direction is wipe -> outbound only; `outboundJoinRequests.ts` imports nothing of linkAdmission. The S9 boundary test allow-list names exactly that one module (`../outboundJoinRequests`). Chosen over inversion (a registration hook) because the wipe sites already call one function and a hook would add module-load ordering risk to the account-reset path.
- The marker never reaches a request reader (its key has no `nonce`, so `isAccountRecord` rejects it), the reactive snapshot filters it, and it does not count toward `OUTBOUND_JOIN_REQUEST_CAP`.

### Lead decision D-S1V (Fable decider, after S1 verification, 2026-12-01)
- Link-private-key confinement is verified per story wherever the key is read, transported or stored: S2/S10 (`link-created` payload; reject and parking paths must not log payloads), S3 (unwrap, NIP-42 AUTH as link key), S4 (admission-proof signing, `expireLinkToStub`), S5 (handover/sync), S12 (composition; owns AC-PRIV-2 and holds the single repo-wide source scan: link private key read only from the link record, never passed to `console.*`, a URL builder, or `BackupPayload`). S7 holds only the public key: assert the admission proof and the outbound join-request record never contain the private key.
- Disjoint-relay discovery loss is PRE-EXISTING and unchanged by this epic: a requester resolves the 10050 only on its own default relays (`relay-planes.js` `resolveInboxRelays`); a clean miss falls back to the requester's defaults and `sendInboxRumor` still reports `delivered`. Same as today's `admin=` flow. Documented as a limitation (AC-DOC-1); no S6 test; tracked as a backlog finding.

### Lead decision D-S8 (after S8 review, 2026-12-01)
- Expired-record stubs live in `few-invite-links` (link-records), flagged `expiredStub: true`, with no private key or relays. `isExpired()` returns true for stubs, so every consumer treats them as expired.
- The stub lifetime constant `EXPIRED_STUB_RETENTION_MS` is defined once, in `inviteLinkStorage.ts`. S9 imports it and does not redefine it. S9 prunes stubs and counts them toward `MAX_TOMBSTONES_PER_GROUP` only through exported link-records functions, never through direct store access.
- Turning a live record into a stub (AC-ADM-8, S4) MUST go through a locked link-records function, `expireLinkToStub(nonce)`, added by S4 in `inviteLinkStorage.ts`. That function runs under `withNonceLock`, removes `privateKey` and `relays`, sets `expiredStub`, keeps `expiresAt`, and keeps `usageCount` and `label` so the maker's management view is unchanged. The unlocked `saveInviteLink` MUST NOT be used for this.
- Replicated records (S10 `link-created`, S5 handover) MUST be built via `buildReplicatedLinkRecord`, which owns the AC-SEC-3 clamp, and inserted via `insertLinkRecordIfAbsent`. S10 must not write its own clamp. Replicated handover stubs (S5) MUST be built via `buildReplicatedExpiredStub` (same untrusted-input validation and clamp) and inserted via `insertExpiredStubIfAbsent`; `buildExpiredStub` is for local, trusted use only.
- Every production caller of `insertLinkRecordIfAbsent` / `insertExpiredStubIfAbsent` (S10, S5, S12) MUST pass a session/account-bound `allowed()` predicate so a write queued behind an account wipe is refused (`'not-allowed'`). Wire `nonce` must match the generated nonce format and `groupId` must be length-bounded; tighten in S10 if not done in link-records. S11 adds `expiredStub` to `InviteLinkSlice`. S10 MUST reject a `link-created`/handover live record whose relay set is empty (`validRelayList` accepts `[]` today).


Contracts are frozen in `stories.json` `seams[]`; story IDs refer to `stories.json`.

| Seam | Producer -> consumers | Contract (summary) |
|---|---|---|
| LinkRecord | link-records (S8) -> S1, S3, S5, S10, S12 | `groupId, nonce, createdAt, expiresAt, privateKey, relays, makerPubkey`; insert-only; replicated `expiresAt` clamped to `min(createdAt, receivedAt)+24h`; excluded from backup |
| AdminChannel / AdminMessage | admin-channel (S2) -> S10, S12, S4, S5, S7 | `send(groupId, msg)`, `sendTo(groupId, admin, msg)`; six message types, each with `groupId`; recipients from current admin list at send time; never an MLS application message |
| TombstoneStore (+ parking) | tombstones-parking (S9) -> S10, S11, S3, S4, S5, S12 | ASYNC API (always `await store.has(...)` etc.); keyed `(groupId, nonce[, requester])`; lifetime clamp (≤ now+24 h) enforced inside `add()`; kept until `expiresAt+2d`; per-group cap 500 includes link-store stubs (evicted only via `removeExpiredStub`), `enforceCap(groupId)` after stub inserts (S4/S5); `removeApproval` for AC-ADM-3 restore (S4); `add()` returns an `AddTombstoneOutcome` (`'added' | 'merged' | 'unchanged' | 'evicted' | 'rejected' | 'expired'`) — callers (S4/S5/S10) MUST use the exported `isStored(result)` helper (non-stored outcomes include `'evicted'`, `'rejected'`, `'expired'`), treat not-stored as non-fatal, log a reason code only, never retry in a loop; parking bounded 200/account, 20/author, 24 h TTL, dedup `(author, sourceId)`; S12 runs `prune()` for both at session start and on an interval (`prune()` is a whole-store sweep across all local accounts, independent of the signed-in account); `createParkingStore`/`createTombstoneStore` accept an optional `allowed()` evaluated inside the write transaction, so S10/S12 MUST wire a session-bound `allowed()` (false once the session's account is cleared) to stop an in-flight park/add from committing under the old account; S12's composition test MUST assert both production stores are built with that predicate; there is no atomic "insert pending row unless tombstoned": `has()` then the row write spans two stores, so S11/S4 MUST serialize per group (or re-check after writing); parking account-cap eviction trims the heaviest author's oldest row (the sender only if it is itself the heaviest/tied) |
| AcceptRequestCore | join-request-core (S11) -> S3, S5 | one validation path for legacy inbox, link-key and forwarded requests; same input -> same outcome |
| LinkKey | link-key (S1) -> S3, S7, S12 | fresh keypair per link; `key=<npub>`; private key never in URL or logs |
| AdmissionProof | admission-proof (S7) -> S4 (send), autoAccept (verify), S13 | link-key-signed `(nonce, requester, approver, groupId)`; valid iff all bindings match the Welcome; arrival order irrelevant |
| HandoverSyncHooks | handover-sync (S5) -> admin-channel-inbound (S10), link-admission-service (S12), join-request-core (S11), composition root | S10 inbound gains optional `onHandoverMerged(groupId, from)` (ends the AC-HAND-2(b) wait); S12 service gains the `onRelayReconnect` hook slot (fed by `createClient` 4th arg `onPublicRelayRecovered` → MarmotContext → membership; ignored until session-start hooks ran); join-request storage gains `forgetJoinRequestRumorsSeen` (demotion drop clears seen marks so re-promotion re-shows undecided requests); `onSyncRequest` never awaits enqueued work; `onRequestForwarded` awaits only storage and the acceptance core (N-S11/N-S12) |

Module-to-story ownership: link-records S8, link-key S1, admin-channel S2, tombstones-parking S9, admin-channel-inbound S10, link-admission-service S12, join-request-core S11, link-key-receive S3, admission-outcomes S4, admission-proof S7, handover-sync S5, e2e-infra S6. `requester-ui-parse` is a secondary surface of S1 and S12. The integration story S13 owns no module.

## Implementation Constraints

- Admin-channel kind and admission-proof carriage use the library inbox (account-addressed, `sendInboxRumor`, signer-agnostic: NIP-07/NIP-46 accounts have no raw key). Link-key side uses raw link private keys (`unwrapAndOpen`, `createPrivateKeySigner`).
- Per-link-key AUTH: dedicated `SimplePool` per key via `createSimplePoolNetwork({ pool, authSigner })`, modelled on `client/transport.ts`; `ndkInboxAuth.ts` is not changed.
- `consentMatcher` is synchronous inside an IDB transaction — proofs must be persisted before matching.
- Library inbox handlers are at-least-once: dedupe on rumor id; reject only on local storage failure.
- `request-resolved approved` sent only after the approver's own Add commit survives (fork convergence may withdraw it: `own-change-lost`/`groupBranchSwitched`).
- Observation point for admin/member changes: `syncOverlayNow` in `groupSessionMembership.ts` (`liveAdmins` diff, `group.members()`); no demote UI exists — demotion arrives only as `componentChanged`.
- Existing `ownerPubkey` account-scope reads (`unreadStore.ts`, `scopeInviteExpiriesToOwner`) must keep working for replicated records.
- Unit harness preferred over mocks: real marmot clients + `FakeRelay` (`tests/unit/marmot/joinRequests.harness.test.ts`); new test dirs added to `tsconfig.tests-marmot.json`.
- E2E: publish via the app only; relay specs named `groups-*`.

## Order-Sensitive Composition

Yes. Composed flows and their whole-flow guarantees:

1. **Tombstones vs backfill / resurrection** — modules: tombstones-parking (`app/src/lib/marmot/linkAdmission/tombstoneStore.ts`), link-key-receive (`app/src/lib/marmot/linkAdmission/linkKeyReceive.ts`), join-request-core (`app/src/lib/marmot/joinRequestHandler.ts`), admission-outcomes (`app/src/lib/marmot/groupSessionMembership.ts`), admin-channel-inbound (`app/src/lib/marmot/linkAdmission/adminChannelInbound.ts`). Guarantee: for any interleaving of {request delivery, re-delivery, backfill, denial, approval, deletion, link-created, link-deleted}, a tombstoned `(groupId, nonce[, requester])` never yields a pending row, and `link-created` after `link-deleted` never revives the link.
2. **Parking vs admin-list change** — modules: tombstones-parking (`parkingStore.ts`), admin-channel-inbound, link-admission-service (`app/src/lib/marmot/linkAdmission/linkAdmissionService.ts`), admission-outcomes (`groupSessionMembership.ts` `syncOverlayNow`). Guarantee: a message whose author/receiver become admins later is applied exactly once after the change, regardless of arrival order; non-member floods cannot evict it.
3. **Handover merge** — modules: handover-sync (`app/src/lib/marmot/linkAdmission/handover.ts`), link-records (`app/src/lib/marmot/inviteLinkStorage.ts`), tombstones-parking. Guarantee: merge is commutative, idempotent and insert-only; stubs are never re-dated.
4. **Request-precedes-key** — modules: admin-channel-inbound, link-key-receive, join-request-core, link-records, tombstones-parking. Guarantee (AC-RECV-5): for all orderings of {key received, request published, promotion, online}, the pending row appears once the key is held.
5. **Concurrent approval** — modules: admission-outcomes (`app/src/lib/marmot/joinRequestApproval.ts`, `groupSessionMembership.ts`), admission-proof, tombstones-parking. Guarantee (AC-ADM-9): R joins exactly once, all three converge on one epoch, no lingering rows.
6. **Proof vs Welcome** — modules: admission-proof (`app/src/lib/marmot/linkAdmission/admissionProof.ts`, `app/src/lib/marmot/invitations/autoAccept.ts`, `app/src/lib/marmot/outboundJoinRequests.ts`). Guarantee (AC-JOIN-3): either arrival order auto-accepts iff a valid proof exists.

Property tests run at the assembled `linkAdmissionService` with a fake `AdminChannel` / `FakeRelay` harness (lowest layer exposing the assembled state); e2e is the conformance oracle.
