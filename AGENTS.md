# Project documentation

Write all project documentation in English, including maintainer handoffs and troubleshooting notes, regardless of the language used in conversation.

## Review artifacts

Save screenshots, visual comparisons, and other review files in the Git-ignored `artifacts/` directory at the project root so the host can access them directly. Create it as needed and group related files in subdirectories such as `artifacts/layout/`. Use relative links within reports and share project-relative paths with the user. Avoid VM-only paths such as `/mnt/data`.

## Debugging live simulators

Before instrumenting a live session, save and verify a restorable copy of each browser's identity and group state outside the presenter's temporary directory. Keep backups private and out of Git. Test diagnostic hooks in a disposable session first. Check dependencies in the page where the hook runs and catch errors in async WebSocket handlers so a failed probe cannot terminate the presenter.

## Live screenplay

When the user's entire message is `demo` (case-insensitive, ignoring surrounding whitespace), execute [DEMO.md](DEMO.md) as a live performance. Use the staged simulator configuration or its documented production default. Drive the actual phones through the final hold, observe the minimum reading times, and advance between scenes without requesting confirmation.
