# Cross-Admin Admission of Link Join Requests

> **Status:** request / pre-spec. Hand to `/base:feature` to produce the
> implementation spec + acceptance criteria.
>
> **Requester decisions are locked** (§1.1). Search "DECISION:" for them.
> Resolves BACKLOG finding `promoted-admin-does-not-see-a-group-link-join-request`.
> One review pass (Fable, 2026-12-01) is folded in; §8 records the findings.

## 1. Intent

In a group with more than one admin, **every admin sees every pending join
request and can admit (or deny) it, regardless of which admin created the invite
link the requester used.** An admin who was promoted after the link was created,
or who receives the link only after the request was sent, is included.

### The defect being fixed

A link join request is a NIP-59 gift wrap addressed **only** to the admin whose
npub is in the link (`admin=` parameter; p-tag at `joinRequestSender.ts:95`,
`sendInboxRumor({ to: admin })` at `:106`). Co-admins never receive it. Even if
they did, they would drop it: the handler accepts a request only when its nonce
is in the receiving admin's **local** invite-link store
(`joinRequestHandler.ts:172`), and link records never leave the device that
created them. Denial is likewise local-only (`groupSessionMembership.ts:711`).

Observed in production (2026-12-01 three-phone demo) and reproduced by
`app/tests/e2e/groups-cross-admin-admission.spec.ts`. Both tests currently fail
exactly at the first admin who did not make the link (the link maker sees the
request in 0 s).

### 1.1 Locked decisions

- **DECISION (per-link admission key):** each invite link gets a freshly generated
  secp256k1 keypair. Requesters gift-wrap the join request **to the link's public
  key**, not to an admin. Every current admin holds the link's private key and can
  therefore unwrap, validate and act on the request on their own. There is no
  threshold or multisignature scheme: a t-of-n key would require several admins
  to be online to decrypt, which defeats the intent.
- **DECISION (admin channel abstraction):** all admin-only state (link keys and
  records, deletions, request outcomes, handover, sync) goes through one
  interface, "send to the group's other admins". Its v1 transport is a NIP-59
  gift wrap per admin. A **hidden admin MLS group** is the planned upgrade
  transport (§7). It must be swappable without touching the admission flow.
- **DECISION (no group-wide broadcast of admin state):** admin-only state is
  **not** sent as an MLS application message to the main group, because every
  member (not only admins) receives those.
- **DECISION (receive path, 2026-12-01):** the app runs **its own subscription**
  for link keys. `@941design/marmot` is not extended.
- **DECISION (relay authentication, 2026-12-01):** assume optimistically that inbox
  relays accept NIP-42 authentication from a link key. The assumption is
  validated by tests only (§5), with no up-front relay survey.
- **DECISION (backup, 2026-12-01):** link records, link keys and tombstones are
  **not** part of the relay backup. A restored admin recovers through
  `link-sync-request` (§2.7).
- **DECISION (post-demotion read window, 2026-12-01):** accepted. A demoted or
  removed admin may read requests on links that are still live, for up to 24 h.
  Live links are not rotated on demotion.
- **Rejected alternative: forward-only.** Under forward-only, the admin who
  receives a request forwards it over the admin channel, with no link keys. It
  fails whenever the link maker is offline, which is exactly the case that
  multiple admins exist to cover. It is kept only as the compatibility path for
  old clients (§4).

### 1.2 Verified premise

"A non-admin (including a demoted admin) cannot admit anyone" is enforced by
**receiving clients**, not only by the UI. `decideCommitAuthorization`
(`marmot-engine/dist/core/commit-authorization.js:15`) allows a non-admin commit
only for self-update / SelfRemove, and it is wired into ingest through
`adminPolicyCallback` (`marmot/dist/client/client-config.js:14`). Holding a link
key therefore grants **read** access to requests, never admission. Unverified:
the same-account device-add exception.

## 2. Behavior

### 2.1 Creating a link

1. The admin generates the link as today. The app also generates a link keypair.
2. The link URL carries the link's public key (new parameter, e.g. `key=<npub>`)
   alongside `join` and `name`. `admin=` stays for old-client compatibility (§4).
