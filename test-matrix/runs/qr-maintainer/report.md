# QR and maintainer contracts

The QR suite now owns normalization, rendering options, and camera capability. Its two whitespace tests still cover all six interior whitespace inputs per normalizer. The QR image test pins the returned image and default encoder options through a single invocation.

The maintainer suite now owns default and overridden recipient configuration, ordering, recognition, and the public environment accessor. A short set of exact default-recipient checks replaced repeated independent imports that only asserted individual output fields. The routing and caller-boundary tests stayed separate.

The matrix went from 133 to 114 cases and preserved all 156 original kills out of 175 generated mutants, with no waivers or lost anchors. All 114 post-edit tests passed in five files. The matrix leaves unreported case outcomes unknown for the related-filtered static mutations.
