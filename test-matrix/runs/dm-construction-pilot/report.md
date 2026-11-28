# Direct-message construction mutation matrix

The dedicated constructor test file now owns recipient and extra tags, timestamp and kind, rumor IDs, text and image envelopes, and optional feedback build metadata. The mutation-round files previously split these behaviours across three files. The late relay acknowledgement test remains with the transport timing regression.

Freezing the clock in the ID comparison removes the possibility that a timestamp change satisfies the assertion about tags. The exact tag assertions cover omitted and empty extra tags separately, and retain the feedback requirement anchors.

## Results

| Contract metric | Before | After |
| --- | ---: | ---: |
| Vitest cases in the matrix | 56 | 49 |
| Mutation entries killed | 39 | 39 |
| Mutation entries survived | 4 | 4 |
| Entries with a single killing case | 6 | 10 |

Both invariants passed with zero waivers. The direct-message unit run passed 187 tests in 11 files after the refactor. An additional TypeScript check for the three edited files produced the same seven existing attachment-union errors before and after.

The empty-attachment-role case remains a coverage finding. The scoped tests do not distinguish an empty attachment object from one with an image role when constructing an envelope. The two Stryker extra-tag condition survivors and the matching hand-written empty-spread control are equivalent for the typed inputs.

## Scope and repeatability

The matrix covers three ranges in `app/src/lib/directMessages.ts` at this revision, lines 75–88, 344–368, and 398–404. The four measured test files are `buildChatRumor.test.ts`, `mutation-gaps.test.ts`, `mutation-gaps-2.test.ts`, and `dmPublishTimeout.test.ts`. It measures this slice of outgoing DM construction.

Stryker generated 34 entries using Vitest per-test coverage and `disableBail: true`. The adapter checked that every covered test completed for each mutation and recorded non-covering cells as `not_run`. Nine hand-written entries were replayed directly with JUnit case results. One hand-written control duplicates a generated edit, giving 43 entries for 42 distinct edits. The case inventory was identical between the two methods in both revisions.

The Stryker runs took 100 seconds before and 73 seconds after while other verification was in progress. The nine hand-written mutant replays spent about 115 seconds in test invocations per revision. These are observed run costs on one CPU, with overlapping processes, so they are unsuitable for a performance comparison. For future slices, prefer the per-test coverage report and reserve direct replay for custom perturbations.

The full unit baseline remains unverified. An instrumented retry identified the privacy harness property as a long-running file on this host. It runs 200 real-client scenarios and has a 20-minute test timeout. The repository-wide matrix remains future work.
