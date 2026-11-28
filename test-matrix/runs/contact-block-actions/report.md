# Contact block and unblock

The block test now asserts the synchronous sequence before awaiting the wipe result. The unblock sequence asserts both operations and the single notification through one ordered result. The partial-failure and privacy cases remain separate.

The related matrix went from 48 to 45 cases. Both original kills and all requirement anchors were preserved. The combined post-edit contact and payload run passed 186 tests across 12 files.
