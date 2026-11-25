# Marmot migration robustness

**Status:** pre-implementation
**Created:** 2026-11-24
**Ships with:** `specs/epic-marmot-library-adoption/` — one production deploy (decision Q5).

## Problem

The library-adoption epic (`specs/epic-marmot-library-adoption/`) replaced the hand-rolled
Marmot flow with `@941design/marmot` and chose "no backwards compatibility". On an existing
device, its first startup purges every pre-adoption group. The standing reconciliation
`reconcileOverlayGroups` (`app/src/lib/marmot/client/reconcile.ts:10`) purges each overlay row
absent from `client.groups.list()`, which is every legacy row, and the purge clears the row's
chat, polls, media and member profiles. Users lose their groups and history without notice, and
nothing tells an admin how to get a group back. Production still serves the legacy build
`9eef568` (`https://few.chat/version.json`, built 2026-07-25), so every active user is affected.

The same loss recurs on every future incompatible upgrade. The library stamps each stored record
with its engine state format **and the exact `ts-mls` commit SHA**
(`@941design/marmot/storage` `CURRENT_CODEC_VERSIONS`, check in `dist/storage/envelope.js:174`)
and rejects any mismatch as `storeIncompatible`. The app then wipes all local group data
(`app/src/lib/marmot/client/lease.ts:139`, adoption AC-WIPE-1). A pin bump, a rollback deploy, or
a stale tab reading a newer tab's records all trigger it, and two builds can wipe each other in
turn.

Some things survive the cutover and need no work:
- the user's key and npub (the identity layer is untouched);
- DMs (NIP-17, outside the adoption's scope);
- DM reachability between former co-members (`lp_knownPeers_v1` is append-only and not cleared
  by the group wipe; ADR-002).

## Solution

Groups this device can no longer operate become **deprecated** instead of being deleted. A
deprecated group keeps its name, members, admins and history. It is shown read-only with a short
notice, and only the user can delete it. Admins of a deprecated group can **recreate** it: this
creates a new group with the same name and pre-selects the former members for invitation.
Invitations follow the normal pending-invitation flow; nothing is sent automatically. If the
user is later re-invited into a still-living group, the deprecated row simply becomes live again.

A one-time decoder reads the admin lists of legacy groups from the legacy MLS state. From now on
the overlay keeps an admin snapshot, so a later incompatible wipe can deprecate groups with their
admins known.

Three guards keep this from recurring:
- a unit test makes any change of the library's stored-format stamp a deliberate decision;
- a tab refuses an incompatible wipe while a newer build is published and asks the user to
  reload instead;
- deprecation is crash-safe.

## Scope

### In Scope

- `deprecated`, `adminPubkeys`, `successor`, `recreatedFrom`, `recreatedTo` and
  `waitingMemberPubkeys` overlay fields, plus the admin snapshot on sync.
- Legacy admin decoder over `few-groups-state`, with a legacy fixture captured from the deployed
  legacy build `9eef568`.
- Reconciliation and incompatible-wipe handling that deprecate instead of purge, crash-safe and
  multi-account-safe. Revival of a deprecated row when its group returns.
- Read-only deprecated-group view, action-layer guards, manual local delete, en/de copy.
- Admin-initiated re-creation with member pre-selection, "waiting for update" members, and a
  successor link through the invite context.
- Codec-version guard test. Extend the existing update checker (`useUpdateChecker`,
  `/version.json`) so that a tab behind the published build refuses an incompatible wipe.
- Amendments to the adoption epic's conflicting ACs (see Relationship to Other Epics).
- Behaviour docs for the affected topics.

### Out of Scope

- Changing the library's version stamp (stamp `ts-mls` by serialization format instead of commit
  SHA, migration hooks, "newer stamp means reload" inside the library). That work belongs in the
  `@941design/marmot` repository. This epic adds only the app-side guards.
