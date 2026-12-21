# Coordination

The account lifecycle remains the sole authority for the Marmot lease. Group tabs use an account and device generation scoped BroadcastChannel. No tab steals a Web Lock or constructs a second writable client. A requesting tab answers a current holder's offer. The holder waits for active operations and drafts, publishes an eight-second preference and uses the existing teardown. Passive tabs respect this preference both before opening and after a queued grant. Expiry restores normal contention if the requester closes. A frozen holder can delay handoff. No acknowledgement is presented as successful takeover until the recipient has a live session.

Only the holder sends changes to group views. General cross-tab notifications keep their existing DM restrictions. Waiting views check the local account and group incarnation, ask the owner to validate live membership and availability, then recheck the persisted overlay and wipe state. The visible end of a focused mirror reports its last row for the holder to validate before advancing unread state. The waiting view never runs the SDK, the membership sweeps or group mutations.

## Rollout

| Build variable | Default | Scope |
| --- | --- | --- |
| `NEXT_PUBLIC_GROUP_TRANSFER` | On | Set to `0` to remove cooperative transfers. Closing the owner still releases the lock. |
| `NEXT_PUBLIC_GROUP_MIRROR` | On | Set to `0` to disable mirrored threads and the remote composer. |
| `NEXT_PUBLIC_GROUP_REMOTE_TEXT` | Off | Set to `1` for the text pilot. Use the same setting on the app and browser test runner. |

The pilot stores one short-lived text request in IndexedDB. Channel messages carry references only. The owner atomically removes the body when claiming the request. Unclaimed bodies expire after ten seconds and are purged on cleanup. The browser can suspend cleanup, so expiry does not guarantee immediate physical deletion. The ordinary interrupted-send marker is written before submission. The owner associates the request with its canonical message and operation IDs, then uses the existing SDK sender. A confirmed reply requires persisted history and tracker confirmation. Unknown attempts are never resubmitted by the mailbox. The warning can persist across reload until dismissed or removed by the retention sweep. Account and device wipes remove mailbox rows.

For rollback, disable remote text first. Existing tabs must reload to use the new bundle. Keep automatic lease acquisition and normal SDK recovery enabled. Disabling the pilot leaves cleanup and unresolved warnings available. Reactions, edits, invitations and administrator actions use explicit handoff. Polls and attachments retain their existing product flags. Relay settings, signer actions and reset remain local to the holder.

Do not enable the pilot by default until the remaining crash and suspension matrix in the [proposal](../../proposals/PROPOSAL-multi-tab-groups.md) has independent delivery evidence. Synthetic desktop engines cannot establish real mobile suspension behavior.
