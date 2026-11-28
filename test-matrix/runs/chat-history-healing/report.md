# Chat-history healing

The consolidated test now proves that first-load healing persists the decoded row and records the marker, and that a second load returns the stored row without another IndexedDB write. The group-thread test covers a noncanonical ID and a wrapped body in the same fixture. Distinct marker shapes remain covered.

The focused matrix went from 13 to 9 cases. All 29 original kills were preserved and the strengthened checks caught three additional mutants. Three grouped Stryker timeouts that affected preservation were resolved through independent Vitest replay against the new test. Other timeouts and unknown outcomes remain visible. The post-edit run passed 133 cases in three files, with zero lost requirement anchors or waivers.
