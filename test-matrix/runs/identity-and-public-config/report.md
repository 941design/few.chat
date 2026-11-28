# Identity and public configuration

The refactor shares setup for mnemonic stability and seed differentiation, and checks the legacy twenty-four-word count in the existing round trip. Public environment tests now restore only the values they stub, using the runner's cleanup helper.

The scoped matrix went from 36 to 34 cases and preserved all 59 original kills out of 77 generated entries, with zero lost anchors or waivers. One mutant timed out. The combined post-edit card and identity test run passed all 280 cases across 16 files.
