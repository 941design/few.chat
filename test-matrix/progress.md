# Project test matrix

The Stryker inventory covers 307 tracked application source files in `app/src` and `app/pages`. It has 39,592 generated mutants across 293 mutable files. The Vitest baseline inventory has 390 files. Playwright discovers 451 scenarios across its relay and non-relay configurations.

| Scope | Reviewed cases | Preserved kills | Evidence |
| --- | ---: | ---: | --- |
| Direct-message construction | 56 → 49 | 39 | [Report](runs/dm-construction-pilot/report.md) |
| QR and maintainer config | 133 → 114 | 156 | [Report](runs/qr-maintainer/report.md) |
| Contact addition | 189 → 186 | 55 | [Report](runs/contact-add/report.md) |
| Display and notification counts | 33 → 32 | 57 | [Report](runs/display-and-counts/report.md) |
| Text and invitation routing | 24 → 23 | 68 | [Report](runs/text-and-invite-routing/report.md) |
| Contact-card codec | 317 → 299 | 64 | [Report](runs/card-codec-focused/report.md) |
| Identity and public config | 36 → 34 | 59 | [Report](runs/identity-and-public-config/report.md) |
| Avatar selection | 60 → 60 | 4, with 2 additional kills | [Report](runs/avatar-selection/report.md) |
| Contact block and unblock | 48 → 45 | 2 | [Report](runs/contact-block-actions/report.md) |
| Direct-payload parser | 12 → 11 | 38 | [Report](runs/direct-payload-parser/report.md) |
| Chat-history healing | 13 → 9 | 29, with 3 additional kills | [Report](runs/chat-history-healing/report.md) |
| Group member comparison | 5 → 4 | 7 | [Report](runs/group-member-change/report.md) |
| Theme icon sets | 69 → 68 | 71 | [Report](runs/theme-icon-sets/report.md) |
| Dynamic banner | 43 → 37 | 32 | [Report](runs/dynamic-banner/report.md) |
| Update checker and published build | 32 → 21 | 40 | [Report](runs/update-checker/report.md) |
| Theme contrast | 170 → 169 | 107 | [Report](runs/theme-contrast/report.md) |
| Theme schema | 119 → 118 | 61 | [Report](runs/theme-schema/report.md) |

The uninterrupted Vitest sweep passed all 390 files it discovered, with 8,080 passing tests and one skipped. It included the long privacy property. Each applied batch also has a green post-edit run covering its final test files. The Marmot TypeScript check and export check both passed.

The [264-mutant direct-message baseline](baselines/direct-message-remainder.json.gz) and [post-refactor report](baselines/direct-message-remainder-after.json.gz) are complete. The comparison preserved every original kill and requirement anchor, with seven additional kills and zero waivers.

The project-wide collection stopped after a machine crash. It saved reports for 45 of 185 batches covering 46 source files and 3,436 mutants. The interrupted i18n batch has no completed report. This checkpoint contains the verified refactors and their evidence. The remaining collection and browser verification are incomplete.

Slice archives store both case inventories and their before/after matrices. Each row lists zero-based indices into that phase's `units` array for each recorded outcome. Cells absent from a row have the phase's declared `default_cell`. When the runner only gave a completion count for a related-filtered static mutant, named kills remain usable and ambiguous case outcomes are kept as `not_sampled`.

Playwright acceptance scenarios remain in scope for review and rerun independently. The Vitest mutation collection does not measure browser execution.

The runtime import graph produced a [queue](project-cohorts.json.gz) of 185 grouped unit batches for unreviewed application sources. It flagged 13 additional source files for runtime discovery beyond its unit import map. Grouping allows sources that share the same tests to reuse the initial coverage pass. The project collection uses a 30-minute Stryker initial run limit and writes a checkpoint for every completed scope. It keeps Stryker from inserting global TypeScript-comment annotations because the theme-registry test checks the committed generated file byte for byte. The retry verified this preparation issue without changing the suite.

See [Findings](findings.md) for behaviour gaps and production code that is exercised only through tests.
