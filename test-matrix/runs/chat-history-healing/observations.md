# Chat-history healing inventory

The dedicated self-heal suite and mutation-round file repeated first-load, group-thread, and malformed-marker scenarios. The second-load test said that it checked for absence of IndexedDB writes but did not assert the mock call count. The write-queue interleaving regression has a separate concurrency contract and remains in place.
