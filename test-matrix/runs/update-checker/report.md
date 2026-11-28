# Update checker and published-build fetch

Removed nine copied fetch-flow cases and two duplicate comparison cases. The shared fetch helper directly covers malformed bodies, non-OK responses, failure, the URL and request options, abort, and timeout. Its non-OK case now checks both 404 and 500 through the real helper.

The focused matrix went from 32 to 21 cases and preserved all 40 original kills, with zero lost anchors or waivers. It still reports 38 hook mutants without unit coverage and one timed-out mutant. The broader post-edit check passed 39 cases across three files.
