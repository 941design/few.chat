# Contact-card codec test consolidation

Fold the repeated byte round trips, empty input and canonical decoding checks into the dedicated Base64URL tests. Keep every tested length and the examples at both trailing-bit boundaries. Keep card construction and validation cases, which exercise different contracts.
