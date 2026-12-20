# Public group relay recovery

The production web client recognizes groups whose authenticated relay list consists of exactly Damus and nos.lol. It adds Primal and Ditto to those groups and keeps both original URLs. This is a one-time expansion of a known public configuration. After expansion, sustained failures can trigger the separate rotation policy below.

The decision follows the group across personal relay changes. Even an account with custom settings can contact the recovery and standby relays for such a group. Saved relay lists stay intact. On the public deployment, accounts without a saved list now use Primal and Ditto alongside Damus and nos.lol. This affects KeyPackage publication and the kind-10050 inbox list when the app manages that list. Group rotation alone never changes those destinations. Other groups, including mixed or private groups, do not qualify. Deployments with a nonempty NEXT_PUBLIC_RELAYS override or the LAN proxy keep their deployment policy.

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

## Repair after the first expansion

On a public deployment, a synced, active group admin checks the authenticated group relays independently. Starting twenty seconds after sync, staggered by admin rank, it queries batches of up to 32 encrypted transition IDs. After an answered query it sends only missing, eligible originals, up to four at a time per relay, and checks them by ID again. A timeout does not establish that an event is missing. Incomplete coverage schedules a five-minute retry. Full coverage schedules an hourly check. A new epoch brings the next check forward. Closing the session or losing availability aborts the work.

The publisher checks the current group, selected branch, and prior route authorization. Public migration allows a legacy transition to reach the two approved replacements. Rotation can also bridge signed transitions to an approved standby. Ordinary repair stays within authorized routes. A private group with explicit routes no longer sends peer recovery requests, subscriptions or replies to unrelated personal relays. A group without explicit routing retains the SDK's account fallback.

## Automatic public relay rotation

The first approved list consists of Damus, nos.lol, Primal, Ditto and `wss://relay.nostr.net`. Only groups with exactly four distinct URLs from that list qualify. The unused URL is the standby. Upgraded clients can query it with the group's public filter identifier even before a switch. This discloses the identifier and connection metadata to that operator. The standby receives no live subscription or earlier chat from this procedure.

After an empty or silent history request a synced admin checks the public WebSocket connection separately. Only confirmed connection failures sampled over at least 24 hours qualify. Samples count at most once every five minutes. A gap longer than two hours between checks, a clock rollback, a responsive route or an inconclusive connection check resets the streak. A missing archive event, a refused write or chat failure alone cannot trigger rotation. A persistent local network problem can still trigger a change. The admin checks the selected group state and pending work, copies the available encrypted transition chain to the standby and requires readback before publishing a signed routing update. After verifying the update on the standby, the client tries to mirror it on the previous routes.

The admin records a possible handoff before sending. If delivery becomes uncertain, it retries the same signed update. This can block further commits indefinitely if the standby never serves it, even after a crash between recording the handoff and sending. Discarding that record could produce two conflicting commits by the same device. Keep local state intact.

The group page shows the unresolved update on the affected device. **Check relay update** checks the existing signed event by ID without submitting another rotation. If the original parent is still current, confirmation requires a copy on the approved standby. A different selected branch can still lose a race while the original parent is in the rewind window. During that period the client also checks the previous group relays for a copy before retaining the competing branch. Once the parent ages out of the rewind window, reconciliation retires the stale record without needing that copy. Another admin can keep managing the group. A timeout by itself never authorizes a conflicting update.

To find a missed mirror, clients check standby history at subscription and every fifteen minutes after a completed scan. They walk older pages before processing newer windows, with five seconds between batches. Full scans can take longer on busy routes. A response cap that hides events sharing one timestamp can leave a gap even after repeated scans. The SDK reports confirmed gaps through `historyGap`.

## Protocol constraints

- [Marmot retained history](https://github.com/marmot-protocol/marmot/blob/master/protocol-core/retained-history.md) and [MLS forward secrecy](https://www.rfc-editor.org/rfc/rfc9420.html#section-16.6) limit what a device can decrypt. Copying ciphertext cannot recreate deleted message keys. Application history transfer would need separate authorization, expiry, withdrawal and deletion handling.
- [Marmot routing](https://github.com/marmot-protocol/marmot/blob/master/app-components/nostr-routing-v1.md) requires publishing the routing change at the previous address. Few attempts that publication and also copies the transition to approved additions. If every previous relay is gone, clients that only know those previous URLs need the upgraded recovery policy. Clients must share the approved list to discover a standby without a common route. A successful connection alone is insufficient to establish durable storage.
- [Marmot admin policy](https://github.com/marmot-protocol/marmot/blob/master/app-components/admin-policy-v1.md) requires an active admin to authorize role changes. Inactivity cannot safely transfer authority. The app prompts a sole admin to grant a trusted member full admin rights through Make Admin. The admin must explicitly confirm.
- [MLS external commits](https://www.rfc-editor.org/rfc/rfc9420.html#section-12.4.3.2) have distinct resynchronization risks. A fresh device needs a current authorization decision. Old membership records alone must never re-admit a removed member.

## Encrypted chat copies

The periodic admin pass also checks original signed kind-445 envelopes for accepted kind-9 chats, edits and kind-5 deletions. The local cache keeps at most 128 envelopes within 2 MiB per group, starting at installation. Replay requires the message's selected epoch to remain in the SDK rewind window and the destination to be in both its original route and the current group route. New operators never receive earlier chat through this repair. Expiring content and informative announcements are excluded. No plaintext, attachments or additional decryption keys are archived.

A separate bounded index of 4,096 hashed author/target references and branch revisions suppresses deleted ciphertext during repair. A delete invalidates outstanding repair plans before the next publish. A frame already handed to a relay cannot be recalled. Suppression follows the selected branch and treats every valid same-author target of a delete conservatively. Overflow excludes older epochs from chat repair. Repair cannot guarantee erasure from other devices or relays and cannot supply old keys to a replacement device.

## Replacing one lost device

This workflow is disabled by default. Set `GROUP_DEVICE_RECOVERY_ENABLED` to `true` in `app/src/config/features.ts` and rebuild to enable both sides.

A different current admin opens Members → Replace a member’s device and selects an account with exactly one enrolled device. Keep the dialog open. Exchange both codes privately over an independently verified channel. The member restores the same identity on a fresh device, opens Groups → Recover a group, and enters the first code. The SDK publishes a fresh KeyPackage and sends the group-specific offer privately to the admin. The reply is a digest of the random challenge and that exact offer ID.

The admin checks the member and reply independently and explicitly approves within 15 minutes on the admin’s clock. The package timestamp allows five minutes of clock skew. A change to the original device, epoch, role or admin authority cancels approval. One MLS commit removes the old leaf and adds the new one. The member accepts the resulting invitation. Verify access before sharing sensitive messages. Restore any lost admin role separately through Make Admin. A conflict can withdraw the commit, in which case check membership and restart recovery as needed. The client never independently retries half of a replacement.

This procedure covers loss of local group state. It cannot revoke a copied account secret, recover old chat keys, replace multiple devices at once or rescue a group without another available admin.
