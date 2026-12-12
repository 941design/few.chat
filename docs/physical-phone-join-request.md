# Trace a physical-phone join request

Use two disposable accounts, one group and one fresh keyed invite. Keep the link creator on the group's Members view. Use separate browser profiles on the two devices. If Groups reports another active tab, close that tab before sending. On a presenter or live simulator, save and verify restorable identity and group backups outside the presenter's temporary directory before instrumentation. Keep backups private and out of Git. Use the browser's built-in network inspector for these checks.

Record the app build, phone model, OS, browser or installed-app mode, time in UTC, scanner used, visible join status, and which relay origins each account configured. Label the devices **requester** and **link creator**.

- **Android** — enable USB debugging in Developer Options. Connect the unlocked phone to the computer and accept the debugging prompt. Open `chrome://inspect/#devices` in desktop Chrome, enable USB discovery and select **Inspect** beside the original Few page. [Chrome remote debugging](https://developer.chrome.com/docs/devtools/remote-debugging/)
- **iPhone** — in the phone's Safari settings, enable **Advanced → Web Inspector**. In Safari on a Mac enable web developer features under **Settings → Advanced**. Connect the phone and select its open Safari page or Home Screen web app in the Mac's **Develop** menu. [WebKit remote inspection](https://webkit.org/web-inspector/enabling-web-inspector/)

If the original installed app cannot be inspected, record only its visible behavior and mark unobserved stages **unknown**. A repeat in an inspectable browser tab is a separate attempt. In the inspector, select WebSocket messages and keep the log across navigation. Begin recording observations before making the link. Restrict any shared report to stage outcomes, relay origins without credentials, and timing. Keep public keys and event IDs private to the investigation when correlating devices. Omit complete invites, QR images, nonces, private keys, frames, stored rows, and full inspector exports.

| Stage | What to check on the devices | How to interpret a missing observation |
| --- | --- | --- |
| Link publication | On the creator, observe the outbound kind-10050 `EVENT` published by the fresh link's public key and a positive `OK` for that event ID on the same socket. Check the invite's relay hint and the relay tags of this list privately. | A missing link, rejection or timeout belongs to invite creation. Stop before testing request delivery. |
| Scan and open | Scan the same invitation once and record whether a link was detected, the invite opened, and the request button became available. If detection fails, open the same invitation directly to isolate the scanner. | An unopened invite or unavailable button places the failure before publication. |
| Request publication | Tap the request button once. Find the outbound kind-1059 `EVENT` whose `p` tag matches the link's public key. Record its outer ID and the accepting relay privately. Find `["OK", outerId, true, …]` on that socket. Record whether the requester showed a pending card. | Distinguish no matching send, explicit refusal, and send without a reply. A pending card alone does not establish admin delivery. |
| Admin receipt | In the creator's inspector, look for a relay-to-browser `EVENT` with that exact outer ID on a link-inbox subscription. Record whether it arrived live or after reloading the same group. If the relay requires authentication, check `AUTH` and whether the client re-established the subscription after `CLOSED`. | An accepted publish followed by missing delivery points to the read path. Record which relay the creator actually subscribed to. |
| Durable request and UI | Before approval, check the creator's IndexedDB database `few-join-requests`, store `requests`. The compound key is the creator's account and the inner rumor ID. Verify the row matches this requester, invitation nonce and group locally. The row on the Members screen has test ID `pending-request-row-<rumor ID>`. Reload and check that same row again. | Receipt without a matching stored row locates the gap before persistence. A stored row missing from Members, or disappearing on reload, locates it in display or recovery. The encrypted outer event and the inner rumor have different IDs. |

For a fresh, read-only relay check, use Node 22 or later from the repository root with the app dependencies installed. Copy only the fresh invite's public `key=npub…` value into a local variable called `link_npub`, omitting `key=`. Decode it locally using the app's dependency. Use this independently obtained key to check both the kind-10050 author and the kind-1059 recipient.

```sh
link_public_key=$(cd app && node --input-type=module -e '
  import { nip19 } from "nostr-tools";
  const key = nip19.decode(process.argv[1]);
  if (key.type !== "npub") process.exit(2);
  console.log(key.data);
' "$link_npub")
node app/scripts/diagnose-link-relay.mjs "$relay" 10050 "$list_id" "$link_public_key"
node app/scripts/diagnose-link-relay.mjs "$relay" 1059 "$outer_id" "$link_public_key"
```

A verified read establishes that the relay served that exact event to the probe. A refused or timed-out read can occur on a protected relay. Use the creator's authenticated socket to check receipt there. Record key-package availability separately if investigating a later approval or Welcome failure.

The mobile-emulated Playwright regression exercises the disjoint-relay path with disposable accounts and a local relay. It holds the accepted envelope before admin ingestion, checks the matching durable row after delivery, and verifies it remains visible after reload. Physical camera detection, OS link handling, device radio conditions and deployed relay behavior require the phone run above.

```sh
make ensure-playwright e2e-up
cd app
PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/playwright-few" E2E_GROUPS=1 \
  node scripts/run-e2e.mjs groups-invite-link-disjoint-relays.spec.ts
```

The test attaches `join-request-delivery`, containing stage flags and the observed outer event acknowledgement status.