- Decoding legacy state written before `9eef568` (marmot-ts 0.5.1 generation). Such groups
  report admins as unknown, so any former member may recreate them (decision Q4).
- Explaining signer-caused group unavailability (NIP-46 re-approval, NIP-07 without `nip44`;
  MIG-6).
- Replaying history under unregistered rumor kinds after an upgrade (MIG-7).
- Cleaning up orphaned legacy stores (`few-groups-state`, `few-keypackages`, legacy localStorage
  keys; MIG-8).

## Design Decisions

1. **Deprecate, never auto-delete** (owner, 2026-11-24). Rows become `deprecated` when they are
   pre-adoption rows or are hit by an incompatible wipe. Their history is deleted only by the
   user's explicit delete or an explicit wipe (decision Q3).
2. **Which rows deprecate.** A legacy row (no `accountPubkey`) deprecates with reason `legacy`.
   Rows hit by an incompatible wipe deprecate with reason `incompatible`. Any other overlay row
   that is absent from `groups.list()` and not deprecated keeps the existing purge (interrupted
   leave or removal), so a deliberate leave never leaves a ghost behind. Reconciliation never
   touches deprecated rows except for revival (decision 9).
3. **Legacy row ownership.** A legacy row is claimed by (deprecated for) the local account whose
   pubkey is in its `memberPubkeys`. Claiming sets `accountPubkey`. Rows that name no local
   account stay untouched and hidden. Legacy deprecation runs from the stored overlay alone and
   does not wait for client readiness, so users whose signer ends `unsupported` still see their
   old groups.
4. **Crash-safe incompatible wipe.** Deprecation is written before the library store is wiped,
   using the existing wipe checkpoint, so a stop at any step resumes into the same end state. It
   affects only the wiped account's rows. Explicit wipes keep deleting everything.
5. **No automatic re-invite, no retry, no notification DM** (decisions Q2, Q4). Members without a
   usable key package are recorded as "waiting for update". The admin invites them later
   explicitly. Legacy kind-30443 key packages count as unusable.
6. **Who may recreate** (decision Q1 = c). The admins recorded for the deprecated group, or any
   former member when the admins are unknown.
7. **Legacy admin decoder** (decision Q1a). This is a dedicated, minimal decoder derived from the
   deployed legacy build's code in git history (`9eef568`: `ts-mls` fork
   `941design/ts-mls#9f0c7bd`, `marmot-ts` fork `941design/marmot-ts#cb0025c`).
   - It imports no MLS library, old or current, so the one-time decoder is not tied to any pin.
   - It reads only what is needed to reach the Marmot group-data extension's admin pubkeys.
   - It returns `'unknown'` on any failure.
   - Its fixture is captured by running `9eef568` in a scratch worktree with a committed capture
     script, kept outside `app/`'s dependency tree.
8. **Admin snapshot on the overlay.** Whenever the session syncs a live group, it records
   `adminPubkeys` from the library's admin API (ADR-013).
9. **Revival.** When a deprecated row's group id reappears in `groups.list()` for the owning
   account, the row becomes live again and keeps its history (decision, 2026-11-24).
10. **Recreation is an ordinary group creation.** Invitations are normal pending invitations
    (ADR-002, pull-only, no auto-accept). Blocked peers (ADR-008) and the recreator are never
    pre-selected. The link `recreatedTo`/`recreatedFrom` is persisted before the first invite, so
    a crash cannot produce a duplicate from the same device.
11. **Successor link trust** (decision, 2026-11-24). The invite context carries `legacyGroupId`
    only to former members. A recipient links its deprecated group only when the inviter is an
    eligible recreator of it. A link never removes the ability to recreate: eligible recreators
    keep "Recreate anyway". Concurrent recreation by two eligible users (two groups) is an
    accepted limitation.
12. **Stale-tab guard** (decision, 2026-11-24). Before an incompatible wipe, the tab compares the
    published build id with its bundled one. If they differ, or the published id cannot be
    fetched, it does nothing destructive and shows the existing update prompt. A rollback deploy
    still wipes, because the rolled-back tab then matches the published id. The existing update
    banner stays dismissible.
