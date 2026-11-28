# Chat-history healing refactor

Combine first-load persistence and second-load idempotency in one test. Check the exact stored marker, the healed data, and the absence of another IndexedDB write. Preserve corrupted and non-array marker inputs, marker accumulation, group-thread behaviour, and the already-healed noncanonical-ID case.
