# Contact-card codec

Removed 18 repeated codec cases while retaining their distinct lengths and trailing-bit inputs in the dedicated suite. Empty input and malformed text still have direct assertions. Other card tests remain in place.

The focused matrix went from 23 to 5 cases and retained all 64 original kills across 70 generated entries, with no lost anchors or waivers. Three mutants timed out and were kept separate from observed kills. Some Vitest case totals disagree with the coverage list, so the matrix retains named kills and marks unresolved outcomes unknown. The combined post-edit card and identity test run passed all 280 cases across 16 files.

The wider related-test replay went from 317 to 299 cases and independently preserved the same 64 kills. Its case attribution records three timed-out mutants and three survivors. The main archive holds the wider matrix, and the focused archive retains the original direct codec measurement.
