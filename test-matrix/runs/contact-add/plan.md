# Contact addition contracts

- Consolidate valid additions in the dedicated suite. Assert the confirmed contact fields and the existing unrelated entry after the same call.
- Fold the blocked re-add storage and known-peer assertions into the existing blocked re-add case. Keep the initial known-peer assertion so that an accidental write remains observable.
- Move the overlong decoded pubkey regression next to the short decoded pubkey regression and use a table. Both lengths remain explicit cases.
- Keep deduplication, rejection, and unrelated mutation-gap blocks with the behaviours they exercise.
