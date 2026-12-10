# Marmot migration robustness — Acceptance Criteria

## Terminology

- **legacy row** — an overlay row in `few-groups-meta` without `accountPubkey`, written by a
  pre-adoption build.
- **deployed legacy build** — commit `9eef568`, the build few.chat serves as of 2026-11-24
  (`https://few.chat/version.json`). It is the baseline for legacy data.
- **legacy fixture** — device data captured from browser profiles that ran the deployed legacy
  build: IndexedDB (`few-groups-meta`, `few-groups-state`, chat, poll, reaction, edit, media and
  member-profile rows) plus the identity localStorage keys (`lp_*`). Produced by a committed,
  re-runnable capture script that lives outside `app/`'s dependency tree and builds `9eef568`
  in a scratch worktree. The captured files are committed as test fixtures, together with a
  manifest recording, per profile and group, the admin list and member list the legacy build
  reported at capture time. The fixture MUST contain:
  - at least two profiles that share at least one group;
  - a group with several admins;
  - a group whose admin is not its creator;
  - a group seen from a member who joined by Welcome and is not an admin;
  - a group whose admin set changed after creation;
  - every stored shape of the serialized state the legacy build writes (raw bytes and an
    object with a `bytes` field, where the build produces both);
  - a kind-30443 key-package event published by the legacy build.
- **group history** — a group's chat rows, poll data, reactions, edits, media and member
  profiles.
- **deprecated group** — an overlay row carrying `deprecated: { reason, at }`, with `reason`
  `legacy` or `incompatible`.
- **owning account (legacy row)** — the local account whose pubkey is in the legacy row's
  `memberPubkeys`.
- **eligible recreator** — for a deprecated group with a non-empty `adminPubkeys`, an account
  whose pubkey is in it; for one without (admins unknown), any account whose pubkey is in
  `memberPubkeys`.
- **incompatible wipe** — the handling of the library's `storeIncompatible` event, including
  its crash-resume path (`resumeWipeCleanup`).
- **explicit wipe** — user-initiated "reset all data" and "wipe this device" (`resetAllData`,
  `wipeApplicationGroups`).
- **published build id** — the `version` field of `/version.json`; **bundled build id** —
  `NEXT_PUBLIC_BUILD_VERSION` compiled into the running tab.
- **recording transport** — the relay-publish recording harness used by the adoption epic's
  AC-PRIV-1/2.

## Known TAGs

- **STATE** — overlay deprecation state and admin snapshot (S1).
- **LEG** — legacy admin decoder and fixture (S2).
- **DEP** — deprecate-instead-of-purge (S3).
- **VIEW** — deprecated group view and local delete (S4).
- **REC** — admin-initiated re-creation (S5).
- **VER** — upgrade guards (S6).
- **DOC** — behaviour documentation (S7).
- **INV** — cross-cutting invariants.

## Overlay deprecation state and admin snapshot (S1)

**AC-STATE-1** — Marking a group deprecated MUST persist `deprecated: { reason, at }` on its
overlay row, and afterwards loading the group's chat, polls, reactions, edits, media and member
profiles MUST return the same rows as before marking.

**AC-STATE-2** — When the session syncs a live group into the overlay, the row's `adminPubkeys`
MUST equal the library's current (active) admin list for that group whenever that list is
non-empty. After an admin is added or removed and the group syncs again, the stored snapshot MUST
reflect the change. An empty current list MUST NOT overwrite the snapshot: `adminPubkeys` holds the
last known non-empty admin list, and its absence means the admins were never known.

**AC-STATE-3** — An overlay row written before this epic (no `adminPubkeys`, no `deprecated`)
MUST still load and render as a normal live group when it is in `groups.list()`.

**AC-STATE-4** — When a deprecated row's group id appears in `groups.list()` for the owning
account (the user rejoined the still-living group), the row MUST become a live group again:
`deprecated` and `successor` are removed, the history is kept and shown, and all group actions
are available. A later sync of that group MUST NOT set `deprecated` again.

**AC-STATE-5** — After a stale pre-adoption tab writes a legacy (ownerless) row for a group id
that the owning account already holds as a deprecated row, the account's groups list MUST show
exactly one entry for that id, and its `deprecated.at`, `adminPubkeys`, `successor` and
`recreatedTo` MUST be unchanged. The next claim MUST drop the stale duplicate without modifying
the owner's row.

## Legacy admin decoder (S2)

**AC-LEG-1** — For every profile and group in the legacy fixture, `readLegacyAdmins(groupId)`
MUST return exactly the admin pubkeys recorded in the fixture manifest, including for the
several-admins, non-creator-admin, joined-by-Welcome, changed-admin-set and every stored-shape
cases.