13. **Codec-version guard.** A unit test pins `CURRENT_CODEC_VERSIONS` and `ENVELOPE_FORMAT`.

## Constrained by ADRs

- **ADR-002** — pull-only invitations; ever-known peers keep former co-members reachable.
- **ADR-008** — block is a deny layer at every peer signal channel (pre-selection and linking
  exclude blocked peers).
- **ADR-013** — consume the Marmot client; admin and membership come from the library's APIs.

## Technical Approach

### `app/src/types/index.ts`, `app/src/lib/marmot/groupStorage.ts`

`Group` gains these optional fields:
- `deprecated?: { reason: 'legacy' | 'incompatible'; at: number }`
- `adminPubkeys?: string[]`
- `successor?: { groupId: string; inviter: string }`
- `recreatedFrom?: string`
- `recreatedTo?: string`
- `waitingMemberPubkeys?: string[]`

Storage helpers mark, revive and merge rows without touching history. A merge rule keeps the
deprecation fields when a stale pre-adoption tab rewrites a legacy key.

### `app/src/lib/marmot/client/reconcile.ts`, `app/src/context/MarmotContext.tsx`

Legacy claiming and deprecation run from the stored overlay before or independently of
bootstrap, filtered by `memberPubkeys` containing the account. `reconcileOverlayGroups` skips
deprecated rows (reviving those listed again) and keeps the purge for the remaining stale rows.

### `app/src/lib/marmot/client/lease.ts`, `app/src/lib/marmot/groupSessionStores.ts`, `app/src/lib/marmot/groupSessionWipeCheckpoint.ts`

The incompatible-wipe callback is split from the explicit-wipe callback. The incompatible path
works in four steps:
1. Check the published build id.
2. Deprecate the account's rows under the checkpoint.
3. Clear the library-dependent state listed in AC-DEP-8.
4. Wipe the library account store.

`resumeWipeCleanup` resumes the same sequence.

### New module `app/src/lib/marmot/legacy/`

`readLegacyAdmins(groupId): Promise<string[] | 'unknown'>` over `few-groups-state`. The fixture
and its manifest live under `app/tests/fixtures/legacy-9eef568/`. The capture script lives under
`scripts/legacy-fixture/`.

### `app/pages/groups.tsx`, group components and group action modules

Deprecated groups render as described in AC-VIEW. Action functions check `deprecated` and refuse
the call, so the UI is not the only guard.

### Re-creation (`app/src/lib/marmot/invitations/`, invite-context kind 21064)

Re-creation reuses the existing create-group, key-package lookup and invite paths. The invite
context content gains the optional `legacyGroupId`, and `parseInviteContextContent` validates it.

### `app/src/hooks/useUpdateChecker.ts`

A pure `fetchPublishedBuildId()` is shared by the banner and the wipe guard.

## Stories

- **S1 — Overlay deprecation state and admin snapshot** — fields, merge and revive helpers, admin
  snapshot on sync. Covers AC-STATE-*.
- **S2 — Legacy fixture and admin decoder** — capture script, committed fixture and manifest,
  decoder. Covers AC-LEG-*.
- **S3 — Deprecate instead of purge** — legacy claiming independent of readiness, reconciliation,
  crash-safe incompatible wipe, explicit-wipe separation. Covers AC-DEP-*.
- **S4 — Deprecated group view** — read-only UI, action-layer guards, notice, manual delete, DM
  gating exclusion, i18n. Covers AC-VIEW-*.
- **S5 — Admin-initiated re-creation** — recreate action, pre-selection, waiting members,
  `legacyGroupId`, successor link. Covers AC-REC-*.
- **S6 — Upgrade guards** — codec-version guard test, stale-tab wipe guard. Covers AC-VER-*.
- **S7 — Behaviour docs and adoption amendments** — `docs/behavior/` updates and the adoption AC
  edits listed below. Covers AC-DOC-*.

