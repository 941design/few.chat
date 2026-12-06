# Relay settings show connected relays as disconnected

Source: BACKLOG.json finding promoted 2026-12-06 (`relay-settings-show-connected-relays-as`)

## Description
Users need the relay status to tell real connection failures from a display error. In Advanced Settings, a working relay configured without a trailing slash displays Disconnected.

## Actual behaviour
The settings poll (`app/pages/settings.tsx` ~line 202-217, `pollStatuses`) looks up `ndk.pool.relays.get(url)` with the URL as entered (e.g. `wss://relay.damus.io`), while NDK stores pool relays under the normalized URL with a trailing slash (`wss://relay.damus.io/`). The lookup misses, status is undefined, and the row shows Disconnected.

## Expected behaviour
A connected relay displays Connected for both URL spellings (with or without trailing slash). A genuinely disconnected relay still displays Disconnected.

## Reproduction
1. Open Settings → Advanced with relays configured without trailing slash (the defaults).
2. Observe that relays the app is actually connected to show Disconnected.
Anchor: app/pages/settings.tsx:210.

## Suggested approach
Normalize the configured relay URL with the same NDK helper used by the pool (`normalizeRelayUrl` / `tryNormalizeRelayUrl`, cf. `app/src/lib/ndkClient.ts:82`) before reading its status.

## Impact
Medium: misleading diagnostics; users and demo operators cannot tell relay failures from display errors.