**AC-LEG-2** — For a missing state entry, a state blob that is structurally undecodable within
its public group state (truncated before the end of the ratchet-tree vector; a GroupContext field
or extension with broken length/framing; a non-canonical (overlong) length prefix; a ratchet-tree
length that overruns the blob or leaves no private state), a state written in a format other than
the deployed legacy build's, or a state whose group-data extension is absent, `readLegacyAdmins`
MUST return `'unknown'` and MUST NOT throw. The private-state tail and the ratchet-tree contents are
never parsed: a blob cut inside the private tail, a length-preserving byte change inside the
ratchet tree, or a ratchet-tree length that is wrong but stays within the blob still returns the
admins from the complete GroupContext (pinned by tests). Content corruption that keeps the framing
intact is not detectable without MLS verification and is out of scope.

**AC-LEG-3** — Modules under `app/src/lib/marmot/legacy/` MUST NOT import
`@internet-privacy/marmot-ts`, any `ts-mls` package, or any `@941design/marmot*` package, and
this story MUST NOT change `app/package.json` dependencies. A unit test scans every source file
under that directory (including its transitive relative imports) and fails on a forbidden
import; the scan is a guard for the boundary rule, while AC-LEG-1 carries the behaviour.

**AC-LEG-4** — Decoding every fixture group MUST leave `few-groups-state` byte-identical.

## Deprecate instead of purge (S3)

**AC-DEP-1** — On the first startup of the new build over a legacy fixture profile, every legacy
row whose `memberPubkeys` contains the signed-in account MUST become a deprecated group with
reason `legacy`, owned by that account (`accountPubkey` set), with `adminPubkeys` from the
decoder (absent when it returns `'unknown'`) and its group history intact. The account's groups
list MUST contain exactly one entry per such group id (no ownerless duplicate). A legacy row has
exactly one owner: when several local accounts on the device are named in its `memberPubkeys`, the
first account to start the new build claims it; later accounts get no row for it (its group history
stays on the device).

**AC-DEP-2** — A legacy row whose `memberPubkeys` does not contain the signed-in account MUST
stay unchanged: not deprecated, not purged, not shown to that account.

**AC-DEP-3** — An overlay row that carries `accountPubkey`, is not deprecated, is absent from
`groups.list()`, and was not hit by an incompatible wipe MUST still be purged with its history
(the existing interrupted-leave behaviour).

**AC-DEP-4** — On an incompatible wipe, every overlay row of the affected account MUST become
deprecated with reason `incompatible`, keeping `name`, `memberPubkeys`, `adminPubkeys` and its
group history. The rows MUST be marked deprecated **before** the library account store is
wiped. The library store MUST still be wiped and the client reinitialised once.

**AC-DEP-5** — If the process stops at any point between the start of an incompatible wipe and
the client's reinitialisation, the next startup MUST end with every affected row deprecated and
its history intact.

**AC-DEP-6** — An incompatible wipe MUST NOT delete or modify overlay rows or group history
belonging to another local account.

**AC-DEP-7** — A deprecated group MUST keep its `reason`, `at` and history across further
startups, reconciliations and incompatible wipes, except when AC-STATE-4 revives it.

**AC-DEP-8** — Deprecation MUST clear the deprecated group's pending direct invites, join
requests, invite links and held invite contexts, and none of them MUST resurface as an
actionable item afterwards.

**AC-DEP-9** — An explicit wipe MUST remove deprecated groups and their history exactly as it
removes live groups.

**AC-DEP-10** — A stub raising `storeIncompatible` on every client build MUST still cause at
most one incompatible wipe per page load followed by `unsupported` (adoption AC-WIPE-3
unchanged), and the rows deprecated by that one wipe MUST keep their history.

**AC-DEP-11** — Legacy rows owned by the signed-in account MUST be deprecated and listed even
when the client bootstrap ends `unsupported` or `waiting` (signer without NIP-44, signer
timeout, lease held by another tab), whenever the signed-in account is verified (local key, or a
NIP-46 account bound via `get_public_key`). For a NIP-07 extension signer the stored account may be
stale, and claiming is permanent (AC-DEP-1), so claiming and listing wait until the extension
reports its current account; while it is unavailable no group of the stored account is listed
(the waiting state is shown instead).

**AC-DEP-12** — Claiming MUST be idempotent and monotonic: running it repeatedly, or
concurrently from two tabs of the same account, MUST yield the same single deprecated row per
group id, with the first `deprecated.at` preserved.

**AC-DEP-13** — A legacy row whose `memberPubkeys` contains the signed-in account MUST NOT be
purged by reconciliation, whatever the relative timing of claim and reconcile at startup. A
legacy row that names no local account MUST NOT be purged either.

## Deprecated group view (S4)

**AC-VIEW-1** — A deprecated group MUST appear in the owning account's groups list, visually
marked as unavailable, and opening it MUST show its chat and poll history.

