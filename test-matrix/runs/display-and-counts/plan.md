# Display and notification-count contracts

- Remove the standalone unpadded signed-v1 invitation name case. The whitespace table includes the same signed-v1 unpadded input and asserts the same name.
- Assert explicit fallback labels for both missing and empty nicknames. The expected label no longer calls the same truncation helper used by the code being tested.
- Keep the count examples and both parity checks. Parity can hold when both the domain and card counts are wrong, so independently derived expected totals remain important.