## Acceptance Criteria

See [`acceptance-criteria.md`](./acceptance-criteria.md).

## Relationship to Other Epics

- **epic-marmot-library-adoption** — ships in the same deploy and must never be deployed alone.
  This epic amends the following adoption ACs (the adoption files are edited in the same change):

  | Adoption AC | Amendment |
  |---|---|
  | AC-WIPE-1 | `storeIncompatible` still wipes the library store and reinitialises once, but the app deprecates the account's rows (AC-DEP-4) instead of `clearAllGroupData`. Only the library-dependent state of AC-DEP-8 is cleared. |
  | AC-WIPE-2 | The startup purge applies only to non-deprecated rows with `accountPubkey`. A seeded pre-adoption row becomes deprecated (AC-DEP-1), not removed. |
  | AC-WIPE-3 | Unchanged (AC-DEP-10). |
  | AC-CTX-1 | Invite-context content is `{groupId, name}` plus an optional `legacyGroupId` (AC-REC-6). |
  | Spec Non-Goals | "No migration of existing local group state" and "existing local groups are wiped" are replaced by deprecation. "Orphaned legacy stores left inert" stays. |

- BACKLOG finding `marmot-incompatible-wipe-legacy-ownerless-data` — resolved by AC-DEP-6 and
  AC-VIEW-4 (no cross-account deletion on deprecation or delete).

## Collected migration issues (origin of this epic)

| ID | Issue | Disposition |
|---|---|---|
| MIG-1 | First startup purges the pre-adoption overlay and history. | S3 |
| MIG-2 | Groups vanish without notice (cutover and every `storeIncompatible`). | S3, S4 |
| MIG-3 | No path back into a group. | S5 |
| MIG-4 | Version stamp includes the exact `ts-mls` SHA; any mismatch wipes. | S3 (deprecate, not wipe), S6 (guards); library-side change out of scope |
| MIG-5 | Stale tabs keep running an older bundle after a deploy. | S6 |
| MIG-6 | Signer regressions are not explained. | Out of scope; legacy groups are still shown (AC-DEP-11) |
| MIG-7 | Unregistered rumor kinds are never replayed. | Out of scope |
| MIG-8 | Legacy stores are never cleaned up. | Out of scope |
| MIG-9 | Pre-adoption chat history is deleted. | S3, S4 (kept read-only) |
| MIG-10 | Incompatible wipe can delete another account's rows. | S3, S4 |

## Non-Goals

- Restoring old MLS state, or moving old history into the recreated group.
- Automatic re-invite, automatic invite retry, or automatic recreation.
- Any DM notification about the migration.
- Wire interop between old and new builds in groups.
- Any public broadcast of profile or group data (privacy invariant, CLAUDE.md).

## Amendments

- 2026-11-24 — Owner decisions Q1 (admins, any-member fallback), Q1a (legacy decoder), Q2 (no
  automatic retry), Q3 (manual deletion only), Q4 (no DM), Q5 (single deploy with the adoption).
- 2026-11-24 — After spec validation and adversarial review, the owner decided:
  - only eligible recreators' invitations link, and "Recreate anyway" stays available;
  - a tab behind the published build refuses the incompatible wipe;
  - a rejoined deprecated group revives as live;
  - the legacy baseline is the deployed build `9eef568`, and older states decode as unknown.

  Also added: crash-safe ordering, legacy ownership by `memberPubkeys`, action-layer guards, the
  adoption AC amendments table, fixture diversity, and the AC-INV-3 mechanism.
- 2026-11-24 — Narrowed AC-LEG-2 (S2 review): truncation is detected within the public group
  state only; the private-state tail is never parsed, and a cut there still yields the correct
  admins from the complete GroupContext. Rationale: parsing ts-mls private state would couple the
  one-time decoder to the legacy library's internals for no gain in admin correctness.