**AC-VIEW-2** — For a deprecated group, each group action — send text, send image (button, paste
and drop), react, edit, delete message, vote, create poll, invite, remove member, rename, change
admins, leave — MUST be absent from the UI AND MUST be refused by the action layer when called
directly. A unit test calls each action function for a deprecated group and observes no storage
write and no relay publish on the recording transport.

**AC-VIEW-3** — A deprecated group MUST show one short notice that the group is no longer
available on this version. For eligible recreators the notice also says that it can be
recreated. The notice MUST be translated (en, de).

**AC-VIEW-4** — Deleting a deprecated group (danger-outline action, with confirmation) MUST
remove its overlay row and its group history from the device, MUST keep group history that
another local account's row with the same group id still uses, and MUST NOT publish anything to
a relay. If an older tab rewrites a bare legacy row after deletion, the account that deleted
the group MUST skip that row on startup. A different local account named in the legacy row
remains eligible to claim it.

**AC-VIEW-5** — Deprecated groups MUST NOT contribute members to live DM membership
(`selectDmMembership`). A former member who is reachable only through a deprecated group stays
reachable through `knownPeers` and not otherwise.

**AC-VIEW-6** — A deprecated group MUST NOT raise unread counters, notifications or the
notification bell.

**AC-VIEW-7** — Only the tab holding the account lease MAY delete a deprecated group. A waiting
tab MUST NOT offer the delete action.

## Admin-initiated re-creation (S5)

**AC-REC-1** — "Recreate group" MUST be offered to eligible recreators of a deprecated group and
MUST NOT be offered to anyone else.

**AC-REC-2** — Recreating MUST create a new group with the deprecated group's name and the
recreator as admin. It MUST pre-select every pubkey in the deprecated group's `memberPubkeys`
except the recreator and blocked peers.

**AC-REC-3** — Before the first invitation is sent, the deprecated row MUST record
`recreatedTo: <new group id>` and the new row MUST record `recreatedFrom: <deprecated group id>`
and `waitingMemberPubkeys`. A process stop at any point after the link is persisted MUST NOT
lead to "Recreate group" being offered again for that deprecated group. A stop between group
creation and link persistence MUST leave at most one new group with no invitation sent. If
the library committed the new group, startup and a retry in the same session MUST recover
the original successor. A different group with the same name MUST stay independent.

**AC-REC-4** — A pre-selected member whose key package passes the library's invite check MUST
receive a normal pending invitation (no auto-accept). Every other pre-selected member MUST be
listed in the new group as "waiting for update" (persisted in `waitingMemberPubkeys`) and MUST
NOT be invited automatically later. The admin MAY invite a waiting member explicitly, which
re-checks that member's key package at that moment.

**AC-REC-5** — A kind-30443 key package from the legacy fixture (published by the deployed
legacy build) MUST classify its member as "waiting for update" and MUST never be passed to the
library's invite call.

**AC-REC-6** — The invite context of an invitation from a group with `recreatedFrom` MUST carry
`legacyGroupId` (that id) only when the invitee is in the deprecated group's `memberPubkeys`.
The field is optional, validated like `groupId` (lowercase hex, same length bound), and
gift-wrapped to the invitee only.

**AC-REC-7** — On an invitee device holding the deprecated group named by `legacyGroupId`, a
pending invitation MUST link that deprecated group (store `successor`) only when the inviter is
an eligible recreator of it. A link MUST NOT remove "Recreate group": an eligible recreator
still sees it as "Recreate anyway" next to the link.

**AC-REC-8** — A `legacyGroupId` that is malformed, names no deprecated group on the device, or
comes from an inviter who is not an eligible recreator MUST be ignored for linking. The
invitation itself MUST behave as a normal invitation.

**AC-REC-9** — On the recreator's device, the deprecated group MUST link to the new group after
re-creation and MUST stay deprecated (not deleted).

## Upgrade guards (S6)

**AC-VER-1** — A unit test MUST fail when the library's `CURRENT_CODEC_VERSIONS` (engine state
format, `ts-mls` pin) or `ENVELOPE_FORMAT` differ from committed expected values. Its failure
message MUST state that changing them deprecates every group on every device.

**AC-VER-2** — Before performing an incompatible wipe, the tab MUST fetch the published build
id (bounded timeout). If it differs from the bundled build id, or cannot be fetched (network
failure, non-OK response, malformed body, timeout), the tab MUST NOT wipe or
deprecate anything; it MUST show the existing update prompt (or a "cannot verify version" state
when the fetch failed) and retry on the next startup. When the ids match, the wipe proceeds. In a non-production build
(`NODE_ENV !== 'production'`, where `/version.json` does not exist), the check is skipped and the
wipe proceeds. No destructive step (checkpoint write, deprecation, clear, library wipe) runs
before the check passes.

