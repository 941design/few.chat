# Key package missing after adding a relay

Source: BACKLOG.json finding promoted 2026-12-06 (`key-package-missing-after-adding-relay`)

## Description
Existing accounts need current, discoverable key packages across their configured relay set whenever that set changes. In the live demo, after an existing client added the MacBook relay, a read-only scan of that relay returned 83 key-package events but no author matching the supplied npub prefix. The full public key and whether the client completed Save were not verified.

## Live follow-up (bug-reports/live-demo-follow-up-checks.md)
Saved add and saved remove on disposable profiles both published 2 fresh kind-30443 events (current + legacy profile) to the resulting relays. The happy path works; the live symptom was not reproduced.

## Root-cause hypotheses (code exploration, lead + Fable decision memo)
- **A — any-ack acceptance:** marmot classifies a key-package publish as accepted when ANY target relay acks. During a rotation to [old, new], a new relay that refuses/times out/needs auth is silently skipped: no error, no retry, no per-relay verification.
- **B — no repair after an interrupted Save:** the rotation intent lives only in an in-memory ref (MarmotContext relayChange). If Save is interrupted (another tab holds the groups lease → 'waiting', NIP-46 account still resolving, reload/abort before rotation) the new relay list is persisted to localStorage, but plain boot only runs ensureKeyPackage (publishes only for a missing profile), so the configured relay never receives a key package.

## Expected behaviour
After saving an add, remove, replace, or reset — and on every later boot — every configured relay holds a current, usable key package for each supported profile ('current', 'legacy'); a relay that refuses is reported to the user and retried on later boots.

## Reproduction
Harness-level (app/tests/unit/marmot/client/bootstrap.harness.test.ts style): (1) rebuild to [A, B] where B refuses kind 30443 → no error today; (2) boot with a persisted relay set containing a relay that never received the packages → nothing is published today.
Anchor: app/src/lib/marmot/client/relaySettingsRebuild.ts:64.

## Impact
High for onboarding/invites: an account without a key package on the relays an inviter queries cannot be invited to groups.
