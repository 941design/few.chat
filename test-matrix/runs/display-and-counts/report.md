# Display and notification counts

Removed a duplicate signed-v1 nickname example that was already exercised by the whitespace table. The empty and missing nickname tests now compare to explicit labels, so they can catch a regression in the truncation helper through the public display output. The count parity and fixed total tests remain because they establish different guarantees.

The matrix went from 33 to 32 cases, preserving all 57 original kills out of 61 generated mutants. Requirement anchors were preserved with zero waivers. The combined post-change contact and display test run passed 220 tests in 13 files.