**AC-VER-3** — In the two-tab scenario where tab A runs build N, tab B runs build N+1 with a
changed codec stamp, `/version.json` publishes N+1, B wrote the store and closed, and A then
acquires the lease, A MUST leave B's groups and history untouched and MUST show the update prompt.

**AC-VER-4** — A refused incompatible wipe MUST end the client bootstrap `unsupported` with
reason `stale-build` (published id differs) or `unverifiable` (fetch failed), which the UI
renders as distinct translated (en, de) messages. A refusal MUST NOT consume the page load's
single wipe attempt: if the same page load later passes the check, the wipe proceeds once.

## Behaviour documentation (S7)

**AC-DOC-1** — The `docs/behavior/` topic documents covering group lifecycle, invitations and
local data MUST state, as current behaviour:
- when a group becomes deprecated;
- that its history stays until the user deletes it;
- who may recreate it;
- that nothing is re-invited or announced automatically;
- that a rejoined group becomes live again.

The `docs/behavior/README.md` index MUST list every changed document. (This criterion is
structural by nature: documentation is checked for the presence of these statements.)

## Cross-Cutting Invariants

**AC-INV-1** — For any generated sequence of startups, reconciliations, incompatible wipes
(including process stops inside them), library-listed group sets, stale-tab legacy writes and
user actions (excluding explicit wipes, the deprecated-group delete, and an explicit leave of a
live group), the group history of a legacy row owned by the account, or of a row hit by an
incompatible wipe, MUST never be deleted. The property test fails on the first sequence that
loses a row.
Spans modules: client-wipe, deprecation, overlay-state, client-reconcile, group-session, composition, published-build

**AC-INV-2** — End-to-end, on the relay bucket (spec file named `groups-*`):
- Two browser profiles seeded from the legacy fixture (sharing a group) start on the new build.
  Both MUST show the shared group deprecated with its history.
- An eligible recreator MUST recreate it, and the second profile MUST receive the pending
  invitation, see its deprecated copy linked to it, accept it, and exchange a message in the new
  group.
Spans modules: legacy, deprecation, client-reconcile, recreation, groups-ui, composition

**AC-INV-3** — Over the re-creation, invitation and deprecated-group-delete flows, the recording
transport of the acting account MUST observe only kind-1059 and kind-445 events, and the
`legacyGroupId` value MUST appear in no published event other than the invitee's gift wrap, nor
in any group data or rumor a non-former member can decrypt. (Amended 2026-11-25, S9 review: an
invitee's own key-package republication, kind 30443, is outside the acting account's transport.)
Spans modules: recreation, deprecation, groups-ui

**AC-INV-4** — For any generated interleaving of claims (one or two tabs), lease-holder syncs,
revivals and stale pre-adoption legacy writes over the same group ids, the resulting overlay
rows MUST, after one further claim (the next startup), be identical to those of every other
interleaving of the same operations, and
`deprecated`, `successor`, `recreatedFrom`, `recreatedTo`, `waitingMemberPubkeys` and
`adminPubkeys` MUST be lost only through a revival (and then only `deprecated` and `successor`).
The property test fails on the first interleaving that diverges or loses a field.
(Amended 2026-11-25, S9 review: the convergence clause covers stale legacy writes that leave the
row's content unchanged and syncs that carry a non-empty admin snapshot. A content-changing stale
write is resolved by AC-STATE-5 — kept if it precedes the claim, dropped otherwise — and is
covered by AC-INV-1; revivals apply to already-claimed deprecated rows.)
Spans modules: overlay-state, deprecation, group-session

**AC-INV-5** — For any generated incompatible-wipe run (one or several accounts, any stop point,
any restart count, build guard passing or refusing, a stub raising `storeIncompatible` on every
build), these MUST hold: no destructive step precedes a passing build guard; deprecation of the
wiped account's rows precedes the library store wipe; after the next completed startup every row
of that account is deprecated with its first `reason` and `at`; at most one wipe runs per page
load; rows of other accounts are unchanged. The property test fails on the first run that
violates one.
Spans modules: client-wipe, deprecation, overlay-state, published-build

**AC-INV-6** — For any generated stop point in recreation and any mix of key-package outcomes
(valid, none-found, timed-out, legacy kind-30443) among pre-selected members, these MUST hold:
no invitation is published before the `recreatedTo` / `recreatedFrom` link is persisted; once
persisted, "Recreate group" is not re-offered after restart; a legacy or unusable member is never
passed to the library's invite call and is recorded in `waitingMemberPubkeys`; no member is
invited without an explicit admin action beyond the initial pre-selected set. The property test
fails on the first violating run.
Spans modules: recreation, overlay-state, groups-ui

## Manual Validation

| MV id | Behavioral intent | Gap evidence | Owner | Blocked on | Adjudicated |
|-------|-------------------|--------------|-------|------------|-------------|
