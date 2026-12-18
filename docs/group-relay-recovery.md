# Public group relay recovery

The production web client recognizes groups whose authenticated relay list consists of exactly Damus and nos.lol. It adds Primal and Ditto to those groups and keeps both original URLs. This is a one-time expansion of a known public configuration. A device outage alone cannot remove or replace a route.

The decision follows the group across personal relay changes. Even an account with custom settings can contact the two recovery relays for such a group. Personal settings remain unchanged. Other groups, including mixed or private groups, do not qualify. Deployments with a nonempty NEXT_PUBLIC_RELAYS override or the LAN proxy keep their deployment policy.

## How members reconnect

1. Upgraded clients include the two additional relays in history, live reads and peer recovery for eligible groups. The group identifier used for relay filtering is visible to those operators. History walks check for older signed transitions on the added routes.
2. After sync, an active admin waits at least ten seconds. Admins sort by account public key and stagger attempts by thirty seconds per position, capped at ten positions. An offline first admin cannot permanently block the others. The client retries unsuccessful attempts with backoff up to fifteen minutes while eligible.
3. The Marmot patch stages an authorized routing commit that preserves the Nostr group ID. It refuses to bundle outstanding proposals. It copies the contiguous suffix of available original encrypted commits and referenced proposals from the selected branch. It does not copy chat history. Only added relays that returned all those cached event IDs on readback receive the expansion.
4. At least one added relay must accept the expansion. A duplicate also counts. The client mirrors the signed update to the old routes on a best-effort basis. Readers process it through normal MLS verification. A successful expansion does not prove every relay will retain it or that every member has received it.

## Limits and diagnosis

A first expansion requires an upgraded admin with usable group state. A returning member can catch up with the admin offline if the signed chain from that member's epoch remains available. Check the authenticated group relay list, sync state and admin status before attributing a delay to connectivity. Older builds may need to reload the current web client.

The SDK has a bounded rewind window. An earlier missing transition, an expired relay copy, a lost device key or a membership fence can prevent automatic recovery. Existing authenticated peer recovery may fill a gap while a qualified peer is online. If the necessary state no longer exists, fresh admission may be needed. Changing personal relay settings cannot restore lost MLS history.

A deployment that disables recovery during an ambiguous pending update may leave it pending. Reopen on the original approved deployment to reconcile it. Do not clear the device or delete pending state to force a new commit.

## Verification

Run the following from the app directory. The harness uses local WebSocket relays and disposable stores.

```sh
npm run test:unit -- tests/unit/marmot/client
```

The bootstrap harness covers loss of the original relay, a missed rename, an offline admin after migration, a refusing candidate, a failed readback, and a subsequent group message. Keep the patch synchronized with the pinned Marmot version and rerun these tests before SDK upgrades.

## Recovery across longer absences

The account's group store keeps a separate chain of up to 64 selected encrypted transitions within a 2 MiB event budget per group. It records only original signed wire events, their referenced proposals and routing and chain metadata. It adds no epoch keys, plaintext messages or signing secrets. The existing five-commit rewind limit remains in effect. An offline device with its original state can process a longer chain in order. A device that has lost that state needs a separate admission path.

The chain follows the selected branch. A missing original, unmatched route or size limit ends the recoverable suffix. Events lost before this version was installed cannot be reconstructed. In the integration test the member misses nine changes, the admin restarts with the only original relay offline, and the member catches up after the admin disconnects.
