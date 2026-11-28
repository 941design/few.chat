# QR and maintainer test consolidation

- Move the QR scanner input and camera capability cases into the QR contract suite. Retain all six whitespace examples as inputs for each normalizer. The mutation matrix gives the examples within each normalizer the same kill pattern.
- Combine the encoder output, default correction level, margin, and width assertions in one invocation. Keep the explicit correction level and encoder failure cases.
- Move the maintainer override cases into the maintainer config suite. Replace repeated imports for the default recipient with one exact contract per unset, empty, and whitespace-only setting. Preserve the configured-list order, first active recipient, case-insensitive recognition, malformed-entry handling, explicitly disabled feature, and the public environment accessor.
- Keep routing and card-wiring cases at their existing boundaries, together with their acceptance anchors. Keep camera capability cases for unavailable and incomplete browser APIs.