3. **Relay addressing:** the link maker publishes a kind-10050 inbox-relay list
   **signed by the link key**, containing only the link maker's inbox relay URLs
   and no other fields. Requesters then call `sendInboxRumor({ to: linkKey })`
   unchanged: the library resolves 10050 → 10002 → defaults
   (`inbox-send.js:3`), so the send side needs no library change. (The library
   uses `to` for both the encryption key and the relay resolution,
   `create-client.d.ts:1509-1518`, so "wrap to the link key, publish on the
   maker's relays" cannot be expressed any other way without a library change.)
4. The full link record (`groupId`, nonce, `createdAt`, `expiresAt`, link private
   key, `ownerPubkey` = creator) is persisted locally **and** sent as
   `link-created` over the admin channel to every other current admin.
5. Each admin stores received records in its invite-link store. Fields that are
   local by nature stay local and are not replicated: `usageCount` counts only
   approvals by this admin, `label` is not replicated, and `expiryNotified`
   is per admin. Expiry notifications (`inviteExpirySweep.ts`) fire only for
   the owner.

### 2.2 Requesting to join (requester side)

Unchanged UX. The rumor is gift-wrapped to the **link key** (`key=` from the
link). Clients that predate this feature ignore `key=` and send to `admin=` (§4).

### 2.3 Receiving requests (every admin)

- Every admin receives kind 1059 events p-tagged to the link keys of all
  non-expired links it holds, and unwraps them with the link's private key.
- **Own subscription (DECISION §1.1):** `@941design/marmot`'s inbox subscribes on
  `'#p': [account]` only and unwraps with the account signer
  (`subscription.js:467`, `:567`). The app therefore runs its own subscription
  for link keys: per-key filters, unwrap with the link private key, its own
  seen-set, deferral/retry, and the integrity checks below. It does not reuse
  the library inbox.
- **Relay authentication:** where a relay serves gift wraps only to the
  authenticated recipient, the admin authenticates (NIP-42) **as the link key**
  on a **dedicated connection per link key**. The current `ndkInboxAuth.ts` holds
  one signer and one recipient per relay session (`:23`, `:71`), so a shared
  socket does not work. Unverified: whether common relays accept several AUTH
  identities on one socket. Do not rely on it. Acceptance of AUTH from a key
  whose only event is its 10050 is assumed (DECISION §1.1) and checked by tests.
- **Unwrap integrity:** because this path bypasses the library's unwrap, the app
  must verify the seal signature and `seal.pubkey === rumor.pubkey`. A request is
  bound to the link key **that actually decrypted the wrap**, not to the rumor's
  sender-controlled p-tag.
- **Backfill:** when an admin starts listening on a link key (new link, handover,
  sync, or coming back online), it backfills from **`createdAt − 2 days`**
  (NIP-59 wraps are backdated by up to two days; cf. `INBOX_BACKFILL_OVERLAP_S`).
  Backfill is **paginated**: relays cap filters, and the e2e strfry returns at
  most 500 events, newest first. Each link key keeps a persisted seen-set.
- **Acceptance criterion (request-precedes-key):** a join request must become
  visible to an admin even when the request **predates that admin's receipt of
  the link key**. The order in which request and key arrive must not matter.
  This includes an admin promoted after the request was sent, and an admin that
  was offline when both the link and the request were published. The pending
  row appears once the key is received (live, without a reload), and it survives
  a reload.
- Validation stays as today (nonce known, not expired, not deleted, not
  tombstoned; requester not already a member; dedupe), plus: the decrypting key
  must be the key of the link the nonce belongs to.
- Every admin gets the Groups badge for a pending request, not only the link
  maker.

### 2.4 Approving

- Any admin approves via the existing approval path (`joinRequestApproval.ts`).
- **New work, membership-driven cleanup:** every admin removes its pending row,
  and decrements the badge, once it sees the requester admitted to the group
  (the Add commit). Today rows are removed only by `consumeRequest` and by TTL
  (`groupSessionMembership.ts:460`).
- The approving admin also sends `request-resolved { outcome: approved }` over
  the admin channel. This covers an approval that failed after its commit was
  made.
- **Concurrent approval:** `already-member` occurs only if the second admin had
  already ingested the first Add. Truly simultaneous approvals produce competing
  commits (and possibly two Welcomes). The library has fork handling
  (`branch-switched` disposition), but the outcome is unverified. The spec phase
  must define the expected end state: the requester joins exactly once, both
  admins converge on one epoch, no error is shown, and no row lingers. It must
  also cover this with an e2e test.

### 2.5 Denying

- Denial sends `request-resolved { outcome: denied }` over the admin channel. Every
  admin removes the row and records a **denial tombstone** `(nonce, requester)`
  until the link expires. Backfill never resurrects a tombstoned request. The
  requester is still not notified (unchanged).
- **A re-request after denial** (same requester, same link) stays suppressed while
  the tombstone lives. A request via a *different* link is a new request.
- **Approval wins:** a denial for a requester who is already a member is ignored.
  A denial that arrives **before** the Add commit is applied: the row is removed.
  The later Add then shows the requester as a member, and nothing reappears.

### 2.6 Deleting / expiry

- Deleting a link sends `link-deleted { groupId, nonce }` over the admin channel.
  Every admin drops the private key, stops listening, and keeps a **deletion
  tombstone** for the nonce until the original expiry. A `link-created` that
  arrives after its `link-deleted` (wrap timestamps are randomised) is ignored.
- Expiry (~24 h, `isExpired`) is evaluated locally by every admin. No message is
  sent. Tombstones are pruned at expiry.

### 2.7 Admin set changes & recovery

- **Promotion:** **every** admin that observes a promotion commit sends the new
  admin a `link-handover`: all non-expired link records it holds for the group,
  including deletion and denial tombstones. Handover is idempotent, and the
  receiver merges the records. One promoter holding every link is therefore not
  a single point of failure.
- **Recovery:** an admin whose link store is incomplete (restored, cleared
  storage, new install) sends an idempotent `link-sync-request { groupId }`. Any
  admin answers with a `link-handover`.
- **Demotion / removal / leave:** the admin is dropped from the channel's
  recipient set. They keep link keys they already hold until those links expire
  (≤ 24 h). Per §1.2 they cannot admit anyone. Their remaining *read* access is a
  privacy question (§3).
- The recipient set is always derived from the main group's current admin list,
  never stored separately.
- An admin's own second device (if multi-device is supported; unverified) is not
  among "other admins". The spec phase decides whether a self-addressed copy is
  sent.

### 2.8 Admin channel messages

A new app inbox rumor kind (`APP_INBOX_KINDS`). Payload `type` is one of
`link-created`, `link-deleted`, `link-handover`, `link-sync-request`,
`request-resolved`, `request-forwarded` (§4). Every payload carries an explicit
`groupId`.

**Authentication and binding (required):**
- The receiver must itself be an admin of `groupId`. The rumor author
  (seal-authenticated) must be a current admin of `groupId` in the receiver's
  own group state.
- `link-created` is **insert-only**. An existing nonce bound to a different group
  or key is rejected, so an admin of group A cannot overwrite a record of group B.
  `ownerPubkey` must equal the seal author. `expiresAt` is clamped to
  `createdAt + DAY_MS`.
- `link-deleted` and `request-resolved` apply only when the nonce maps locally to
  the same `groupId`. Before that record is known, they are kept as tombstones
  (§2.5, §2.6).
- **Parking, never drop on first sight:** a message that fails the admin check
  (for example, a `link-handover` that arrives before the receiver has processed
  its own promotion, or a `link-created` from an admin whose promotion the
  receiver has not ingested yet) is **parked**. The parking store is bounded,
  and its TTL is the link lifetime. Parked messages are re-evaluated on every
  admin-list change. The library inbox marks a wrap seen once the handler
  resolves, and throwing buys only a bounded number of counted retries
  (`DEFAULT_MAX_PROCESSING_FAILURES`), so the handler must park and resolve. It
  must not throw.

## 3. Privacy check (CLAUDE.md invariant)

- No profile data is broadcast. The requester's nickname now reaches all admins
  of the group instead of one. Each copy travels in an addressed, encrypted gift
  wrap, which the invariant allows.
- Link private keys travel only inside gift wraps to admins.
- The link key's kind-10050 event contains relay URLs only. That is not profile
  data, but it is a public event, and its existence reveals that the link exists.
- **Owner-accepted (2026-12-01):** a demoted or removed admin can decrypt
  requester nicknames and npubs on links that are still live, for up to 24 h.
  The owner accepted this window. Links are not rotated on demotion.
- **Metadata exposure to relays:** NIP-42 authentication as a link key from each
  admin's connection lets the relay correlate the admin set of a link, and the
  p-tagged link key lets a relay count requests per link. Neither reveals
  profile data. Both should be acknowledged in the spec.

## 4. Edge cases & compatibility

- **Old-format links** (no `key=`): links expire after ~24 h, so the transition
  window is about one day. Requests to an old link keep today's behaviour and
  reach the link maker only.
- **Old requester client on a new link:** it sends to `admin=`, so the request
  reaches only the link maker. The link maker **forwards** it over the admin
  channel (`request-forwarded`, carrying the verified request), so co-admins
  still see it. If the maker is offline, co-admins see it once the maker comes
  online. This is a documented limitation of old clients.
- **Co-admin on an older app version:** it ignores admin-channel messages and
  keeps today's behaviour. Nothing breaks.
- **Admin offline when the link is created:** it receives the record from the
  relay-held gift wrap later, then backfills (§2.3).
- **Link deleted while a co-admin is approving:** the approval in flight
  completes. Later requests for that nonce are dropped once `link-deleted`
  arrives.
- **Persistence:** link private keys and tombstones must survive reloads
  (IndexedDB). They are **not** in the relay backup (DECISION §1.1). After a
  restore, the admin re-obtains them via `link-sync-request`. If every admin of a
  group loses its store, live links stop working. They expire within 24 h, so
  admins create new ones.

## 5. Testing

- `app/tests/e2e/groups-cross-admin-admission.spec.ts` (exists, currently red) is
  the acceptance test. It covers two admins (creator's link, promoted admin
  approves) and three admins (promoted admin's link, third admin approves). It
  checks every admin sees the request live and after a reload, the requester
  joins, and no stale request rows remain.
- Add e2e for request-precedes-key (§2.3):
  - (a) A co-admin is **offline** while the link is created and the request is
    sent; it sees the request after coming back.
  - (b) The request is sent **before** a member is promoted; after promotion, the
    new admin sees it without a reload (handover + backfill).
- Add e2e: denial by one admin removes the row for all admins, and it does not
  reappear for an admin promoted afterwards (tombstone in handover).
- Add e2e: **simultaneous approval** by two admins converges (§2.4).
- Add e2e against a relay that **enforces NIP-42 for gift-wrap reads**. The e2e
  `strfry.e2e.conf` has no auth configured, so the default e2e relay cannot
  exercise the per-link-key authentication path. This test is the validation of
  the optimistic relay-authentication assumption (DECISION §1.1).
- Unit:
  - admin-channel authentication and binding: non-admin author, receiver that is
    not an admin, cross-group nonce overwrite, `expiresAt` clamp;
  - parked-message release on admin-list change;
  - tombstone ordering (delete before create, denial before request);
  - unwrap integrity (seal signature, seal and rumor author mismatch, request
    bound to the decrypting key);
  - paginated backfill from `createdAt − 2 d`.
- Update `docs/behavior/` (group administration / invite links topic) in the
  same run.

## 6. Open questions — all resolved (2026-12-01)

1. Library vs. app receive path → **the app's own subscription** (§1.1, §2.3).
2. Relay authentication per link key → **optimistic**, validated by tests only
   (§1.1, §5).
3. Link records in the relay backup → **no** (§1.1, §4).
4. Post-demotion read window → **accepted** (§1.1, §3).

## 7. Out of scope / planned upgrade

- **Hidden admin MLS group** as the admin-channel transport: one message per
  update instead of one gift wrap per admin, and MLS removal as built-in
  rotation. Costs:
  - admin-group membership must mirror the main group's admin list, which needs
    a repair loop for failed adds and must mirror demotion and leave;
  - new admins see no prior history, so handover and sync are still needed;
  - every group-facing UI path must hide the admin group.

  It is worth it when groups commonly have many admins or more admin-only
  features appear. The §1.1 abstraction exists so this swap does not touch
  admission.
- Key rotation of live links on admin demotion (declined, §1.1).
- Removing `admin=` from links, once old clients are gone.
- The slow request catch-up after an admin reload, seen while writing the e2e
  spec: the request row took more than 60 s after a full reload, versus 0 s
  without one. Track separately if it reproduces.

## 8. Review findings folded in (Fable, 2026-12-01)

- **H1** The send side was also blocked: the library uses `to` for both the
  encryption key and relay resolution. → Link-key 10050 (§2.1.3).
- **H2** NIP-42 as the link key does not fit the single-signer auth session. →
  Dedicated connection per key, plus an AUTH-enforcing e2e relay (§2.3, §5).
- **H3** The admin check dropped messages that arrive before the promotion they
  depend on. → Parking (§2.8).
- **H4** Backfill resurrected deleted links and denied requests. → Tombstones
  carried in handover (§2.5–§2.7).
- **H5** Backfill from `createdAt` missed backdated wraps, and the app-side
  unwrap lacked integrity checks. → `createdAt − 2 d`, pagination, seal
  verification (§2.3).
- **M1** Payload binding (insert-only, `groupId`, clamp, owner = author) (§2.8).
- **M2** Membership-driven row cleanup is new work (§2.4).
- **M3** Simultaneous approval needs a defined outcome and a test (§2.4, §5).
- **M4** Handover from every admin, plus `link-sync-request` (§2.7).
- **M5** Privacy: post-demotion read window and relay metadata (§3).
- **M6** Old requester client: forwarding by the link maker (§4).
- **LOW** Bind requests to the decrypting key; local-only record fields; denial
  before Add; own second device; unit-test list. All folded into the sections
  above.
- Also corrected: the citation `joinRequestSender.ts:99` → `:95` / `:106`.
