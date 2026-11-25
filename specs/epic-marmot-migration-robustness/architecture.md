# Architecture — Marmot migration robustness

Extends `specs/epic-marmot-library-adoption/architecture.md`. Read that first; its module map,
boundary rules and ADR-013 remain in force.

## Paradigm

Modular monolith, package-by-feature under `app/src/lib/marmot/`. Hexagonal seams at the library
(`@941design/marmot`) and at storage. Pure modules take ports and import no React; the composition
root is `app/src/context/MarmotContext.tsx`.

## Module Map

| Module | Purpose | Location | Owned data |
|---|---|---|---|
| overlay-state | `Group` fields (`deprecated`, `adminPubkeys`, `successor`, `recreatedFrom`, `recreatedTo`, `waitingMemberPubkeys`); helpers `markDeprecated` (idempotent, keeps first `reason`/`at`), `reviveGroup`, `isDeprecated`, a merge-preserving overlay write | `app/src/types/index.ts`, `app/src/lib/marmot/groupStorage.ts` | the overlay row fields listed |
| deprecation (new) | `claimLegacyGroups`, `deprecateAccountRows`, revival decision, `deleteDeprecatedGroup` (local-only purge reusing the purger's clear ports and `hasOtherOwner`); startup helpers consumed by composition: `claimLegacyOnce`, `claimPortOf`, `claimOwnerOf`, `listOwnerOf`, `listStoredGroupsWithoutClient`, `claimThenReconcile` (`deprecation/startup.ts`; `readLegacyAdmins` is a required injected parameter, the module never imports `legacy`) | `app/src/lib/marmot/deprecation/` | none beyond overlay rows |
| legacy (new) | `readLegacyAdmins(groupId)`; read-only TLS-prefix parser of the legacy serialized client state; imports no MLS library | `app/src/lib/marmot/legacy/` | read-only on `few-groups-state` |
| legacy-fixture (new, outside app) | capture script that builds `9eef568` in a scratch worktree and records IDB/localStorage of two profiles plus a manifest | `scripts/legacy-fixture/`; fixtures under `app/tests/fixtures/legacy-9eef568/` | committed fixture files |
| client-wipe | incompatible-wipe plan split from explicit wipe: build guard → checkpoint → deprecate → clear library-dependent state → `account.wipe` → checkpoint clear; resume runs the same idempotent tail | `app/src/lib/marmot/client/wipe.ts`, `client/lease.ts`, `groupSessionWipeCheckpoint.ts` | `few-group-wipe-checkpoints` |
| client-reconcile | takes full rows; skips deprecated and unowned rows; revives listed deprecated rows; purges only non-deprecated owned stale rows | `app/src/lib/marmot/client/reconcile.ts` | none |
| published-build | `fetchPublishedBuildId()` (bounded timeout, abortable, `null` on failure) shared by `useUpdateChecker` and the wipe guard (injected) | `app/src/lib/publishedBuild.ts`, `app/src/hooks/useUpdateChecker.ts` | none |
| group-session | admin snapshot in `syncOverlayNow`; explicit clear of `deprecated` on revival; action-layer `deprecated` guards next to the `fenced` checks | `app/src/lib/marmot/groupSessionMembership.ts`, `send/sendGroupRumor.ts`, `ChatStoreContext.tsx`, `PollStoreContext.tsx` | none new |
| recreation | `recreateGroup` (create → persist `recreatedTo`/`recreatedFrom`/`waitingMemberPubkeys` → classify key packages → invite); `legacyGroupId` in invite context; successor linking | `app/src/lib/marmot/membership/recreateGroup.ts`, `app/src/lib/marmot/invitations/inviteContext.ts` | the recreation fields; `legacyGroupId` on invite-context rumors |
| groups-ui | deprecated list/detail rendering, notice, delete, recreate, waiting members, i18n; the read-only view reuses `ChatStoreProvider`/`PollStoreProvider` and `ChatBox` (`readOnly`) and reads every history source on the group id alone (chat, polls, profiles, media cache incl. legacy 9eef568 attachment keys) | `app/pages/groups.tsx`, `app/src/components/groups/*`, `app/src/lib/i18n.ts` | none |
| deprecated-row (overlay-state) | `isDeprecated` (`app/src/lib/marmot/deprecatedRow.ts`, dependency-free, re-exported by `groupStorage`), `GroupDeprecatedError` / `assertGroupNotDeprecated` (`deprecatedGroupGuard.ts`) | `app/src/lib/marmot/` | none |
| explicit-wipe (touched by S3) | `clearAllGroupData` bare-row filter: an explicit wipe clears only the account's rows and unclaimed bare rows naming it, so another local account's unclaimed legacy rows survive (AC-DEP-2) | `app/src/lib/marmot/groupSessionStores.ts` | none |
| composition | claim effect independent of the lifecycle effect; exclude deprecated rows from `dmOverlay`, unread and invite-expiry init; wire the incompatible plan and build guard | `app/src/context/MarmotContext.tsx` | React state only |

## Boundary Rules

- No direct imports across module boundaries; cross-module access only through each module's
  `index.ts` (adoption Boundary Rules).
- `legacy/` imports nothing from `@941design/marmot*`, `ts-mls`, or `@internet-privacy/marmot-ts`.
- The incompatible path never calls `clearAllGroupData`; that function stays for explicit wipes.
- Every overlay writer goes through the merge-preserving write; no writer drops deprecation or
  recreation fields except `reviveGroup` (which removes `deprecated` and `successor` only).
- Accepted pre-existing coupling: `groupStorage.ts` (overlay-state) already imports `clearProfileRequestMemos`, `clearAllPendingDirectInvites` and `sanitizeStoredAvatar`, and is imported directly by `MarmotContext`, `storage.ts` and the `groupSession*` modules. These predate this epic and are not introduced by it; they are not refactored here.
- idb-keyval `update()` stays banned; use `get`/`set`/`del`.
- All new user text through `i18n.ts` (en, de). No relay publish other than gift wraps (1059) and
  MLS messages (445).

## Seams

- `readLegacyAdmins: (groupId) => Promise<string[] | 'unknown'>` — legacy → deprecation, injected by composition (`MarmotContext` imports it from the `legacy` index and passes it to `claimLegacyOnce` / `claimThenReconcile`; `deprecation/startup.ts` has no `legacy` import).
- `deprecation/startup.ts` helpers — deprecation → composition (`MarmotContext`): `claimLegacyOnce`, `claimPortOf`, `claimOwnerOf`, `listOwnerOf`, `listStoredGroupsWithoutClient`, `claimThenReconcile`.
- `clearAllGroupData` bare-row filter (AC-DEP-2) — explicit-wipe, touched by S3 in `groupSessionStores.ts`; the incompatible path still never calls it.
- `IncompatibleWipePlan` / `deprecateAccountRows(account, reason)` — deprecation → client-wipe
  (injected through `AccountLifecycleOptions`).
- `fetchPublishedBuildId(options?: { timeoutMs?, fetchImpl?, signal? }) => Promise<string | null>` — published-build → client-wipe (injected into the guard by composition), update banner.
- `BuildGuard.check(signal?: AbortSignal) => Promise<'proceed' | 'stale-build' | 'unverifiable'>` — client-wipe (`client/buildGuard.ts`, `createPublishedBuildGuard`) → `StoreWipeGuard.wipe`; an aborted signal answers `unverifiable`.
- `isDeprecated(row)` — overlay-state → group-session guards, groups-ui, composition.
- `activeGroups` (non-deprecated rows) — composition → every live-feature consumer (DM membership, contacts, profile, watchers, banners, awaiting requests).
- `retireDeprecatedCounters` → `unreadStore.dropUnreadCount` (keeps the read mark) — deprecation → unread, declared S4 dependency.
- `PurgeOptions.precondition` — deprecation (`deleteDeprecatedGroup`) → group-session purger; evaluated inside `withGroupLock`, guarded runs are never shared.
- `InviteContextPayload.legacyGroupId?: string` — recreation → invitations (wire, kind 21064).
- `updateRecreationFields(id, owner, update)` / `linkSuccessorStored(...)` — overlay-state single-transaction writers of the recreation fields and `successor` (owner row only; `linkSuccessorStored` requires `deprecated` and `isEligibleRecreator` inside the transaction); recreation and group-session are the only callers.
- `isCurrentKeyPackageEvent(event)` — invitations; optional fail-closed pre-filter on the shared key-package inviter (strict subset of the library's own selection rule), wired by group-session for every invite.
- `recreatedFromMembers` on the new group's row — recreation → group-session `legacyGroupFor`; decides who is a former member after the deprecated row is deleted. Local only.

## Implementation Constraints

- Claiming migrates a legacy row to the owner key (`${owner}:${id}`, as `saveGroup` already does)
  rather than rewriting in place; a stale pre-adoption tab then only creates a bare-key duplicate,
  which the next claim drops without touching the owner row (AC-STATE-5).
- Claim only rows whose `memberPubkeys` contain the account (AC-DEP-1/2); the claim runs from the
  stored overlay, independent of client readiness and of the library lease (AC-DEP-11), is
  idempotent and monotonic, and is serialised with an app-level Web Lock per account.
- Claim happens-before the reconcile of that account; reconcile never sees an unclaimed legacy row
  as an owned stale row.
- Build guard at the head of `StoreWipeGuard.wipe`, before `attempted = true` and before the
  checkpoint write; dev exemption keyed on `process.env.NODE_ENV !== 'production'`; refusal is a new
  `unsupported` reason (`stale-build` / `unverifiable`) surfaced by the UI.
- Deprecated groups have no live handle: the UI reads `adminPubkeys`/`memberPubkeys` from the overlay.
- Deleting a deprecated group requires the lease (AC-VIEW-7) and uses `hasOtherOwner` to keep shared
  per-group history.
- Legacy fixture capture: marmot-ts fork `cb0025c` and ts-mls fork `9f0c7bd` are reachable over
  anonymous HTTPS (rewrite the lockfile's `git+ssh`); `@rotheric/visuals` is private but the copy
  installed in `app/node_modules/@rotheric/visuals` is the exact pinned commit `0f27a82` — copy it
  into the scratch worktree. Verify the scratch install (this host's npm drops random `.js` files).
  Never run npm in the main tree for this.
- The decoder format is inferred, not known: RFC 9420 GroupContext TLS prefix, extensions list,
  legacy Marmot group-data extension `0xf2ee`. The fixture decides; any mismatch returns `'unknown'`.
- Unit tests in new directories must be added to `app/tsconfig.tests-marmot.json` `include`.
  E2E specs needing the relay must be named `groups-*.spec.ts`; update the CLAUDE.md e2e counts.

## Order-Sensitive Composition

Yes. This epic composes order-sensitive subsystems.

1. **Incompatible wipe with crash resume** — modules: client-wipe (`app/src/lib/marmot/client/wipe.ts`,
   `client/lease.ts`, `app/src/lib/marmot/groupSessionWipeCheckpoint.ts`), deprecation
   (`app/src/lib/marmot/deprecation/`), overlay-state (`app/src/lib/marmot/groupStorage.ts`).
   Guarantees: no destructive step before the build guard passes; for every stop point the next
   startup ends with all rows of the account deprecated and history intact; deprecation precedes the
   library wipe; at most one wipe per page load; only the wiped account changes; first
   `reason`/`at` preserved.
2. **Claim → reconcile → revival/sync at startup** — modules: deprecation, client-reconcile
   (`app/src/lib/marmot/client/reconcile.ts`), group-session (`app/src/lib/marmot/groupSessionMembership.ts`),
   composition (`app/src/context/MarmotContext.tsx`). Guarantees: claim happens-before reconcile;
   reconcile skips deprecated and unowned rows; revival precedes `syncListed` and clears `deprecated`
   explicitly; revival and purge of one id are mutually exclusive (`withGroupLock`).
3. **Multi-tab and stale-tab overlay writers** — modules: overlay-state, deprecation, group-session.
   Guarantees: any interleaving of claim (two tabs), lease-holder sync and stale legacy writes
   converges to the same row; deprecation/recreation fields are never lost except via revival.
4. **Recreate** — modules: recreation (`app/src/lib/marmot/membership/recreateGroup.ts`,
   `app/src/lib/marmot/invitations/inviteContext.ts`), overlay-state. Guarantees: the link is durable
   before the first invite; a stop never re-offers "Recreate"; `legacyGroupId` only in the invitee's
   gift wrap.
5. **Whole flow (AC-INV-1)** — all of the above: claimed/deprecated history is never deleted except
   by the user's delete, an explicit wipe, or leaving a live group.
