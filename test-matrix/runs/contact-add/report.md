# Contact addition

Consolidation moved the assertions about unrelated entries, blocked re-adds, and invalid decoded lengths to the dedicated add-by-npub tests. One blocked re-add case now independently checks contact storage, the block predicate, and the known-peer cache. Both too-short and too-long decoded payloads still have explicit cases.

The related unit matrix went from 189 to 186 cases. All 55 Stryker mutants remained killed, and all requirement anchors were preserved with zero waivers. The combined post-change contact and display test run passed 220 tests in 13 files.
