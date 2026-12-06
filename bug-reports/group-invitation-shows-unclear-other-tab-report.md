# Bug: Group invitation shows an unclear other-tab warning

Backlog slug: `group-invitation-shows-unclear-other-tab` (2026-12-06), anchor `app/pages/groups.tsx:1170`.

## Symptom
After the phone camera opened the demo invitation, the user saw "Groups are active in another tab." The message
comes from the per-account group-client Web Lock (`marmot:<pubkey>`): another tab or installed-app view of the
same account holds it. The text names neither what to do nor that the invitation stays usable. Whether a second
tab or an installed app view held the lock on the phone was not verified.

## Expected
The warning explains that Few is open in another tab or window and how to continue (close it there). The
invitation completes in this tab once the lock is released, without reopening the link.

## Scope (Fable scoping, 2026-12-06)
- Copy only, through one shared `GroupsLeaseHeldAlert` component (keeps `data-testid="groups-lease-held"`),
  replacing the alerts in groups.tsx (~620, ~956, ~1168) and JoinRequestCard.tsx (~116); check DeprecatedGroupDetail.tsx.
  - en: "Few is already open in another tab or window. Close it there to use groups here."
  - de: "Few ist bereits in einem anderen Tab oder Fenster geöffnet. Schließe es dort, um Gruppen hier zu nutzen."
- No "use here" takeover button: safe lease handoff depends on the open multi-tab design questions (owner decision).
- Check whether the English Error thrown at MarmotContext.tsx (~869/884) reaches the UI untranslated.
- Update docs/behavior/groups.md §"One active tab per account".
- Tests: groups-multi-tab.spec.ts asserts the old copy (line ~28) — update it and extend it so a waiting tab's
  invite join completes after the holder tab closes; update unit tests groups-availability.test.ts and viewRender.ui.test.ts.

## Reproduction
groups-multi-tab.spec.ts already reproduces the warning with two tabs of one account; the new assertion on the
recovery path (invite completes after closing the holder) is the regression check.