- 2026-11-24 — Narrowed AC-LEG-2 further (Fable review): "corrupted" means structurally
  undecodable (length/framing). Length-preserving content changes cannot be detected without MLS
  verification; a byte change inside the ratchet tree is pinned as still returning admins.
- 2026-11-24 — Narrowed AC-LEG-2 a third time (S2 examiner VQ-S2-009): only framing that is
  detectable without parsing the ratchet tree or private tail is required to yield 'unknown'
  (tree length overrunning the blob or leaving no private state, non-canonical length prefixes,
  broken GroupContext/extension framing). A wrong in-range tree length is undetectable by design
  and pinned as still returning the GroupContext admins.
- 2026-11-24 — Clarified AC-STATE-2 (S1 review): `adminPubkeys` is the last known non-empty
  active-admin list; an empty current list never overwrites it, and absence means "never known".
  Rationale: the library's admin policy prevents the last admin from leaving, so an empty list
  only arises from broken or pre-adoption states, where the last known admins are the best answer.
- 2026-11-24 — Owner decision (S3 review): a legacy row has exactly one owner — the first local
  account named in its members to start the new build. Further local accounts on the same device
  get no deprecated copy (rare case; history stays on the device). Recorded in AC-DEP-1.
- 2026-11-24 — Amended AC-DEP-11 (S3 review): for NIP-07 extension signers, claiming and listing
  of old groups wait until the extension reports its current account, because the stored account
  can be stale and the first claim is permanent (AC-DEP-1). Verified accounts (local key, NIP-46)
  are unaffected. Rationale: prefer a visible waiting state over permanently assigning old groups
  to — or showing them to — the wrong account.
- 2026-11-25 — Lead decision (S5 review): a successor link may also be recorded when the invite
  context arrives after the invitation was already accepted (late context, or auto-accept first).
  It links only when the sender is an admin of the joined group and an eligible recreator of the
  deprecated group (AC-REC-7 still governs the pending path). A stale stored successor is never
  cleared (AC-INV-4: only revival removes it); the view shows a link and "Recreate anyway" only
  while the linked group or its invitation exists on the device, otherwise plain "Recreate".
- 2026-11-25 — Lead decision (S5 review): "Recreate anyway" asks for confirmation, because it
  re-invites every former member; plain "Recreate group" stays one click.
- 2026-11-25 — Lead decision (S6 review): a refused incompatible wipe shows two distinct states
  instead of only the update prompt. "Stale build": the published build differs; the tab shows
  Reload and does not retry for that page load. "Cannot verify": the published build could not be
  read; the tab retries automatically with growing pauses (1 min doubling to 10 min). The build id
  is `<sha>[-dirty]-<epoch>`, unique per deploy.
- 2026-11-25 — Amended AC-INV-3 and AC-INV-4 (S9 review). AC-INV-3 is evaluated on the acting
  account's transport and additionally excludes the id from group-encrypted data. AC-INV-4's
  convergence holds after one settling claim, for content-preserving stale legacy writes and
  syncs with a non-empty admin snapshot; content-changing stale writes follow AC-STATE-5 by
  design (order-dependent) and are protected by AC-INV-1 (no loss).
- 2026-11-25 — Closed finding `marmot-incompatible-wipe-legacy-ownerless-data` ("Define account wipe
  handling for ownerless legacy group data"; behavior: "Some legacy rows in shared groups carry no
  ownership metadata and remain ambiguous during a single-account wipe."). This epic defines the
  policy: ownerless legacy rows are claimed by the first local account named in their members
  (AC-DEP-1, AC-STATE-5) and are never purged; the incompatible wipe claims then deprecates the
  wiping account's own rows only (AC-INV-5; `deprecation/incompatibleWipePlan.ts`
  `deprecateAccount`: claim best-effort, then `deprecate(owner)`), leaving other accounts' rows
  unchanged. No AC text changed.
