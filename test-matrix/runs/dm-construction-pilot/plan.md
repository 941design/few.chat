# Direct-message construction refactor plan

Nine hand-written mutations ran against 56 cases in four files. Eight changed behaviour and were caught. The equivalent empty-spread control survived as expected. Vitest reported stable case IDs and the replay reported no flaky baseline, unknown cells, or timeouts.

## Findings

- Tests for the same constructor contract are split between the dedicated file and two files named for mutation rounds. The dedicated file and the first mutation-round file both catch missing or reordered extra tags. Only the latter catches timestamps emitted in milliseconds. Moving the distinct cases would make the constructor contract discoverable in one place.
- The test that changes extra tags and expects the rumor ID to change samples the wall clock twice. If the calls straddle a second boundary, a difference in the timestamp can satisfy the assertion even if the tags are ignored by the hash. Fix the clock for that test and retain the ID dependency as a protocol contract.
- The constructor tests reach the inner rumor. The feedback epic also describes a boundary at the published gift wrap. The feedback E2E file focuses on navigation and replies. Check the published wrap at the simulated relay seam in a follow-up when verifying AC-MARKER-2 end to end.

## Proposed verdicts

| Behaviour | Verdict | Reason |
| --- | --- | --- |
| Recipient tag with no extras, empty array, non-empty extras in order | Merge into the dedicated constructor file | The two files both detect dropped and reordered tags. Keep explicit coverage for absent and empty inputs, and an exact expected array for each. Preserve the ordinary-message part of AC-MARKER-3. |
| Feedback client tag with build version set, unset, or empty | Merge into the dedicated file | Keep all three inputs and the exact client and label tags. Only the empty-string case caught the version check that treats an empty string as present. Preserve AC-MARKER-1 and the current Few branding. |
| Feedback markers reach the inner rumor | Keep | This connects the marker helper to the constructor and expresses AC-MARKER-1 at the public output. |
| Timestamp in Unix seconds and kind 14 | Move from the first mutation-round file | The timestamp test uniquely kills the millisecond perturbation. Kind 14 describes the public message even though this sample does not change it. |
| Text, full-image and thumb-only image serialization | Move from the second mutation-round file | These three cases were the only ones to catch blank serialized content. They inspect content at the constructor boundary. Payload round trips elsewhere verify their own boundaries. |
| Rumor ID length and dependency on tags | Strengthen in place | Fix time for the tag comparison and require a 64-character hex ID. Keep the protocol invariant even where it adds no unique kill in this sample. |
| Late relay acknowledgement | Keep in place | The constructor is setup for the timing regression. |
| Other blocks in the two mutation-round files | Keep for this pass | Their contracts are outside the pilot. |

Apply moves and consolidations in small batches. Before each batch, retain the original files and baseline. After each batch, rerun the affected tests and replay the same perturbations. Confirm that every original kill and requirement anchor is preserved.

The full Vitest run reached 155 passing files and then stopped reporting file completions for roughly two minutes. It was interrupted. The green baseline applies to the four pilot test files. The subsequent refactor used that scoped baseline and passed the wider direct-message test run.
